import { type DeviceOptions } from './modem-common.js';
export type { DeviceOptions } from './modem-common.js';
export interface ListenOptions extends DeviceOptions {
    /** Length of a single capture after permission is granted. Default 4000 ms. */
    recordMs?: number;
}
/** Encode either handshake direction as mono 48 kHz samples. */
export declare function encodeAudio(invitation: string): Float32Array;
/** Synchronous decoder for offline analysis. Use listenAudio for live capture with worker decoding. */
export declare function decodeAudio(samples: Float32Array): string;
/** Play from a user gesture. Closes the owned audio context after playback or cancellation. */
export declare function playAudio(invitation: string, options?: DeviceOptions): Promise<void>;
/** Capture one invitation. Release the microphone before starting the decoder. */
export declare function listenAudio(options?: ListenOptions): Promise<string>;
