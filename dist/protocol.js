import { NetworkError } from './types.js';
export const maxMessageBytes = 128 * 1024;
export const chunkBytes = 256 * 1024;
export const maxFileBytes = 8 * 1024 ** 3;
export const maxProbeBytes = 16 * 1024 ** 2;
export const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
export const isTopic = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,95}$/.test(value);
export function assertTopic(value) {
    if (!isTopic(value))
        throw new NetworkError('invalid', 'Invalid message topic');
}
export function asBytes(payload) {
    if (payload instanceof ArrayBuffer)
        return new Uint8Array(payload);
    if (payload instanceof Uint8Array)
        return payload;
    return undefined;
}
export function messageSize(payload) {
    try {
        const bytes = asBytes(payload);
        if (bytes) {
            // A detached view reports zero bytes, just like a valid empty payload.
            if (!bytes.byteLength)
                bytes.values();
            return bytes.byteLength;
        }
        const json = JSON.stringify(payload, (_, value) => {
            if (isRecord(value) && Object.prototype.toString.call(value) !== '[object Object]') {
                throw new TypeError('Expected a JSON object');
            }
            if (typeof value === 'undefined' || typeof value === 'function' ||
                typeof value === 'symbol' || (typeof value === 'number' && !Number.isFinite(value))) {
                throw new TypeError('Expected JSON');
            }
            return value;
        });
        return new TextEncoder().encode(json).length;
    }
    catch {
        throw new NetworkError('invalid', 'Expected JSON or binary payload');
    }
}
export function expectSize(payload, max = maxMessageBytes) {
    // The UTF-8 representation cannot be shorter than the UTF-16 code unit count.
    if (typeof payload === 'string' && payload.length > max) {
        throw new NetworkError('invalid', 'Payload exceeds the size limit');
    }
    const size = messageSize(payload);
    if (size > max)
        throw new NetworkError('invalid', 'Payload exceeds the size limit');
    return size;
}
export function receivedPayload(value) {
    return asBytes(value) ?? value;
}
export function integerIn(value, min, max) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
export function assertActive(signal) {
    if (signal.aborted) {
        const timedOut = signal.reason?.name === 'TimeoutError';
        throw new NetworkError(timedOut ? 'timeout' : 'aborted', timedOut ? 'Operation timed out' : 'Operation aborted');
    }
}
export function bounded(work, signal) {
    return new Promise((resolve, reject) => {
        const abort = () => {
            try {
                assertActive(signal);
            }
            catch (error) {
                reject(error);
            }
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted)
            abort();
        void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}
