import { Mesh } from './mesh.js';
import { AudioSession } from './rtc-audio.js';
import { asBytes, assertActive, bounded, chunkBytes, integerIn, isRecord } from './protocol.js';
import { NetworkError } from './types.js';
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const fragment = 16 * 1024;
const maxHeader = 8192;
const maxBody = chunkBytes;
const offline = () => new NetworkError('disconnected', 'Peer channel unavailable');
const invalid = () => new NetworkError('invalid', 'Invalid peer frame');
// Ordered SCTP channel. One small JSON header followed by exactly size bytes.
// Synchronous writes prevent interleaving. A partial write invalidates the channel.
function write(link, packet, value) {
    const channel = link.channel;
    if (channel.readyState !== 'open')
        throw offline();
    const binary = asBytes(value);
    const bytes = binary ?? utf8.encode(JSON.stringify(value));
    const header = JSON.stringify({ ...packet, binary: !!binary, size: bytes.length });
    if (bytes.length > maxBody || utf8.encode(header).length > maxHeader)
        throw invalid();
    if (channel.bufferedAmount + bytes.length > 4 * 1024 ** 2)
        throw new NetworkError('busy', 'Peer queue is full');
    try {
        channel.send(header);
        for (let offset = 0; offset < bytes.length; offset += fragment) {
            channel.send(bytes.slice(offset, offset + fragment));
        }
    }
    catch {
        channel.close();
        throw offline();
    }
}
function reader(deliver) {
    let header;
    let buffer;
    let offset = 0;
    return (data) => {
        if (!header) {
            if (typeof data !== 'string' || data.length > maxHeader)
                throw invalid();
            const h = JSON.parse(data);
            if (!isRecord(h) || !integerIn(h.size, 0, maxBody) || typeof h.binary !== 'boolean' ||
                typeof h.name !== 'string' || !['request', 'response', 'message'].includes(String(h.kind)) ||
                (h.kind !== 'message' && (typeof h.id !== 'string' || h.id.length !== 36)))
                throw invalid();
            header = h;
            buffer = new Uint8Array(h.size);
            offset = 0;
        }
        else {
            const part = data instanceof ArrayBuffer || data instanceof Uint8Array ? new Uint8Array(data) : null;
            if (!part?.length || part.length > fragment || offset + part.length > buffer.length)
                throw invalid();
            buffer.set(part, offset);
            offset += part.length;
        }
        if (offset === buffer.length) {
            const complete = header;
            header = undefined;
            deliver(complete, complete.binary ? buffer : JSON.parse(decoder.decode(buffer)), offset);
        }
    };
}
export class Action {
    transport;
    name;
    guard;
    message;
    handle;
    constructor(transport, name) {
        this.transport = transport;
        this.name = name;
    }
    onReceive(handler, _options) { this.guard = handler; }
    onMessage(handler, _options) { this.message = handler; }
    onRequest(handler, _options) { this.handle = handler; }
    async send(data, { target, metadata, signal }) {
        assertActive(signal);
        for (const id of [target].flat())
            write(this.transport.link(id), { name: this.name, metadata, kind: 'message' }, data);
    }
    async request(data, { target, metadata, signal, timeoutMs }) {
        const link = this.transport.link(target);
        const lifetime = AbortSignal.any([signal, link.life.signal, AbortSignal.timeout(timeoutMs)]);
        assertActive(lifetime);
        const id = crypto.randomUUID();
        try {
            return await bounded(new Promise((resolve, reject) => {
                link.pending.set(id, { name: this.name, resolve, reject });
                write(link, { name: this.name, metadata, kind: 'request', id }, data);
            }), lifetime);
        }
        finally {
            link.pending.delete(id);
        }
    }
}
export class Transport {
    mesh;
    links = new Map();
    actions = new Map();
    joined;
    departed;
    stream;
    error;
    probe = this.makeAction('ping');
    constructor(rtc) {
        this.mesh = new Mesh({
            rtc,
            onJoin: (id, pc) => this.attach(id, pc),
            onLeave: id => this.detach(id),
            onError: error => this.report(error)
        });
        this.probe.guard = ctx => ctx.byteLength <= 4;
        this.probe.handle = async () => null;
    }
    report(error) {
        this.error?.(error instanceof NetworkError ? error : new NetworkError('disconnected', 'Transport operation failed', { cause: error }));
    }
    attach(id, connection) {
        this.detach(id);
        const peer = { peerId: id, userId: id };
        const channel = connection.createDataChannel('peer-network-v1', { negotiated: true, id: 42 });
        channel.binaryType = 'arraybuffer';
        const life = new AbortController();
        const drop = () => { if (this.links.get(id) === link)
            this.mesh.dropPeer(id); };
        const audio = new AudioSession(connection, this.mesh.me < id, data => write(link, { kind: 'message', name: 'media' }, data), (stream, metadata) => this.stream?.(stream, { ...peer, metadata }), error => {
            // An outstanding offer cannot be replayed safely. Re-pair just this edge.
            this.report(error);
            drop();
        });
        const link = { connection, channel, audio, life, pending: new Map(), ready: false, timer: setTimeout(drop, 10000) };
        this.links.set(id, link);
        const read = reader((header, data, size) => {
            void this.receive(link, peer, header, data, size).catch(error => this.report(error));
        });
        channel.onmessage = event => {
            if (life.signal.aborted)
                return;
            try {
                read(event.data);
            }
            catch {
                this.report(invalid());
                drop();
            }
        };
        channel.onclose = drop;
        channel.onerror = drop;
        const open = () => {
            if (link.ready || life.signal.aborted)
                return;
            clearTimeout(link.timer);
            link.ready = true;
            this.joined?.(peer);
        };
        channel.onopen = open;
        if (channel.readyState === 'open')
            open();
    }
    async receive(link, peer, h, data, byteLength) {
        if (h.name === 'media' && h.kind === 'message')
            return link.audio.receive(data);
        const action = this.actions.get(h.name);
        if (!action)
            throw invalid();
        const context = { ...peer, kind: h.kind, metadata: h.metadata, byteLength, signal: link.life.signal };
        const allowed = action.guard?.(context);
        if (h.kind === 'response') {
            const pending = link.pending.get(h.id);
            if (pending?.name !== h.name)
                return;
            if (!allowed || h.rejected)
                pending.reject({ kind: 'rejected' });
            else
                pending.resolve(data);
        }
        else if (h.kind === 'message') {
            if (allowed)
                action.message?.(data, context);
        }
        else {
            let result = null;
            let rejected = !allowed || !action.handle;
            if (!rejected) {
                try {
                    result = await action.handle(data, context);
                }
                catch {
                    rejected = true;
                }
            }
            if (!context.signal.aborted)
                write(link, { name: h.name, id: h.id, kind: 'response', rejected }, result);
        }
    }
    detach(id) {
        const link = this.links.get(id);
        if (!link)
            return;
        this.links.delete(id);
        clearTimeout(link.timer);
        link.channel.onopen = link.channel.onmessage = link.channel.onerror = link.channel.onclose = null;
        link.audio.close();
        if (link.ready)
            this.departed?.({ peerId: id, userId: id });
        link.life.abort();
        link.pending.clear();
        link.channel.close();
    }
    link(id) {
        const link = this.links.get(id);
        if (!link?.ready)
            throw offline();
        return link;
    }
    makeAction(name) {
        const action = new Action(this, name);
        this.actions.set(name, action);
        return action;
    }
    onPeerJoin(handler, _options) { this.joined = handler; }
    onPeerLeave(handler, _options) { this.departed = handler; }
    onPeerStream(handler, _options) { this.stream = handler; }
    onError(handler, _options) { this.error = handler; }
    getPeers() { return Object.fromEntries(this.links); }
    async ping(target) {
        const start = performance.now();
        await this.probe.request(null, { target, timeoutMs: 10000, signal: this.link(target).life.signal });
        return performance.now() - start;
    }
    async addStream(stream, { target, metadata }) {
        await Promise.all([target].flat().map(id => this.link(id).audio.add(stream, metadata)));
    }
    removeStream(stream, { target }) {
        for (const id of [target].flat())
            this.links.get(id)?.audio.remove(stream);
    }
    leave() {
        this.mesh.close();
        for (const id of this.links.keys())
            this.detach(id);
        this.actions.clear();
    }
}
