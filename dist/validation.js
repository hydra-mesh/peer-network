import { integerIn, isRecord } from './protocol.js';
import { NetworkError } from './types.js';
/** Fail before registering a handler or submitting work to the transport. */
export function assertCallback(value) {
    if (typeof value !== 'function')
        throw new NetworkError('invalid', 'Expected a callback function');
}
/** Check the JavaScript options bag before using defaults or composing deadlines. */
export function assertOptions(value) {
    if (!isRecord(value) || Object.prototype.toString.call(value) !== '[object Object]') {
        throw new NetworkError('invalid', 'Expected an options object');
    }
    if (value.signal !== undefined && !(value.signal instanceof AbortSignal)) {
        throw new NetworkError('invalid', 'Expected an AbortSignal');
    }
    if (value.onProgress !== undefined)
        assertCallback(value.onProgress);
}
/** A missing ID must never turn a directed operation into a broadcast. */
export function assertPeerId(value) {
    if (typeof value !== 'string' || !value.trim())
        throw new NetworkError('invalid', 'Expected a peer ID');
}
/** Validate the source before the receiver allocates a sink. */
export function assertSource(source, limit) {
    if (!source || typeof source.name !== 'string' || source.name.length > 256 ||
        !integerIn(source.size, 0, limit) || typeof source.read !== 'function') {
        throw new NetworkError('invalid', 'Expected a file name, size in bytes and range reader');
    }
}
