import { NetworkError } from './types.js';
export interface DeviceOptions {
    /** Deadline for the whole operation, including the permission prompt. Defaults to 30 seconds. */
    timeoutMs?: number;
    signal?: AbortSignal;
}
export declare function deadline(options: DeviceOptions): AbortSignal;
export { fragment, payload } from './codec.js';
export declare function stop(stream: MediaStream): void;
export declare function acquire(constraints: MediaStreamConstraints, signal: AbortSignal): Promise<MediaStream>;
export declare function mediaError(cause: unknown): NetworkError;
