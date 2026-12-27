import QR from 'qrcode';
import jsQRModule from 'jsqr';
import { assertActive, bounded, integerIn } from './protocol.js';
import { acquire, deadline, fragment, mediaError, payload, stop } from './modem-common.js';
import { NetworkError } from './types.js';
// jsQR exposes a callable CommonJS export with an ESM default declaration.
const jsQR = jsQRModule;
/** PNG data URL of a pairing fragment. Works with offers and answers. */
export async function encodeQR(invitation) {
    const value = fragment(payload(invitation));
    // Version 40, level M, byte mode. Avoid expensive attempts above maximum capacity.
    if (value.length > 2331)
        throw new NetworkError('unsupported', 'Too large for QR. Use the pairing URL.');
    try {
        return await QR.toDataURL(value, { errorCorrectionLevel: 'M', margin: 4, scale: 5 });
    }
    catch (cause) {
        throw new NetworkError('unsupported', 'Unable to render QR. Use the pairing URL.', { cause });
    }
}
/** Decode an RGBA image with a single pairing QR. The handshake checks the fragment contents. */
export function decodeQR(image) {
    if (!image || !integerIn(image.width, 16, 4096) || !integerIn(image.height, 16, 4096) ||
        image.width * image.height > 4_194_304 || !(image.data instanceof Uint8ClampedArray) ||
        image.data.length !== image.width * image.height * 4) {
        throw new NetworkError('invalid', 'Expected a bounded RGBA image');
    }
    try {
        const { data, width, height } = image;
        const code = jsQR(data, width, height);
        if (!code)
            throw new NetworkError('invalid', 'No readable QR code');
        const { topLeftCorner, topRightCorner, bottomLeftCorner, bottomRightCorner } = code.location;
        const corners = [topLeftCorner, topRightCorner, bottomLeftCorner, bottomRightCorner];
        // Mask the detected code and check for a second distinct code without mutating caller data.
        const copy = data.slice();
        const x0 = Math.max(0, Math.floor(Math.min(...corners.map(p => p.x))));
        const x1 = Math.min(width, Math.ceil(Math.max(...corners.map(p => p.x))));
        const y0 = Math.max(0, Math.floor(Math.min(...corners.map(p => p.y))));
        const y1 = Math.min(height, Math.ceil(Math.max(...corners.map(p => p.y))));
        for (let y = y0; y < y1; y++)
            copy.fill(255, 4 * (y * width + x0), 4 * (y * width + x1));
        if (jsQR(copy, width, height))
            throw new NetworkError('invalid', 'Show only one QR code at a time');
        return fragment(payload(code.data));
    }
    catch (cause) {
        if (cause instanceof NetworkError)
            throw cause;
        throw new NetworkError('invalid', 'Unable to decode QR', { cause });
    }
}
const busy = new WeakSet();
/** Temporarily attach the camera to an unused preview. Stops tracks on every exit path. */
export async function scanQR(video, options = {}) {
    const signal = deadline(options);
    if (typeof HTMLVideoElement === 'undefined')
        throw new NetworkError('unsupported', 'Camera requires a browser');
    if (!(video instanceof HTMLVideoElement))
        throw new NetworkError('invalid', 'Expected a video preview');
    if (busy.has(video) || video.srcObject || video.currentSrc)
        throw new NetworkError('busy', 'Preview is in use');
    busy.add(video);
    let stream;
    try {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context)
            throw new NetworkError('unsupported', 'Canvas unavailable');
        stream = await acquire({ video: { facingMode: { ideal: 'environment' } }, audio: false }, signal);
        assertActive(signal);
        if (video.srcObject || video.currentSrc)
            throw new NetworkError('busy', 'Preview is in use');
        video.srcObject = stream;
        await bounded(video.play(), signal);
        while (video.srcObject === stream && stream.active) {
            assertActive(signal);
            if (video.videoWidth && video.videoHeight && video.readyState >= 2) {
                const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
                canvas.width = Math.round(video.videoWidth * scale);
                canvas.height = Math.round(video.videoHeight * scale);
                context.drawImage(video, 0, 0, canvas.width, canvas.height);
                const image = context.getImageData(0, 0, canvas.width, canvas.height);
                try {
                    return decodeQR(image);
                }
                catch (error) {
                    if (!(error instanceof NetworkError) || error.code !== 'invalid')
                        throw error;
                }
            }
            await bounded(new Promise(resolve => setTimeout(resolve, 150)), signal);
        }
        throw new NetworkError('aborted', 'Camera preview stopped');
    }
    catch (cause) {
        throw mediaError(cause);
    }
    finally {
        busy.delete(video);
        if (stream) {
            stop(stream);
            if (video.srcObject === stream)
                video.srcObject = null;
        }
    }
}
