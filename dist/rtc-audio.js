import { isRecord } from './protocol.js';
import { NetworkError } from './types.js';
// Only the elected coordinator grants offer turns. This avoids simultaneous
// local offers when both participants publish from the same user gesture.
export class AudioSession {
    pc;
    coordinator;
    send;
    stream;
    error;
    sent = new Map();
    remote = new Map();
    dirty = false;
    busy = false;
    requested = false;
    closed = false;
    timer;
    chain = Promise.resolve();
    constructor(pc, coordinator, send, stream, error) {
        this.pc = pc;
        this.coordinator = coordinator;
        this.send = send;
        this.stream = stream;
        this.error = error;
        pc.ontrack = event => {
            for (const stream of event.streams)
                this.stream(stream, this.remote.get(stream.id));
        };
    }
    add(stream, metadata) {
        if (this.closed || !this.pc.addTrack)
            throw new NetworkError('unsupported', 'Track publishing unavailable');
        const sender = this.pc.addTrack(stream.getAudioTracks()[0], stream);
        this.sent.set(stream, { sender, metadata });
        this.changed();
    }
    remove(stream) {
        const item = this.sent.get(stream);
        if (!item || this.closed)
            return;
        this.sent.delete(stream);
        this.pc.removeTrack(item.sender);
        this.changed();
    }
    changed() {
        if (this.dirty)
            return;
        this.dirty = true;
        if (this.coordinator)
            this.enqueue(() => this.schedule());
        else {
            this.watch();
            try {
                this.send({ op: 'request' });
            }
            catch (error) {
                this.fail(error);
                throw error;
            }
        }
    }
    // A missing grant is just as terminal as a missing answer. A delayed
    // description must never be applied after this turn has been abandoned.
    watch() {
        if (this.timer !== undefined)
            return;
        this.timer = setTimeout(() => this.fail(new NetworkError('timeout', 'Audio negotiation timed out')), 10000);
    }
    fail(error) {
        if (this.closed)
            return;
        this.close();
        this.error(error instanceof NetworkError ? error :
            new NetworkError('disconnected', 'Audio negotiation failed', { cause: error }));
    }
    enqueue(run) {
        this.chain = this.chain.then(() => this.closed ? undefined : run()).catch(e => {
            this.fail(e);
        });
        return this.chain;
    }
    async schedule() {
        if (this.busy || (!this.dirty && !this.requested))
            return;
        this.busy = true;
        this.watch();
        if (this.requested) {
            this.requested = false;
            this.send({ op: 'grant' });
        }
        else
            await this.describe('offer');
    }
    async describe(op) {
        if (op === 'offer')
            this.dirty = false;
        const description = op === 'offer' ? await this.pc.createOffer() : await this.pc.createAnswer();
        if (this.closed)
            return;
        await this.pc.setLocalDescription(description);
        const streams = {};
        for (const [stream, item] of this.sent)
            if (item.metadata !== undefined)
                streams[stream.id] = item.metadata;
        if (!this.closed)
            this.send({ op, sdp: this.pc.localDescription.sdp, streams });
    }
    receive(data) {
        return this.enqueue(async () => {
            if (!isRecord(data))
                throw new NetworkError('invalid', 'Invalid audio negotiation');
            const op = data.op;
            if (op === 'request' && this.coordinator) {
                this.requested = true;
                return this.schedule();
            }
            if (op === 'grant' && !this.coordinator)
                return this.describe('offer');
            if ((op !== 'offer' && op !== 'answer') || typeof data.sdp !== 'string' ||
                data.sdp.length > 65536 || !isRecord(data.streams) ||
                data.sdp.split(/\r?\n/).some(line => line.startsWith('a=candidate:') && !/ typ host( |$)/.test(line))) {
                throw new NetworkError('invalid', 'Invalid audio description');
            }
            this.watch();
            this.remote = new Map(Object.entries(data.streams));
            await this.pc.setRemoteDescription({ type: op, sdp: data.sdp });
            if (this.closed)
                return;
            if (op === 'offer')
                await this.describe('answer');
            if (this.closed)
                return;
            clearTimeout(this.timer);
            this.timer = undefined;
            if (this.coordinator) {
                this.busy = false;
                await this.schedule();
            }
            else if (this.dirty)
                this.watch();
        });
    }
    close() {
        this.closed = true;
        clearTimeout(this.timer);
        this.pc.ontrack = null;
        this.sent.clear();
        this.remote.clear();
    }
}
