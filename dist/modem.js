// Import only these three modules. The barrel also loads unrelated barcode readers in the worker.
import GF from '@zxing/library/cjs/core/common/reedsolomon/GenericGF.js';
import Encoder from '@zxing/library/cjs/core/common/reedsolomon/ReedSolomonEncoder.js';
import Decoder from '@zxing/library/cjs/core/common/reedsolomon/ReedSolomonDecoder.js';
import { crc as checksum } from './codec.js';
import { NetworkError } from './types.js';
// Native Node ESM wraps transpiled CommonJS defaults. Some bundlers unwrap them.
const GenericGF = GF.default ?? GF;
const ReedSolomonEncoder = Encoder.default ?? Encoder;
const ReedSolomonDecoder = Decoder.default ?? Decoder;
const field = GenericGF.AZTEC_DATA_8;
const encoder = new ReedSolomonEncoder(field);
const decoder = new ReedSolomonDecoder(field);
export const sampleRate = 48_000;
const symbolLength = 960; // 20 ms, twelve 4-FSK carriers yielding three bytes per symbol
const frequencies = Array.from({ length: 48 }, (_, i) => 2 * Math.PI * (600 + 100 * i) / sampleRate);
const coefficients = frequencies.map(w => 2 * Math.cos(w));
const tables = frequencies.map((w, k) => Float32Array.from({ length: symbolLength }, (_, i) => Math.sin(w * i + k * k * .23)));
const invalid = () => new NetworkError('invalid', 'No complete audio packet. Retry or use the pairing URL.');
export function encode(bytes) {
    if (bytes.length > 230)
        throw new NetworkError('unsupported', 'Audio supports up to 230 bytes. Use the pairing URL.');
    const parity = bytes.length <= 199 ? 54 : 22;
    const version = parity === 54 ? 10 : 12;
    const crc = checksum(bytes);
    const data = Int32Array.of(...bytes, crc >> 8, crc & 255, ...new Uint8Array(parity));
    encoder.encode(data, parity);
    // Two headers let the receiver synchronize even if one is lost.
    const header = [72, 77, version, 0, bytes.length, 0];
    const packet = Uint8Array.of(72, 77, version + 32, ...header.slice(3), ...header, ...data);
    const audio = new Float32Array(14400 + symbolLength * Math.ceil(packet.length / 3) + 4800);
    for (let i = 0; i < 14400; i++) {
        const t = i % 4800 / 4800;
        const hz = [540, 810, 1080][Math.floor(i / 4800)];
        audio[i] = .21 * Math.sin(Math.PI * t) ** 2 * Math.sin(2 * Math.PI * hz * i / sampleRate);
    }
    for (let s = 0; s * 3 < packet.length; s++) {
        const offset = 14400 + s * symbolLength;
        for (let b = 0; b < 12; b++) {
            const v = (packet[3 * s + (b >> 2)] >> (2 * (b % 4))) & 3;
            const tone = tables[4 * b + v];
            for (let i = 0; i < symbolLength; i++)
                audio[offset + i] += .043 * tone[i];
        }
        for (let i = 0; i < 96; i++) {
            audio[offset + i] *= i / 96;
            audio[offset + symbolLength - 1 - i] *= i / 96;
        }
    }
    return audio;
}
// Both the central 10 ms and full 20 ms span integral cycles of every carrier.
function symbol(a, p, header = false, wide = false) {
    const bytes = [0, 0, 0];
    const margin = wide ? 0 : 240;
    // Speech masks the low four bands first. On a wide retry use the second
    // magic byte and the reserved upper byte of the length symbol instead.
    for (let b = wide && header ? 4 : 0; b < 12; b++) {
        let max = -1, winner = 0;
        for (let v = 0; v < 4; v++) {
            const f = coefficients[4 * b + v];
            let x = 0, y = 0;
            for (let i = p + margin; i < p + symbolLength - margin; i++) {
                const z = a[i] + x * f - y;
                y = x;
                x = z;
            }
            const power = x * x + y * y - f * x * y;
            if (power > max) {
                winner = v;
                max = power;
            }
        }
        if (header && b < 8 && winner !== (([72, 77][b >> 2] >> (2 * (b % 4))) & 3))
            return [];
        bytes[b >> 2] |= winner << (2 * (b % 4));
    }
    return bytes;
}
function scan(a, wide = false) {
    for (let p = 0; p + 3 * symbolLength < a.length && (!wide || p <= 7200); p += 120) {
        const header = symbol(a, p, true, wide);
        if (!header.length)
            continue;
        const skip = header[2] >= 32 ? 2 : 0;
        const version = header[2] - skip * 16;
        if (version !== 10 && version !== 12)
            continue;
        const parity = version === 10 ? 54 : 22;
        const [high, len, reserved] = symbol(a, p + symbolLength, false, wide);
        if ((wide ? reserved : high) || len < 20 || len > Math.min(230, 253 - parity))
            continue;
        if (p + (skip + Math.ceil((len + 8 + parity) / 3)) * symbolLength > a.length)
            continue;
        // Reed–Solomon strips leading zero coefficients using typed-array subarray().
        const data = new Int32Array(len + 2 + parity);
        for (let i = 0; i < data.length; i += 3) {
            const trio = symbol(a, p + (2 + skip + i / 3) * symbolLength, false, wide);
            data.set(trio.slice(0, data.length - i), i);
        }
        try {
            decoder.decode(data, parity);
        }
        catch {
            continue;
        }
        const bytes = Uint8Array.from(data.slice(0, len));
        if (checksum(bytes) === (data[len] << 8 | data[len + 1]))
            return bytes;
    }
}
// Estimate a common sample rate error using the relative energy of the three preamble tones.
function tone(a, mid, hz, half) {
    const w = 2 * Math.PI * hz / sampleRate;
    let x = 0, y = 0, energy = 0;
    for (let j = -half; j < half; j += 6) {
        const sample = a[mid + j] ?? 0;
        x += sample * Math.cos(w * j);
        y += sample * Math.sin(w * j);
        energy += sample * sample;
    }
    return 6 * (x * x + y * y) / (half * energy + 1e-12);
}
export function decode(a) {
    if (!(a instanceof Float32Array) || !a.length || a.length > sampleRate * 16 || !a.every(Number.isFinite)) {
        throw new NetworkError('invalid', 'Expected up to 16 seconds of finite mono 48 kHz samples');
    }
    let first = -1, best = 0, pos = 0;
    for (let mid = 960; mid + 10560 < a.length; mid += 480) {
        const x = tone(a, mid, 540, 720);
        if (x < .095)
            continue;
        const y = tone(a, mid + 4800, 810, 720);
        const z = tone(a, mid + 9600, 1080, 720);
        if (y >= .095 && z >= .095) {
            if (first < 0)
                first = mid;
            if (mid - first > 9600)
                throw new NetworkError('invalid', 'Multiple signals. Play one invitation at a time.');
        }
        if (x + y + z > best) {
            best = x + y + z;
            pos = mid;
        }
    }
    const quick = scan(a);
    if (quick)
        return quick;
    // Retry only near a detected preamble. The full window averages more speech
    // interference, but loses timing tolerance. Keep the original decoder first.
    if (best > .85) {
        const start = Math.max(0, pos + 9600);
        const recovered = scan(a.subarray(start, start + 3 * sampleRate), true);
        if (recovered)
            return recovered;
    }
    if (best <= 1.15)
        throw invalid();
    let score = 0, scale = 1;
    for (let i = -32; i <= 32; i++) {
        const factor = 1 + i * .0005;
        const quality = [540, 810, 1080].reduce((v, h, k) => v + tone(a, pos + Math.round(k * 4800 / factor), h * factor, 1500), 0);
        if (quality > score) {
            score = quality;
            scale = factor;
        }
    }
    if (Math.abs(scale - 1) < .001)
        throw invalid();
    for (const delta of [0, .001, -.001, .002, -.002]) {
        const factor = scale + delta;
        const start = Math.max(0, pos - 4000);
        const copy = new Float32Array(Math.min(sampleRate * 4, Math.floor((a.length - start - 1) * factor)));
        for (let i = 0; i < copy.length; i++) {
            const t = start + i / factor, h = Math.floor(t);
            copy[i] = a[h] * (1 - t + h) + a[h + 1] * (t - h);
        }
        const bytes = scan(copy);
        if (bytes)
            return bytes;
    }
    throw invalid();
}
