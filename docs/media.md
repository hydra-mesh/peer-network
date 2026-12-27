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
- Expect `invalid` for malformed inputs or ambiguous audio, `unsupported` for unavailable APIs, oversized media payloads or worker failures, `rejected` for denied capture, and `aborted` or `timeout` on interruption. When playback fails, offer a QR code or copy the original URL. Avoid logging invitations.
- For app-owned processing, `encodeQR` returns a PNG data URL and `decodeQR` accepts RGBA `ImageData` up to 4,194,304 pixels and 4096 pixels per side. `encodeAudio` produces mono 48 kHz `Float32Array` samples. `decodeAudio` runs synchronously on up to 16 seconds of these samples. Run it in a worker for interactive applications.

## Reproducing automated checks

After installing dependencies, run the following from the repository root. The final simulation requires FFmpeg with the flite speech source. All the captures below are synthetic.

```sh
npm run build
node --test tests/unit/media.test.mjs tests/media-timing.mjs
npx playwright install chromium
node tests/media-browser.mjs
node tests/media-faults.mjs
node tests/media-qr.mjs
node tests/media-simulation.mjs
node tests/media-simulation.mjs --holdout
```

The Vite production fixture uses public package imports and separate Chromium processes. It transfers actual WebRTC offers and answers through a virtual camera and a Web Audio stream fed to MediaRecorder, then exchanges messages both ways. It also checks repeated scans, concurrent preview ownership, aborted requests, late permissions, timeouts and device release. Both directions passed for both media on Linux. No physical camera, speaker or microphone was involved.

### Opt-in fault injection

`node tests/media-faults.mjs` runs a separate production build and two local Chromium processes. It interrupts an active MediaRecorder session and cancels a decode after PCM transfer to the worker. It also exercises a constructor blocked by policy, an asynchronous decoder exception, a message deserialization failure, a failed post and a malformed reply. The test checks that each created worker terminates, the recorder becomes inactive, and every microphone track ends before decoding. A capture or decode cancellation returns `aborted`. Worker failures return `unsupported` so the application can offer the URL.

After the injected failures, the same pending invitation is exchanged by URL. Two additional connections use a QR offer with an acoustic answer and the reverse. These mixed paths use PNG pixels and PCM buffers directly. All three connections must exchange messages in both directions. The script also checks for unexpected page errors, WebSockets and external requests. All seven fault cases and all three exchanges passed in headless Chromium on Linux. An earlier run exposed a timeout when a Worker lacked the `onmessageerror` property. Using an explicit event listener fixed the failure.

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
The baseline uses the middle 10 ms of each 20 ms symbol. If that fails and a preamble was detected, the revised decoder retries the full 20 ms window within 150 ms of the estimated header location. Speech often masks the lowest four frequency bands. The retry checks the second magic byte, version and reserved upper-band byte, then requires successful Reed–Solomon correction and a matching packet checksum. It uses the same transmitted waveform and leaves the multiple-start guard in place. The fallback can add work on a failed recording. The experiment measures exact recovery, with no speed claim.

| Condition | Baseline [b8305e3](https://github.com/hydra-mesh/peer-network/commit/b8305e3) | With timing retry |
|---|---:|---:|
| Clean | 24/24 | 24/24 |
| Speech 10 dB weaker | 24/24 | 24/24 |
| Speech at the same level | 21/24 | 24/24 |
| Speech 6 dB louder | 8/24 | 18/24 |
| Moderate echo | 22/24 | 24/24 |
| Moderate echo and speech 6 dB weaker | 23/24 | 24/24 |
| Strong echo and equal-level speech | 0/24 | 0/24 |
| Clock offsets ±0.5%, ±1%, ±1.5% | 24/24 each | 24/24 each |
| Clock offsets ±1% and speech 6 dB weaker | 24/24 | 24/24 |
| 1% level, hard clipping after 12× gain, varying gain, white noise | 24/24 each | 24/24 each |
| 70 ms dropout | 24/24 | 24/24 |
| 200 ms dropout | 0/24 | 8/24 |
| Single sender, all conditions | 338/408 | 362/408 |
| Multiple senders or consecutive packets in one recording | 168/168 rejected | 168/168 rejected |

Run `node tests/media-simulation.mjs` in both revisions after `npm ci` and `npm run build` with the same FFmpeg version. For a second comparison copy the current simulation script to the baseline checkout and add `--holdout` in both revisions. This uses a different seed (912) and shifts the start within each recording. In that run 38/60 single-source packets were recovered before the change and 47/60 afterwards. Both rejected all 24 two-source cases. Strong echo remained unreadable in all 12 holdout trials. The separate timing regression masks both header copies with a 900 Hz interferer under five capture offsets. All five failed before the change and passed afterwards. The regression also checks truncation, absent start tones and multiple starts.

No wrong fragment was returned in either set of 576 cases. This does not guarantee identification when a second source is masked. Speech louder than the signal, strong room reflections and long interruptions are the clearest weaknesses in this corpus. Samples vary across rows. The regression suite does not establish general success rates. A separate experimental delayed-copy subtraction filter based on autocorrelation failed to recover any of 12 strong-echo trials and was discarded. Retain the URL fallback. For physical qualification, repeat with real speakers and microphones in quiet and reverberant rooms and report attempts separately.

### Build footprint

With Vite 8.4.6 the initial ZXing root import produced a 454.55 kB minified decoder worker and a 676.73 kB demo script. Importing only the three required Reed–Solomon modules from the pinned package reduced the worker to 19.80 kB and the demo script to approximately 242 kB. Use `npm run demo:build` and check both output sizes when updating the dependency. The paths are specific to the pinned release.
