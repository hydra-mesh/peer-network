import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { assertCallback, assertSource } from './validation.js';
import { asBytes, assertActive, bounded, chunkBytes, integerIn, isRecord, maxFileBytes, maxProbeBytes } from './protocol.js';
import { NetworkError } from './types.js';
const idleMs = 30_000;
const maxTransfers = 4;
const partBytes = 4096;
const windowParts = 16;
const pipelineThresholdMs = 90;
const minPipelineBytes = 16 * 1024;
const slowRangeMs = 350;
// A 256 KiB range below 128 KiB/s already shows substantial backpressure.
// Avoid adding requests when throughput, rather than RTT, is the likely limit.
const congestedRangeMs = 2000;
const fastPartMs = 40;
/** Re-read both local prefixes so verification still covers the entire file. */
async function hashPrefix(hash, source, size, signal) {
    for (let offset = 0; offset < size; offset += chunkBytes) {
        const length = Math.min(chunkBytes, size - offset);
        assertActive(signal);
        const bytes = await bounded(Promise.resolve(source.read(offset, length)), signal);
        if (!(bytes instanceof Uint8Array) || bytes.length !== length)
            throw new NetworkError('invalid', 'Invalid prefix read');
        hash.update(bytes);
    }
}
export class Transfers {
    action;
    signal;
    incoming = new Map();
    outgoing = new Map();
    accept;
    constructor(action, signal) {
        this.action = action;
        this.signal = signal;
        action.onReceive(({ byteLength, metadata, kind }) => {
            if (kind === 'response')
                return byteLength <= 1024;
            return isRecord(metadata) && (metadata.op === 'chunk'
                ? byteLength > 0 && byteLength <= (metadata.part === true ? partBytes : chunkBytes)
                : byteLength <= 1024);
        }, { signal });
        action.onRequest((data, { metadata, peerId, signal }) => this.receive(peerId, metadata, data, signal), { signal });
    }
    onTransfer(accept) {
        assertActive(this.signal);
        assertCallback(accept);
        if (this.accept)
            throw new NetworkError('busy', 'A transfer receiver already exists');
        const registration = offer => accept(offer);
        this.accept = registration;
        return () => {
            if (this.accept === registration)
                this.accept = undefined;
        };
    }
    /** Report failure without letting a sink exception mask the transport error. */
    abortSink(sink, error) {
        void Promise.resolve().then(() => sink.abort?.(error)).catch(() => { });
    }
    finish(peer, transfer, error) {
        if (this.incoming.get(peer) !== transfer)
            return;
        this.incoming.delete(peer);
        clearTimeout(transfer.timer);
        if (error)
            transfer.lifetime.abort();
        if (error && transfer.sink)
            this.abortSink(transfer.sink, error);
    }
    arm(peer, transfer) {
        clearTimeout(transfer.timer);
        transfer.timer = setTimeout(() => this.finish(peer, transfer, new NetworkError('transfer-interrupted', 'Transfer expired. Restart required.')), idleMs);
    }
    async receive(peer, metadata, data, signal) {
        if (!isRecord(metadata) || typeof metadata.id !== 'string' || !/^[a-f0-9-]{36}$/.test(metadata.id)) {
            throw new NetworkError('invalid', 'Invalid transfer command');
        }
        const { id, op } = metadata;
        const current = this.incoming.get(peer);
        if (op === 'begin') {
            const probe = metadata.probe === true;
            const { name, size } = metadata;
            if (current || this.incoming.size >= maxTransfers)
                throw new NetworkError('busy', 'Receiver is busy');
            if (typeof name !== 'string' || name.length > 256 || !integerIn(size, 0, probe ? maxProbeBytes : maxFileBytes)) {
                throw new NetworkError('invalid', 'Invalid transfer size or name');
            }
            const started = performance.now();
            const transfer = {
                adaptive: metadata.parts === true && metadata.adaptive === true, start: 0,
                allowParts: metadata.parts === true, waiting: new Map(),
                id, size, offset: 0, busy: true, hash: sha256.create(), lifetime: new AbortController(),
                finalDigest: size > 0 && metadata.finalDigest === true
            };
            this.incoming.set(peer, transfer);
            this.arm(peer, transfer);
            try {
                const canResume = !probe && metadata.resume === true;
                const offer = probe ? { write() { }, close() { } } : this.accept?.({ peerId: peer, id, name, size, canResume });
                const accepted = Promise.resolve(offer).then(sink => {
                    if (sink && transfer.lifetime.signal.aborted) {
                        this.abortSink(sink, new NetworkError('transfer-interrupted', 'Transfer expired'));
                        return;
                    }
                    transfer.sink = sink;
                    return sink;
                });
                const sink = await bounded(accepted, transfer.lifetime.signal);
                if (!sink)
                    throw new NetworkError('rejected', 'Transfer declined');
                if (typeof sink.write !== 'function' || typeof sink.close !== 'function' ||
                    (sink.abort !== undefined && typeof sink.abort !== 'function')) {
                    this.finish(peer, transfer, new NetworkError('invalid', 'Invalid transfer sink'));
                    throw new NetworkError('rejected', 'Receiver cannot accept the transfer');
                }
                assertActive(transfer.lifetime.signal);
                assertActive(signal);
                const prefix = canResume ? sink.prefix : undefined;
                if (prefix !== undefined) {
                    if (!prefix || !integerIn(prefix.size, 1, size - 1) || typeof prefix.read !== 'function') {
                        throw new NetworkError('invalid', 'Invalid staged prefix');
                    }
                    transfer.start = prefix.size;
                    transfer.offset = transfer.start;
                    await hashPrefix(transfer.hash, prefix, transfer.offset, transfer.lifetime.signal);
                    assertActive(transfer.lifetime.signal);
                }
                this.arm(peer, transfer);
                if (transfer.allowParts || prefix) {
                    return {
                        adaptive: transfer.adaptive, parts: transfer.allowParts, finalDigest: transfer.finalDigest,
                        resumeFrom: transfer.offset, prepareMs: Math.round(performance.now() - started)
                    };
                }
                return transfer.finalDigest ? { finalDigest: true } : 0;
            }
            catch (error) {
                this.finish(peer, transfer, new NetworkError('transfer-interrupted', 'Transfer could not start'));
                throw error;
            }
            finally {
                transfer.busy = false;
            }
        }
        if (current?.id !== id) {
            if (op === 'cancel')
                return null;
            throw new NetworkError('rejected', 'Unknown transfer');
        }
        if (op === 'cancel') {
            this.finish(peer, current, new NetworkError('transfer-interrupted', 'Transfer cancelled'));
            return null;
        }
        // Bulk and inline actions can arrive in different orders. Keep one writer
        // and reserve at most one waiting request per later slot in the window.
        if (current.busy && !current.block)
            throw new NetworkError('busy', 'Transfer has not started');
        if (op === 'sample') {
            if (!current.adaptive || current.busy || current.waiting.size || !current.sink) {
                throw new NetworkError('invalid', 'Unexpected transfer sample');
            }
            return current.offset;
        }
        if (op === 'chunk' && current.sink) {
            const block = metadata.part === true ? partBytes : chunkBytes;
            // Block size changes require a drained window at a source range boundary.
            // A resumed transfer may have started at an unaligned file offset.
            const changing = current.block && current.block !== block;
            if ((block === partBytes && !current.allowParts) || (changing && (!current.adaptive || current.busy ||
                current.waiting.size || (current.offset - current.start) % chunkBytes !== 0))) {
                throw new NetworkError('invalid', 'Unexpected transfer block size');
            }
            current.block = block;
            if (block === partBytes && metadata.offset !== current.offset) {
                const offset = metadata.offset;
                if (!integerIn(offset, current.offset + 1, current.size - 1) ||
                    (offset - current.offset) % block || offset - current.offset >= windowParts * block ||
                    current.waiting.has(offset) || asBytes(data)?.length !== Math.min(block, current.size - offset)) {
                    throw new NetworkError('invalid', 'Invalid pipeline offset');
                }
                await bounded(new Promise(resolve => current.waiting.set(offset, resolve)), current.lifetime.signal);
                assertActive(current.lifetime.signal);
            }
        }
        if (current.busy || !current.sink)
            throw new NetworkError('busy', 'Transfer operation in progress');
        const sink = current.sink;
        current.busy = true;
        try {
            if (op === 'chunk') {
                const bytes = asBytes(data);
                if (!bytes || metadata.offset !== current.offset ||
                    bytes.length !== Math.min(current.block ?? chunkBytes, current.size - current.offset) || bytes.length === 0) {
                    throw new NetworkError('invalid', 'Invalid transfer chunk');
                }
                current.hash.update(bytes);
                // Release the transport request even if application I/O never settles.
                await bounded(Promise.resolve(sink.write(bytes, current.offset)), current.lifetime.signal);
                assertActive(signal);
                if (this.incoming.get(peer) !== current)
                    throw new NetworkError('timeout', 'Transfer expired');
                current.offset += bytes.length;
                this.arm(peer, current);
                if (!current.finalDigest || current.offset < current.size)
                    return current.offset;
            }
            const digest = current.finalDigest && op === 'chunk' ? metadata.digest : op === 'end' ? data : undefined;
            if (current.offset === current.size && typeof digest === 'string' && digest === bytesToHex(current.hash.digest())) {
                // Once verified, only the publisher can decide whether staging failed.
                // Expiry or disconnect may release the slot while close is pending.
                current.sink = undefined;
                const publish = async () => {
                    try {
                        await sink.close();
                    }
                    catch (error) {
                        this.abortSink(sink, new NetworkError('transfer-interrupted', 'Could not publish transfer'));
                        throw error;
                    }
                };
                await bounded(publish(), current.lifetime.signal);
                this.finish(peer, current);
                return current.offset;
            }
            throw new NetworkError('rejected', 'Transfer integrity check failed');
        }
        catch (error) {
            this.finish(peer, current, new NetworkError('transfer-interrupted', 'Transfer interrupted. Restart required.'));
            throw error;
        }
        finally {
            current.busy = false;
            current.waiting.get(current.offset)?.();
            current.waiting.delete(current.offset);
        }
    }
    /** Release both directions before the same peer ID can be reused. */
    disconnect(peer) {
        const sender = this.outgoing.get(peer);
        this.outgoing.delete(peer);
        sender?.abort();
        const transfer = this.incoming.get(peer);
        if (transfer)
            this.finish(peer, transfer, new NetworkError('transfer-interrupted', 'Peer disconnected. Restart required.'));
    }
    close() {
        this.accept = undefined;
        for (const peer of this.outgoing.keys())
            this.disconnect(peer);
        for (const peer of this.incoming.keys())
            this.disconnect(peer);
    }
    async send(source, options, probe = false) {
        const { target, onProgress } = options;
        if (options.resume !== undefined && typeof options.resume !== 'boolean') {
            throw new NetworkError('invalid', 'Expected a boolean resume option');
        }
        assertSource(source, probe ? maxProbeBytes : maxFileBytes);
        const { name, size } = source;
        if (this.outgoing.has(target) || this.outgoing.size >= maxTransfers) {
            throw new NetworkError('busy', 'Sender is busy');
        }
        const sender = new AbortController();
        const failed = new AbortController();
        const lifetime = AbortSignal.any([failed.signal, sender.signal, this.signal, ...(options.signal ? [options.signal] : [])]);
        assertActive(lifetime);
        const id = crypto.randomUUID();
        const command = (metadata, data = null) => this.action.request(data, { target, timeoutMs: idleMs, signal: lifetime, metadata: { ...metadata, id } });
        // Bound async progress handlers just like source reads.
        const report = (bytes) => {
            const result = onProgress?.(bytes, size);
            if (result !== undefined) {
                return bounded(Promise.resolve(result), AbortSignal.any([lifetime, AbortSignal.timeout(idleMs)]));
            }
        };
        this.outgoing.set(target, sender);
        try {
            // A progress callback can still veto publication after the last write.
            const offerDigest = size > 0 && !onProgress;
            const started = performance.now();
            const ack = await command({
                op: 'begin', name, size, probe, finalDigest: offerDigest, resume: options.resume === true, parts: true, adaptive: true
            });
            const negotiated = isRecord(ack) && ack.parts === true;
            const prepareMs = isRecord(ack) && integerIn(ack.prepareMs, 0, idleMs) ? ack.prepareMs : 0;
            // Exclude the receiver's offer handler and disk preparation from the estimate.
            const roundTrip = performance.now() - started - prepareMs;
            const finalDigest = offerDigest && isRecord(ack) && ack.finalDigest === true;
            if (!negotiated && !finalDigest && ack !== 0)
                throw new Error('Invalid begin acknowledgement');
            const start = isRecord(ack) && ack.resumeFrom !== undefined ? ack.resumeFrom : 0;
            if (!integerIn(start, 0, Math.max(0, size - 1)) || (start && !options.resume)) {
                throw new Error('Invalid resume offset');
            }
            const hash = sha256.create();
            if (start)
                await hashPrefix(hash, source, start, AbortSignal.any([lifetime, AbortSignal.timeout(idleMs)]));
            if (onProgress)
                await report(start);
            const adaptive = negotiated && isRecord(ack) && ack.adaptive === true;
            let pipeline = negotiated && size - start > minPipelineBytes && roundTrip >= pipelineThresholdMs;
            let cooldown = 0;
            const pending = [];
            for (let offset = start; offset < size;) {
                const length = Math.min(chunkBytes, size - offset);
                const readSignal = AbortSignal.any([lifetime, AbortSignal.timeout(idleMs)]);
                assertActive(readSignal);
                const chunk = await bounded(Promise.resolve(source.read(offset, length)), readSignal);
                if (!(chunk instanceof Uint8Array) || chunk.length !== length)
                    throw new Error('Invalid source chunk length');
                hash.update(chunk);
                const step = pipeline ? partBytes : chunkBytes;
                const rangeStart = performance.now();
                let fast = 0;
                for (let i = 0; i < length; i += step) {
                    assertActive(lifetime);
                    const end = offset + Math.min(i + step, length);
                    const metadata = { op: 'chunk', offset: offset + i };
                    if (pipeline)
                        metadata.part = true;
                    if (finalDigest && end === size)
                        metadata.digest = bytesToHex(hash.digest());
                    // The caller can reuse its read buffer as soon as the next range is requested.
                    const payload = pipeline ? new Uint8Array(chunk.subarray(i, i + step)) : chunk;
                    if (!pipeline) {
                        if (await command(metadata, payload) !== end)
                            throw new Error('Invalid chunk acknowledgement');
                        continue;
                    }
                    const sentAt = performance.now();
                    const sent = command(metadata, payload).then(ack => {
                        if (performance.now() - sentAt < fastPartMs)
                            fast++;
                        if (ack !== end)
                            throw new Error('Invalid chunk acknowledgement');
                    });
                    // A later rejection must also interrupt a blocked earlier read or write.
                    void sent.catch(() => failed.abort());
                    pending.push(sent);
                    if (pending.length >= windowParts)
                        await pending.shift();
                }
                offset += length;
                const canSwitch = adaptive && size - offset > minPipelineBytes;
                // Require a window of fast replies and a lower exit threshold to avoid
                // oscillating near the entry threshold. Drain before changing framing.
                const switchBack = canSwitch && pipeline && fast >= windowParts;
                if (pipeline && (onProgress || switchBack)) {
                    await Promise.all(pending);
                    pending.length = 0;
                }
                if (switchBack) {
                    pipeline = false;
                }
                else if (canSwitch && !pipeline) {
                    const elapsed = performance.now() - rangeStart;
                    if (cooldown > 0)
                        cooldown--;
                    else if (elapsed >= slowRangeMs && elapsed < congestedRangeMs) {
                        // A slow range can also mean slow storage. Time a small reply before
                        // switching, with at most one sample per three slow serial ranges.
                        const sentAt = performance.now();
                        if (await command({ op: 'sample' }) !== offset)
                            throw new Error('Invalid sample acknowledgement');
                        pipeline = performance.now() - sentAt >= pipelineThresholdMs;
                        if (!pipeline)
                            cooldown = 2;
                    }
                }
                if (onProgress)
                    await report(offset);
            }
            if (pipeline)
                await Promise.all(pending);
            assertActive(lifetime);
            if (!finalDigest && await command({ op: 'end' }, bytesToHex(hash.digest())) !== size)
                throw new Error('Invalid end acknowledgement');
        }
        catch {
            failed.abort();
            if (!this.signal.aborted && !sender.signal.aborted) {
                void this.action.request(null, {
                    target, timeoutMs: 2000, signal: this.signal, metadata: { op: 'cancel', id }
                }).catch(() => { });
            }
            throw new NetworkError('transfer-interrupted', 'Transfer did not receive verified completion. Restart required.');
        }
        finally {
            if (this.outgoing.get(target) === sender)
                this.outgoing.delete(target);
        }
    }
}
