# Peer Network

[![CI](https://github.com/hydra-mesh/peer-network/actions/workflows/ci.yml/badge.svg)](https://github.com/hydra-mesh/peer-network/actions/workflows/ci.yml) · [MIT](LICENSE) · [API](dist/index.d.ts) · [Types](dist/types.d.ts) · [Testing](docs/testing.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Releases](docs/releases.md) · [Changelog](CHANGELOG.md)

Connect browsers on a shared LAN with WebRTC. Exchange an invitation and answer by URL, QR or sound, then let connected participants introduce new peers. Application traffic flows directly between peers. No room registry, hosted signalling, WebSocket, STUN or TURN service is required.

[Try the demo](https://hydra-mesh.github.io/peer-network/) · [Recovery contract](docs/mesh.md) · [Connectivity limits](docs/connectivity.md) · [Production checklist](https://github.com/hydra-mesh/peer-network/issues/5)

## Install from GitHub

Use Node.js 22 or newer and Git to install the package. Generated files are included so consumers can disable lifecycle scripts. The package exports ES modules and TypeScript declarations.

```sh
npm install --ignore-scripts github:hydra-mesh/peer-network
```

This is a pre-1.0 library. For reproducible installs, append `#<full-commit-SHA>` to the Git dependency and commit your lockfile. Distribution is through GitHub. There is no npm registry release. See the [MIT license](LICENSE) and [third-party notices](THIRD-PARTY-NOTICES.md).

## Pair two browsers

Use HTTPS or localhost. In each browser, call `start()` once. The endpoint remains empty until you pair. It has a new identity on each call.

```js
import {connect} from '@hydra-mesh/peer-network'

export function start() {
  const room = connect()
  room.onPeer(({type, peer}) => console.log(type, peer.peerId))
  room.onError(error => console.warn(error.code))
  room.onMessage(({topic, data}) => console.log(topic, data))
  room.handleRequest('echo', ({data}) => data)
  return room
}
```

1. On A, run `const invitation = await room.createInvitation()`. Share the fragment or append it to the application URL without an existing fragment.
2. On B, run `const answer = await room.acceptInvitation(invitation)`. Return the answer fragment to A.
3. In **the original A tab**, run `await room.acceptAnswer(answer)`. Wait for a connected peer on each side before sending.
4. Send with `await room.send('chat', 'Hello')`. Add another person through any connected peer using a fresh invitation. The remaining links negotiate in-band.
5. Use `room.cancelPairing()` to cancel unfinished manual attempts. Use `await room.leave()` to close the endpoint.

Both directions accept a full URL or a fragment. Invitations expire after 90 seconds. Share only with trusted participants. A host candidate can expose your local address. The application controls identity and group admission. See [security](SECURITY.md).

### QR and sound

See the [typed participant example](examples/participant.ts) and [device lifecycle and simulations](docs/media.md).

Use these optional subpaths in a browser bundler that supports module workers. The same functions apply to an invitation or an answer. Keep the original fragment available for fallback. Request devices only after a user action.

```js
import {encodeQR, scanQR} from '@hydra-mesh/peer-network/qr'
import {playAudio, listenAudio} from '@hydra-mesh/peer-network/acoustic'

// Choose one path. Run matching operations on opposite devices.
image.src = await encodeQR(invitation)
const scanned = await scanQR(video, {signal})

// Start listening before the other participant plays the sound.
const recording = listenAudio({recordMs: 5000, signal})
await playAudio(invitation, {signal}) // on sender
const heard = await recording          // on receiver
```

For custom capture, use `decodeQR(imageData)` and `encodeAudio(fragment)` / `decodeAudio(samples)` with mono 48 kHz Float32 samples. Only one person should play a signal at a time. Use a URL when the description is too large, the room is noisy or capture permission is unavailable.

### Migration from the earlier room API

Replace `await joinRoom({roomId, secret, ...})` with `connect()` and the explicit exchange above. Upgrade all participants together. Earlier invitations and wire formats are incompatible. The old relay and ICE configuration options are removed. A joined endpoint represents one local participant. `userId` is the same ephemeral value as `peerId`. A group is formed by pairing. The exported `Room` object manages that group.

## Application operations

- **Messages and RPC.** JSON, `ArrayBuffer` and `Uint8Array` payloads are capped at 128 KiB. Receivers see binary as `Uint8Array`. Omit `target` to broadcast to connected peers. `send` completes after local submission. Requests return one response and accept a deadline and an `AbortSignal`. Disruption after submission gives `NetworkError.code === 'indeterminate'` when execution may have occurred. Application handlers should validate their own schemas and implement idempotency where needed.
- **Files.** Pass `sendFile({name, size, read}, {target, signal, onProgress})` a range reader such as `File.slice(offset, offset + length).arrayBuffer()` wrapped in a `Uint8Array`. Register `onTransfer(offer => sink)` on the receiver. Peers can switch between serial and pipelined transfers as the link changes. The sink writes a chunk at a time and receives `close()` on verified completion or `abort(error)` after interruption. Progress reports acknowledged bytes. Retry explicitly after interruption. Transfers start at zero unless both sides opt into the staged prefix described below. Use a staged sink and publish the file only from `close()`.
- **Audio.** `addAudioTrack` accepts a caller-owned live track. It publishes to current connections. Sharing the same track twice with a recipient fails with `busy`. After a confirmed departure, publish again to the returning peer. The returned function removes only that publication. Stop the track yourself when finished. `onAudioStream` delivers remote streams. `sendAudioFrame` and `onAudioFrame` exchange bounded, timestamped PCM16 little-endian bytes on the reliable data channel. Capture, clock alignment and playback buffering belong to the caller.
- **Measurements.** `ping` returns application RTT in milliseconds. `stats` exposes the selected route and ICE RTT where the runtime reports them. `probe` is an explicit, cancellable goodput test capped at 16 MiB. Queued bytes are the application's local reservations.
- **Recovery.** With a surviving introduction path the mesh attempts to rebuild a lost edge. When all paths disappear, exchange a fresh pair of fragments. A new endpoint has a new identity. No automatic replay. Observe `onPeer` and explicitly retry or resume work as appropriate.

## Failure handling

Catch `NetworkError` and branch on `code`. Invalid arguments such as `target: null`, detached buffers and non-function handlers fail with `invalid`. To broadcast, omit the target. Use binary payloads at the top level and plain JSON inside objects. A listener that throws or rejects reports `rejected` through `onError`. A subscription added inside a callback starts with the next event.

An unsubscribe function belongs to its registration. Calling it after the same function has been registered again leaves the replacement intact. During event dispatch a new registration takes effect on the next event.

Audio negotiation uses a ten-second deadline. If a browser cannot complete an offer or answer, the error listener receives a failure and the affected link closes to avoid applying delayed audio changes. Reconnect and publish the live track again. The caller still owns it.

When the outgoing queue is full, `busy` means the operation was refused locally. Wait for in-flight work to finish before retrying. A remote handler failure can return `rejected`. A caller deadline limits waiting and leaves execution uncertain. The receiver starts its own timer when the handler begins, using the requested duration (default 10 seconds, maximum 60 seconds). Explicit cancellation after submission sends a best-effort notice. Handlers should observe their `signal` and use bounded I/O. Releasing a handler slot cannot undo side effects.

A file reader must return exactly the requested number of bytes. Progress callbacks run after acknowledgement. If they return a promise, the sender waits for it within the transfer deadline. A throw or rejection interrupts the transfer with `transfer-interrupted`. Keep callbacks short and release caller-owned resources on failure. A cancelled write can still finish after a retry begins. Use separate staging per transfer ID and cancel pending storage operations in `abort`.

### Retrying a partially staged file

After reconnecting, confirm the peer and the file version in your application. Call `room.sendFile(source, {target, resume: true})` with the **entire** original source. On the receiver, supply a prefix only for a matching, immutable staging snapshot. For example, given a Blob named `saved` and an application function `openStage` that creates a fresh sink initialized with that Blob:

```js
room.onTransfer(async offer => {
  const saved = offer.canResume ? await findMatchingSnapshot(offer) : undefined
  if (!saved || saved.size >= offer.size || !saved.size) return openStage(offer)
  const sink = await openStage(offer, saved)
  sink.prefix = {
    size: saved.size,
    read: async (offset, length) =>
      new Uint8Array(await saved.slice(offset, offset + length).arrayBuffer())
  }
  return sink
})
```

The application supplies both functions. Match the snapshot to an authorized transfer using application identity and version information. File name and length alone are insufficient. Keep the staged prefix unchanged and write the suffix at the supplied offsets. Both endpoints re-read the prefix locally. Only the remainder crosses the connection, and the final integrity check covers the entire file. Progress starts at the accepted prefix size. A mismatched prefix fails with `transfer-interrupted` before publication. Discard the stale snapshot and retry without resume. A missing prefix or older peer uses offset zero.

The library keeps no partial files. To support retries, snapshot only complete writes before discarding a failed stage. Prefix preparation has a 30-second budget on each end. Use a smaller snapshot if local storage is slow. The demo retains its restart-from-zero behaviour.


## Node.js

Install `werift@0.29.4` separately. Use `connect({rtc: RTCPeerConnection})` with its constructor and the same two-way fragment exchange. TypeScript users may need `as unknown as typeof globalThis.RTCPeerConnection`. Node interoperability tests cover data operations. Camera, speaker, microphone and browser MediaStream helpers require suitable browser APIs.

## Develop and verify

```sh
npm ci
npm run typecheck
npm test
npm run lint
npx playwright install --with-deps chromium firefox webkit
npm run demo:build
npm run test:browser
npm run test:native
npm run test:consumer
npm run demo:dev
```

See [stress qualification](docs/qualification.md), [changing network conditions](tests/VARIABLE.md), the [poor-network benchmarks](tests/NETWORK.md), [stress tests and measurements](tests/STRESS.md) and [recovery tests and two-device checklist](tests/README.md) for reproduction commands and outcomes. The [implementation notes](docs/IMPLEMENTATION-NOTES.md) describe protocol behaviour and the verification matrix. The [benchmark report](docs/BENCHMARK-REPORT.md) contains comparative results and reproduction commands. To test on physical devices, open the Pages demo, follow its multi-device checklist and export the redacted results.
