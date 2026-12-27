import { type DeviceOptions } from './modem-common.js';
export type { DeviceOptions } from './modem-common.js';
/** PNG data URL of a pairing fragment. Works with offers and answers. */
export declare function encodeQR(invitation: string): Promise<string>;
/** Decode an RGBA image with a single pairing QR. The handshake checks the fragment contents. */
export declare function decodeQR(image: ImageData): string;
/** Temporarily attach the camera to an unused preview. Stops tracks on every exit path. */
export declare function scanQR(video: HTMLVideoElement, options?: DeviceOptions): Promise<string>;
