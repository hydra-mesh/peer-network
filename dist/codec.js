import { NetworkError } from './types.js';
async function transform(data, codec) {
    const reader = new Blob([new Uint8Array(data)]).stream().pipeThrough(codec).getReader();
    const chunks = [];
    let n = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done)
            break;
        if ((n += value.length) > 16384) {
            await reader.cancel();
            throw new NetworkError('invalid', 'Decoded pairing data exceeds 16 KiB');
        }
        chunks.push(new Uint8Array(value));
    }
    return new Uint8Array(await new Blob(chunks).arrayBuffer());
}
const hex = (a) => Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
const uuid = (a) => hex(a).replace(/^(........)(....)(....)(....)(.*)$/, '$1-$2-$3-$4-$5');
const unhex = (s) => s
    .replace(/[-:]/g, '')
    .match(/../g)
    .map((h) => parseInt(h, 16));
const raw64 = (s) => Array.from(atob(s), (x) => x.charCodeAt(0));
async function full(id, type, sdp) {
    return transform(new TextEncoder().encode(JSON.stringify([id, type, sdp])), new CompressionStream('deflate'));
}
function template(id, type, sdp, spec) {
    const ff = sdp.includes('o=mozilla...');
    const sid = BigInt(sdp.match(/^o=\S+ (\d+)/m)[1]);
    const [, foundation, name, port] = spec;
    const mdns = name.endsWith('.local');
    const address = mdns ? unhex(name.slice(0, -6)) : name.split('.').map(Number);
    const ints = new DataView(new ArrayBuffer(ff ? 10 : 14));
    ints.setBigUint64(0, sid);
    ints.setUint16(8, +port);
    if (!ff)
        ints.setUint32(10, +foundation);
    const info = (k) => sdp.match(new RegExp('^a=' + k + ':(.+)$', 'm'))[1];
    const bytes = Uint8Array.of(0xd0 +
        (sdp.includes('a=extmap-allow-mixed') ? 8 : 0) +
        (ff ? 4 : 0) +
        (mdns ? 2 : 0) +
        (type === 'answer' ? 1 : 0), ...unhex(id), ...new Uint8Array(ints.buffer), ...address, ...raw64(info('ice-ufrag')), ...raw64(info('ice-pwd')), ...unhex(info('fingerprint').split(' ')[1]));
    return bytes;
}
function expand(bytes) {
    const flags = bytes[0];
    if ((flags & 240) !== 208)
        invalid();
    const ff = flags & 4, mdns = flags & 2, type = flags & 1 ? 'answer' : 'offer';
    let at = 1;
    const take = (n) => new Uint8Array(bytes.subarray(at, (at += n)));
    const id = uuid(take(16));
    const ints = new DataView(take(ff ? 10 : 14).buffer);
    const sid = ints.getBigUint64(0), port = ints.getUint16(8);
    const addr = mdns ? uuid(take(16)) + '.local' : take(4).join('.');
    const field = (n) => btoa(String.fromCharCode(...take(n)));
    const u = field(ff ? 6 : 3), p = field(ff ? 24 : 18);
    const fp = 'a=fingerprint:sha-256 ' + hex(take(32)).toUpperCase().match(/../g).join(':');
    if (at !== bytes.length || port === 0)
        invalid();
    const m = 'm=application ' + (mdns ? 9 : port) + ' UDP/DTLS/SCTP webrtc-datachannel', c = 'c=IN IP4 ' + (mdns ? '0.0.0.0' : addr);
    const group = 'a=group:BUNDLE 0', opt = 'a=ice-options:trickle', pwd = 'a=ice-pwd:' + p, uf = 'a=ice-ufrag:' + u;
    const setup = 'a=setup:' + (type === 'answer' ? 'active' : 'actpass');
    const ext = flags & 8 ? ['a=extmap-allow-mixed'] : [];
    const body = ff
        ? [
            'a=sendrecv',
            ...ext,
            fp,
            group,
            opt,
            'a=msid-semantic:WMS *',
            m,
            c,
            'a=candidate:0 1 UDP 2122252543 ' + addr + ' ' + port + ' typ host',
            'a=candidate:1 1 TCP 2105524479 ' + addr + ' 9 typ host tcptype active',
            'a=sendrecv',
            'a=end-of-candidates',
            ...ext,
            pwd,
            uf,
            'a=mid:0',
            setup,
        ]
        : [
            group,
            ...ext,
            'a=msid-semantic: WMS',
            m,
            c,
            'a=candidate:' +
                ints.getUint32(10) +
                ' 1 udp 2113937151 ' +
                addr +
                ' ' +
                port +
                ' typ host generation 0 network-cost 999',
            uf,
            pwd,
            opt,
            fp,
            setup,
            'a=mid:0',
        ];
    const origin = ff
        ? 'o=mozilla...THIS_IS_SDPARTA-99.0 ' + sid + ' 0 IN IP4 0.0.0.0'
        : 'o=- ' + sid + ' 2 IN IP4 127.0.0.1';
    return [
        id,
        type,
        [
            'v=0',
            origin,
            's=-',
            't=0 0',
            ...body,
            'a=sctp-port:5000',
            'a=max-message-size:' + (ff ? 1073741823 : 262144),
            '',
        ].join('\r\n'),
    ];
}
function invalid() {
    throw new NetworkError('invalid', 'Invalid pairing data');
}
const utf = new TextEncoder();
const decode = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
function verify(tuple) {
    if (!Array.isArray(tuple) || tuple.length !== 3)
        invalid();
    const [id, type, sdp] = tuple;
    if (typeof id !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
        !['offer', 'answer'].includes(type) ||
        typeof sdp !== 'string' ||
        !sdp.startsWith('v=0\r\n') ||
        sdp.length > 14000 ||
        sdp.includes('\0'))
        invalid();
    return [id, type, sdp];
}
// CRC-16 detects accidental transmission errors, not identity or authorship.
export function crc(a) {
    let c = 65535;
    for (const x of a) {
        c ^= x << 8;
        for (let j = 0; j < 8; j++)
            c = ((c << 1) ^ (c & 32768 ? 0x1021 : 0)) & 65535;
    }
    return c;
}
function wrap(payload) {
    if (payload.length > 4094)
        invalid();
    const c = crc(payload);
    return Uint8Array.of(...payload, c >> 8, c & 255);
}
function delta(core, base, target) {
    let i = 0, j = 0;
    while (i < base.length && base[i] === target[i])
        i++;
    while (j < Math.min(base.length, target.length) - i && base.at(-1 - j) === target.at(-1 - j))
        j++;
    const insert = utf.encode(target.slice(i, target.length - j));
    if (insert.length > 512)
        return null;
    return Uint8Array.of(0xe1, core.length, ...core, i >> 8, i & 255, j >> 8, j & 255, ...insert);
}
export async function pack(id, type, sdp) {
    const tuple = verify([id, type, sdp]);
    let best = null;
    const candidates = sdp.matchAll(/^a=candidate:(\d+) 1 udp \d+ (\S+) (\d+) typ host/gim);
    let tried = 0;
    for (const candidate of candidates) {
        if (++tried > 12)
            break;
        try {
            const core = template(id, type, sdp, candidate);
            const [i, t, base] = expand(core);
            if (i !== id || t !== type)
                continue;
            const data = base === sdp ? core : delta(core, base, sdp);
            if (!data || (best && best.length <= data.length))
                continue;
            const wrapped = wrap(data);
            if ((await unpack(wrapped))[2] === sdp)
                best = data;
            if (base === sdp)
                break;
        }
        catch {
            /* Unknown profile. Try another local candidate or use full SDP. */
        }
    }
    if (!best || best.length > 228) {
        const zipped = await full(id, type, sdp);
        if (!best || zipped.length < best.length)
            best = zipped;
    }
    const result = wrap(best);
    if (JSON.stringify(await unpack(result)) !== JSON.stringify(tuple))
        invalid();
    return result;
}
export async function unpack(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 3)
        invalid();
    if (bytes.length > 4096)
        invalid();
    const data = new Uint8Array(bytes.subarray(0, -2));
    if (crc(data) !== ((bytes.at(-2) << 8) | bytes.at(-1)))
        throw new NetworkError('invalid', 'Damaged pairing data');
    try {
        if (data[0] === 120)
            return verify(JSON.parse(decode(await transform(data, new DecompressionStream('deflate')))));
        if (data[0] === 0xe1) {
            const n = data[1] + 2;
            const [id, type, base] = expand(data.slice(2, n));
            const fields = new DataView(data.buffer, data.byteOffset + n, 4);
            const i = fields.getUint16(0), j = fields.getUint16(2);
            if (i + j > base.length)
                invalid();
            return verify([id, type, base.slice(0, i) + decode(data.slice(n + 4)) + base.slice(base.length - j)]);
        }
        return verify(expand(data));
    }
    catch {
        invalid();
    }
}
export function fragment(bytes) {
    return ('#hm3=' +
        btoa(String.fromCharCode(...bytes))
            .replaceAll('+', '-')
            .replaceAll('/', '_')
            .replaceAll('=', ''));
}
export function payload(input) {
    if (typeof input !== 'string' || input.length > 16384)
        invalid();
    const match = input.trim().match(/^[^#]*(#hm3=([A-Za-z0-9_-]{1,5462}))$/);
    if (!match || match[2].length % 4 === 1)
        invalid();
    const bytes = Uint8Array.from(raw64(match[2].replaceAll('-', '+').replaceAll('_', '/')));
    if (bytes.length < 20 || fragment(bytes) !== match[1])
        invalid();
    return bytes;
}
export async function readFragment(input) {
    return unpack(payload(input));
}
