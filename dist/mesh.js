import { fragment, pack, readFragment } from './codec.js';
import { bounded, isRecord } from './protocol.js';
import { NetworkError } from './types.js';
const valid = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const invalid = () => new NetworkError('invalid', 'Invalid local connection description');
const lifetime = 90_000;
const capacity = 16;
const channel = 'hm-mesh';
const error = (cause) => cause instanceof NetworkError
    ? cause
    : new NetworkError('invalid', 'Could not negotiate a local connection', { cause });
export function validate(sdp) {
    if (typeof sdp !== 'string' || sdp.length > 14000 || !sdp.startsWith('v=0\r\n') || sdp.includes('\0'))
        throw invalid();
    const lines = sdp.split(/\r?\n/);
    const candidates = lines.filter((l) => /^a=candidate:/i.test(l));
    if (!candidates.length)
        throw new NetworkError('unsupported', 'No local ICE candidate. Check network and privacy settings.');
    if (lines.filter((l) => l.startsWith('m=')).length !== 1 ||
        !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r?$/m.test(sdp) ||
        candidates.some((l) => !/^a=candidate:\S+ 1 (udp|tcp) \d+ \S+ \d+ typ host( |$)/i.test(l)))
        throw invalid();
}
async function local(e) {
    const c = e.pc;
    const signal = e.life.signal;
    const desc = await bounded(c.signalingState === 'stable' ? c.createOffer() : c.createAnswer(), signal);
    await bounded(c.setLocalDescription(desc), signal);
    if (c.iceGatheringState !== 'complete') {
        await new Promise((ok, fail) => {
            const done = (err) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
                c.onicegatheringstatechange = null;
                if (err)
                    fail(err);
                else
                    ok();
            };
            const cancel = () => done(new NetworkError('aborted', 'Pairing cancelled'));
            const timer = setTimeout(() => done(new NetworkError('timeout', 'ICE gathering timed out')), 10000);
            signal.addEventListener('abort', cancel, { once: true });
            c.onicegatheringstatechange = () => {
                if (c.iceGatheringState === 'complete')
                    done();
            };
            if (signal.aborted)
                cancel();
            else if (c.iceGatheringState === 'complete')
                done();
        });
    }
    const sdp = c.localDescription?.sdp;
    validate(sdp);
    return { type: desc.type, sdp };
}
export class Mesh {
    options;
    me;
    rtc;
    links = new Map();
    pending = new Map();
    all = new Set();
    offers = new Map();
    seen = new Map();
    attempts = new Map();
    heartbeat;
    closed = false;
    generation = 0;
    scheduled;
    lastTick = performance.now();
    tick = 0;
    constructor(options) {
        this.options = options;
        this.rtc = options.rtc ?? globalThis.RTCPeerConnection;
        if (typeof this.rtc !== 'function' || !globalThis.crypto?.randomUUID)
            throw new NetworkError('unsupported', 'WebRTC and a secure context are required');
        this.me = crypto.randomUUID();
        for (const name of ['freeze', 'resume'])
            globalThis.document?.addEventListener(name, this.lifecycle);
        this.heartbeat = setInterval(() => this.pulse(), 1250);
    }
    assertOpen() {
        if (this.closed)
            throw new NetworkError('closed', 'Network closed');
    }
    async read(input) {
        this.assertOpen();
        const generation = this.generation;
        const packet = await readFragment(input);
        this.assertOpen();
        if (generation !== this.generation)
            throw new NetworkError('aborted', 'Pairing cancelled');
        validate(packet[2]);
        return packet;
    }
    async createInvitation() {
        this.assertOpen();
        // The timestamp travels in the first four bytes of the correlation ID.
        const ref = Math.floor(Date.now() / 1000)
            .toString(16)
            .padStart(8, '0') + crypto.randomUUID().slice(8);
        const e = this.edge(ref);
        this.offers.set(ref, e);
        try {
            this.attach(e, e.pc.createDataChannel(channel));
            const desc = await local(e);
            return fragment(await bounded(pack(ref, 'offer', desc.sdp), e.life.signal));
        }
        catch (cause) {
            this.drop(e);
            throw error(cause);
        }
    }
    async acceptInvitation(invitation) {
        const [ref, type, sdp] = await this.read(invitation);
        const now = Date.now();
        const issued = parseInt(ref.slice(0, 8), 16) * 1000;
        if (type !== 'offer' || this.offers.has(ref) || this.seen.has(ref))
            throw new NetworkError('invalid', 'Unexpected or duplicate invitation');
        if (issued > now + 30000 || issued + lifetime <= now)
            throw new NetworkError('timeout', 'Expired invitation or device clock mismatch');
        for (const [key, expiry] of this.seen)
            if (expiry <= now)
                this.seen.delete(key);
        if (this.seen.size >= 256)
            throw new NetworkError('busy', 'Too many recent invitations');
        const e = this.edge(ref);
        this.seen.set(ref, issued + lifetime);
        try {
            await bounded(e.pc.setRemoteDescription({ type, sdp }), e.life.signal);
            const desc = await local(e);
            return fragment(await bounded(pack(ref, 'answer', desc.sdp), e.life.signal));
        }
        catch (cause) {
            this.drop(e);
            throw error(cause);
        }
    }
    async acceptAnswer(answer) {
        const [ref, type, sdp] = await this.read(answer);
        const e = this.offers.get(ref);
        if (type !== 'answer' || !e || e.answering || e.pc.signalingState !== 'have-local-offer')
            throw new NetworkError('invalid', 'No matching pending invitation');
        if (parseInt(ref.slice(0, 8), 16) * 1000 + lifetime <= Date.now()) {
            this.drop(e);
            throw new NetworkError('timeout', 'Invitation expired');
        }
        e.answering = true;
        try {
            await bounded(e.pc.setRemoteDescription({ type, sdp }), e.life.signal);
            this.offers.delete(ref);
        }
        catch (cause) {
            this.drop(e);
            throw error(cause);
        }
    }
    cancelPairing() {
        this.generation++;
        for (const e of this.all)
            if (!e.id)
                this.drop(e);
    }
    dropPeer(id) {
        const e = this.links.get(id);
        if (e)
            this.drop(e);
    }
    schedule() {
        if (this.closed || this.scheduled)
            return;
        this.scheduled = setTimeout(() => {
            this.scheduled = undefined;
            this.discover();
        }, 350);
    }
    send(edge, msg) {
        if (edge?.dc?.readyState !== 'open' || edge.dc.bufferedAmount > 262144)
            return false;
        try {
            edge.dc.send(JSON.stringify(msg));
            return true;
        }
        catch {
            this.schedule();
            return false;
        }
    }
    announce() {
        for (const e of this.links.values())
            this.send(e, { kind: 'list', ids: [...this.links.keys()] });
    }
    lifecycle = (event) => {
        for (const e of this.links.values()) {
            if (event.type === 'resume')
                e.last = performance.now();
            this.send(e, { kind: event.type });
        }
    };
    pulse() {
        const now = performance.now();
        this.tick++;
        for (const e of this.links.values()) {
            if (now - this.lastTick > 3000)
                e.last = now;
            if (e.until && now < e.until)
                continue;
            if (e.until || now - e.last > 6500)
                this.drop(e);
            else
                this.send(e, this.tick % 3 ? { kind: 'pulse' } : { kind: 'list', ids: [...this.links.keys()] });
        }
        this.lastTick = now;
    }
    drop(e) {
        if (!this.all.delete(e))
            return;
        clearTimeout(e.timer);
        e.life.abort();
        if (this.offers.get(e.ref) === e)
            this.offers.delete(e.ref);
        if (e.id && this.pending.get(e.id) === e)
            this.pending.delete(e.id);
        const active = e.id && this.links.get(e.id) === e;
        e.pc.onconnectionstatechange = e.pc.ondatachannel = null;
        if (e.dc)
            e.dc.onclose = e.dc.onopen = e.dc.onmessage = null;
        if (active && e.id) {
            this.links.delete(e.id);
            this.options.onLeave(e.id);
            for (const child of this.pending.values())
                if (child.via === e)
                    this.drop(child);
        }
        e.pc.close();
        if (!this.closed && active)
            this.announce();
        if (e.id)
            this.schedule();
    }
    edge(ref, id, via) {
        this.assertOpen();
        if (this.all.size >= capacity)
            throw new NetworkError('busy', 'No available connection slots');
        // Some Node implementations default to a public STUN service even with an empty list.
        const config = { iceServers: [], iceUseDefaultStunServer: false };
        let pc;
        try {
            pc = new this.rtc(config);
        }
        catch (cause) {
            throw new NetworkError('unsupported', 'Could not create a local WebRTC connection', { cause });
        }
        const e = {
            id,
            via,
            ref,
            nonce: crypto.randomUUID(),
            pc,
            neighbors: [],
            last: performance.now(),
            life: new AbortController(),
        };
        this.all.add(e);
        if (id)
            this.pending.set(id, e);
        e.timer = setTimeout(() => {
            this.drop(e);
            if (!id)
                this.options.onError(new NetworkError('timeout', 'Pairing expired'));
        }, id ? 25000 : lifetime);
        e.pc.onconnectionstatechange = () => {
            if (!['closed', 'failed'].includes(e.pc.connectionState))
                return;
            const failed = !e.id && e.pc.connectionState === 'failed' && this.all.has(e);
            this.drop(e);
            if (failed)
                this.options.onError(new NetworkError('disconnected', 'Pairing failed. Check the local network and create a fresh invitation.'));
        };
        e.pc.ondatachannel = (event) => this.attach(e, event.channel);
        return e;
    }
    attach(e, d) {
        if (e.dc || d.label !== channel) {
            d.close();
            return;
        }
        e.dc = d;
        d.onclose = () => this.drop(e);
        let sent = false;
        d.onopen = () => {
            if (!sent)
                sent = this.send(e, { kind: 'hello', id: this.me, nonce: e.nonce });
        };
        d.onmessage = (event) => {
            if (!this.all.has(e) || typeof event.data !== 'string' || event.data.length > 18000)
                return;
            this.receive(e, event.data).catch((err) => {
                if (this.all.has(e))
                    this.options.onError(error(err));
            });
        };
        if (d.readyState === 'open')
            d.onopen(new Event('open'));
    }
    discover() {
        if (this.closed)
            return;
        const routes = new Map();
        for (const route of this.links.values())
            for (const id of route.neighbors) {
                if (!routes.has(id))
                    routes.set(id, []);
                routes.get(id).push(route);
            }
        for (const id of this.attempts.keys())
            if (!routes.has(id) && !this.pending.has(id))
                this.attempts.delete(id);
        for (const [id, options] of routes) {
            if (this.me >= id || this.links.has(id) || this.pending.has(id) || this.all.size >= capacity)
                continue;
            // A stale advertised neighbor must not keep creating peer connections forever.
            const pathKey = options
                .map((route) => route.nonce)
                .sort()
                .join('');
            const prior = this.attempts.get(id);
            const retry = prior?.routes === pathKey ? prior : { count: 0, after: 0, routes: pathKey };
            if (retry.count >= Math.max(6, options.length) || performance.now() < retry.after)
                continue;
            const via = options[retry.count % options.length];
            retry.count++;
            retry.after = performance.now() + (retry.count % 3 === 0 ? 10000 : 300);
            this.attempts.set(id, retry);
            this.introduce(id, via).catch((err) => {
                if (!this.closed)
                    this.options.onError(error(err));
            });
        }
    }
    async introduce(id, via) {
        const e = this.edge(crypto.randomUUID(), id, via);
        try {
            this.attach(e, e.pc.createDataChannel(channel));
            const desc = await local(e);
            if (this.pending.get(id) === e && !this.send(via, { kind: 'forward', to: id, ref: e.ref, desc }))
                this.drop(e);
        }
        catch (cause) {
            if (this.all.has(e)) {
                this.drop(e);
                throw cause;
            }
        }
    }
    async receive(e, raw) {
        const m = JSON.parse(raw);
        if (!isRecord(m) || typeof m.kind !== 'string')
            throw invalid();
        e.last = performance.now();
        if (!e.rank) {
            if (m.kind !== 'hello' ||
                !valid(m.id) ||
                !valid(m.nonce) ||
                m.id === this.me ||
                (e.id && e.id !== m.id))
                return this.drop(e);
            const previous = this.links.get(m.id);
            // Rank crossed offers identically, even with opposite arrival order.
            e.rank = [e.nonce, m.nonce].sort().join('');
            if (previous && previous.rank <= e.rank)
                return this.drop(e);
            clearTimeout(e.timer);
            e.id = m.id;
            this.attempts.delete(e.id);
            const old = this.pending.get(e.id);
            if (old && old !== e)
                this.drop(old);
            this.pending.delete(e.id);
            if (previous)
                this.drop(previous);
            if (!this.all.has(e))
                return;
            e.via = undefined;
            this.links.set(e.id, e);
            try {
                this.options.onJoin(e.id, e.pc);
            }
            catch (cause) {
                this.drop(e);
                this.options.onError(error(cause));
                return;
            }
            this.announce();
            return;
        }
        if (m.kind === 'freeze') {
            e.until = performance.now() + 24000;
            return;
        }
        e.until = undefined;
        if (m.kind === 'list' && Array.isArray(m.ids)) {
            e.neighbors = [...new Set(m.ids.slice(0, capacity).filter(valid))];
            for (const child of this.pending.values())
                if (child.via === e && child.id && !e.neighbors.includes(child.id))
                    this.drop(child);
            this.discover();
        }
        if (m.kind === 'forward' && valid(m.to) && valid(m.ref) && m.to !== e.id) {
            if (!this.send(this.links.get(m.to), { kind: 'via', from: e.id, ref: m.ref, desc: m.desc }))
                this.send(e, { kind: 'unreachable', to: m.to, ref: m.ref });
            return;
        }
        if (m.kind === 'unreachable' && valid(m.to)) {
            const target = this.pending.get(m.to);
            if (target && target.ref === m.ref && target.via === e)
                this.drop(target);
            return;
        }
        if (m.kind !== 'via' || !valid(m.from) || !valid(m.ref) || m.from === this.me || this.links.has(m.from))
            return;
        if (!isRecord(m.desc))
            throw invalid();
        const { type, sdp } = m.desc;
        validate(sdp);
        if (type === 'offer' && m.from < this.me && !this.pending.has(m.from)) {
            const child = this.edge(m.ref, m.from, e);
            try {
                await bounded(child.pc.setRemoteDescription({ type, sdp }), child.life.signal);
                const desc = await local(child);
                if (this.pending.get(m.from) === child &&
                    !this.send(e, { kind: 'forward', to: m.from, ref: m.ref, desc }))
                    this.drop(child);
            }
            catch (err) {
                if (this.all.has(child)) {
                    this.drop(child);
                    throw err;
                }
            }
        }
        else if (type === 'answer') {
            const child = this.pending.get(m.from);
            if (child && child.ref === m.ref && child.via === e && !child.answering) {
                child.answering = true;
                try {
                    await bounded(child.pc.setRemoteDescription({ type, sdp }), child.life.signal);
                }
                catch (cause) {
                    if (this.all.has(child)) {
                        this.drop(child);
                        throw cause;
                    }
                }
            }
        }
    }
    close() {
        this.closed = true;
        for (const name of ['freeze', 'resume'])
            globalThis.document?.removeEventListener(name, this.lifecycle);
        clearTimeout(this.scheduled);
        clearInterval(this.heartbeat);
        for (const e of this.all)
            this.drop(e);
        this.seen.clear();
        this.attempts.clear();
    }
}
