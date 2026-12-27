# Pairing by QR and sound

The QR and acoustic helpers are optional subpath imports of the same package. A messaging-only app can omit both. The same offer and answer work over either medium, or as a URL fragment. Pairing audio carries connection data. Use the room's track or PCM methods for a conversation.

```ts
import {connect} from '@hydra-mesh/peer-network'
import {encodeQR, scanQR} from '@hydra-mesh/peer-network/qr'
import {playAudio, listenAudio} from '@hydra-mesh/peer-network/acoustic'

// Device A. Keep this room and offer alive while the other person scans.
const a = connect()
const offer = await a.createInvitation()
const image = document.querySelector<HTMLImageElement>('#offer')!
image.src = await encodeQR(offer)
```

On device B, use an unused `<video muted playsinline>` preview and start scanning from a button.

```ts
const b = connect()
const preview = document.querySelector<HTMLVideoElement>('#preview')!
const received = await scanQR(preview, {timeoutMs: 20000})
const answer = await b.acceptInvitation(received)
```

For a return trip by sound, start listening on A, grant microphone access, then use a button on B to play the answer at a comfortable volume. Both browsers need a secure context for device capture. Keep them in the foreground.

```ts
// A, from the Listen button
const cancel = new AbortController()
const listening = listenAudio({recordMs: 6000, signal: cancel.signal})

// B, from the Play button
await playAudio(answer)

// A, when recording finishes
await a.acceptAnswer(await listening)
```

A QR answer can instead be rendered with `encodeQR(answer)` and received with `scanQR`. Likewise the first offer can be played with `playAudio(offer)`. Wait for peer presence before sending. Call `leave()` on each room when done.

## Ownership and errors

- An encoder accepts a canonical pairing fragment or a URL containing one. Only the fragment is transmitted. A decoded fragment still needs validation by `acceptInvitation` or `acceptAnswer`. Never navigate automatically to a scanned URL.
- The device methods take `signal` and `timeoutMs`. The deadline includes permission prompts and defaults to 30 seconds. Call `cancel.abort()` to stop an operation that uses that signal. A browser prompt may remain visible after cancellation. A late capture stream is stopped immediately.
- `scanQR` owns the camera stream, releases it on exit and clears its preview. Reusing an active preview raises `busy`. Unreadable frames are retried until the deadline. Show just one code at a time. Detection of a second visible code is best effort.
- `listenAudio` records once for 4 seconds by default, configurable from 500 to 15000 ms. It releases the microphone before decoding in a dedicated worker. Include the worker asset in the app build and offline cache. Serve it from the same origin and allow workers in the app's Content Security Policy.
- `playAudio` owns and closes its Web Audio context. Cancel an active device operation separately when leaving or unmounting a view. The optional helper functions are independent of room lifetime.
- Expect `invalid` for malformed inputs or ambiguous audio, `unsupported` for unavailable APIs or oversized media payloads, `rejected` for denied capture, and `aborted` or `timeout` on interruption. When playback fails, offer a QR code or copy the original URL. Avoid logging invitations.
- For app-owned processing, `encodeQR` returns a PNG data URL and `decodeQR` accepts RGBA `ImageData` up to 4,194,304 pixels and 4096 pixels per side. `encodeAudio` produces mono 48 kHz `Float32Array` samples. `decodeAudio` runs synchronously on up to 16 seconds of these samples. Run it in a worker for interactive applications.

## Reproducing automated checks

After installing dependencies, run the following from the repository root. The final simulation requires FFmpeg with the flite speech source. All the captures below are synthetic.

```sh
npm run build
node --test tests/unit/media.test.mjs
npx playwright install chromium
node tests/media-browser.mjs
node tests/media-qr.mjs
node tests/media-simulation.mjs
```

The Vite production fixture uses public package imports and separate Chromium processes. It transfers actual WebRTC offers and answers through a virtual camera and a Web Audio stream fed to MediaRecorder, then exchanges messages both ways. It also checks repeated scans, concurrent preview ownership, aborted requests, late permissions, timeouts and device release. Both directions passed for both media on Linux. No physical camera, speaker or microphone was involved.

### QR simulation

Seed 9246 generates 12 different 102-byte fragments per condition. A module is one black or white square. Results are counts of exact fragment recoveries. These small samples are regression checks.

| Synthetic image | Correct | Rejected | Wrong |
|---|---:|---:|---:|
| Clean, 4 pixels per module | 12 | 0 | 0 |
| 2 pixels per module | 12 | 0 | 0 |
| Horizontal blur across 5 pixels | 12 | 0 | 0 |
| Projective tilt | 12 | 0 | 0 |
| Non-projective horizontal warp | 0 | 12 | 0 |
| Local glare | 12 | 0 | 0 |
| Central occlusion, 9% of side length | 12 | 0 | 0 |
| Two separate codes, rejection expected | 0 | 12 | 0 |

Strong nonlinear distortion remains a limitation. Face the screen directly or copy the URL. The two-code test covers distinct, non-overlapping images only.

### Acoustic simulation

The modem sends three start tones followed by 12 simultaneous four-frequency carriers at 20 ms per symbol. Each symbol carries three bytes. Up to 199 payload bytes use 54 Reed–Solomon parity bytes. Payloads of 200–230 bytes use 22 parity bytes. A 102-byte packet lasts 1.54 seconds. Longer descriptions above 230 bytes require another medium.

Seed 321 produces 24 independent 102-byte fragments per condition. Linux, Node 24 and FFmpeg 7.1.5 with two synthetic speech tracks were used for this run. Echo uses six delayed copies with changing attenuation. Clock drift alternates positive and negative resampling offsets. Loss here is a silent section of a PCM recording. The runner reports per-condition decoder p95 times for local comparisons only.
| Condition | Exact recoveries |
|---|---:|
| Clean | 24/24 |
| Speech 10 dB weaker, same level, 6 dB louder | 24/24, 21/24, 8/24 |
| Moderate echo, same echo plus speech 6 dB weaker | 22/24, 23/24 |
| Strong echo and equal-level speech | 0/24 |
| Clock offsets ±0.5%, ±1%, ±1.5% | 24/24 each |
| Clock offsets ±1% and speech 6 dB weaker | 24/24 |
| 1% level, hard clipping after 12× gain, varying gain, white noise | 24/24 each |
| 70 ms dropout, 200 ms dropout | 24/24, 0/24 |
| Multiple senders or consecutive packets in one recording | All 168 rejected |

No wrong fragment was returned in 576 cases. This does not guarantee identification when a second source is masked. Speech louder than the signal, strong room reflections and long interruptions are the clearest weaknesses in this corpus. Samples vary across rows, so the single extra success for echo plus speech does not establish a benefit from adding speech. Retain the URL fallback. For physical qualification, repeat with real speakers and microphones in quiet and reverberant rooms and report attempts separately.

### Build footprint

With Vite 8.4.6 the initial ZXing root import produced a 454.55 kB minified decoder worker and a 676.73 kB demo script. Importing only the three required Reed–Solomon modules from the pinned package reduced the worker to 19.80 kB and the demo script to approximately 242 kB. Use `npm run demo:build` and check both output sizes when updating the dependency. The paths are specific to the pinned release.
