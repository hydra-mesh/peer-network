import { assertActive, bounded, integerIn } from './protocol.js';
import { NetworkError } from './types.js';
import { acquire, deadline, fragment, mediaError, payload, stop } from './modem-common.js';
import { encode, decode, sampleRate } from './modem.js';
/** Encode either handshake direction as mono 48 kHz samples. */
export function encodeAudio(invitation) {
    return encode(payload(invitation));
}
/** Synchronous decoder for offline analysis. Use listenAudio for live capture with worker decoding. */
export function decodeAudio(samples) {
    return fragment(decode(samples));
}
/** Play from a user gesture. Closes the owned audio context after playback or cancellation. */
export async function playAudio(invitation, options = {}) {
    const signal = deadline(options);
    const samples = encodeAudio(invitation);
    if (typeof AudioContext === 'undefined')
        throw new NetworkError('unsupported', 'Web Audio unavailable');
    let context;
    try {
        context = new AudioContext();
        const player = context.createBufferSource();
        player.buffer = context.createBuffer(1, samples.length, sampleRate);
        player.buffer.getChannelData(0).set(samples);
        player.connect(context.destination);
        await bounded(context.resume(), signal);
        assertActive(signal);
        const done = new Promise(resolve => { player.onended = () => resolve(); });
        player.start();
        await bounded(done, signal);
    }
    catch (cause) {
        throw mediaError(cause);
    }
    finally {
        if (context)
            void context.close().catch(() => { });
    }
}
async function record(ms, signal) {
    const stream = await acquire({
        audio: { autoGainControl: false, echoCancellation: false, noiseSuppression: false, channelCount: 1 }, video: false
    }, signal);
    let recorder, timer;
    try {
        assertActive(signal);
        const mic = recorder = new MediaRecorder(stream);
        const blob = new Promise((resolve, reject) => {
            const chunks = [];
            mic.ondataavailable = event => chunks.push(event.data);
            mic.onstop = () => resolve(new Blob(chunks, { type: mic.mimeType }));
            mic.onerror = () => reject(new NetworkError('rejected', 'Recording failed'));
            mic.start();
            timer = setTimeout(() => { if (mic.state !== 'inactive')
                mic.stop(); }, ms);
        });
        return await bounded(blob, signal);
    }
    finally {
        clearTimeout(timer);
        stop(stream);
        if (recorder && recorder.state !== 'inactive')
            recorder.stop();
    }
}
/** Capture one invitation. Release the microphone before starting the decoder. */
export async function listenAudio(options = {}) {
    const signal = deadline(options);
    const { recordMs = 4000 } = options;
    if (!integerIn(recordMs, 500, 15000))
        throw new NetworkError('invalid', 'Record for 500–15000 ms');
    if (typeof MediaRecorder === 'undefined' || typeof OfflineAudioContext === 'undefined' || typeof Worker === 'undefined') {
        throw new NetworkError('unsupported', 'Audio capture requires MediaRecorder, Web Audio and Web Workers');
    }
    let worker;
    try {
        const blob = await record(recordMs, signal);
        if (!blob.size || blob.size > 8 * 1024 * 1024)
            throw new NetworkError('invalid', 'Invalid recording size');
        const offline = new OfflineAudioContext(1, sampleRate, sampleRate);
        const bytes = await bounded(blob.arrayBuffer(), signal);
        const audio = await bounded(offline.decodeAudioData(bytes), signal);
        assertActive(signal);
        const samples = audio.getChannelData(0).slice();
        const unavailable = (cause) => new NetworkError('unsupported', 'Audio worker unavailable. Use the pairing URL.', { cause });
        try {
            worker = new Worker(new URL('./modem-worker.js', import.meta.url), { type: 'module' });
        }
        catch (cause) {
            throw unavailable(cause);
        }
        const decoder = worker;
        return await bounded(new Promise((resolve, reject) => {
            decoder.onmessage = ({ data }) => {
                if (typeof data?.error === 'string')
                    reject(new NetworkError('invalid', data.error));
                else if (typeof data?.invitation === 'string')
                    resolve(data.invitation);
                else
                    reject(unavailable());
            };
            decoder.onerror = event => {
                event.preventDefault();
                reject(unavailable());
            };
            decoder.addEventListener('messageerror', () => reject(unavailable()), { once: true });
            try {
                decoder.postMessage(samples, [samples.buffer]);
            }
            catch (cause) {
                reject(unavailable(cause));
            }
        }), signal);
    }
    catch (cause) {
        throw mediaError(cause);
    }
    finally {
        worker?.terminate();
    }
}
