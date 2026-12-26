# Peer Network

[![CI](https://github.com/hydra-mesh/peer-network/actions/workflows/ci.yml/badge.svg)](https://github.com/hydra-mesh/peer-network/actions/workflows/ci.yml) · [MIT](LICENSE) · [API](dist/index.d.ts) · [Types](dist/types.d.ts) · [Testing](docs/testing.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Releases](docs/releases.md) · [Changelog](CHANGELOG.md)

Peer Network is a browser-first TypeScript library for direct WebRTC rooms. Independent browsers discover each other through signalling, then exchange messages, RPC, binary data and audio over an encrypted peer mesh. You can also join the same rooms from Node.js with an optional WebRTC implementation.

[Open the GitHub Pages demo](https://hydra-mesh.github.io/peer-network/). The demo uses public Trystero Nostr signalling by default and accepts a custom WebSocket relay. Use synthetic data when testing with public relays.

## Install from GitHub

Use Node.js 22 or newer and Git to install the package. Generated files are included so consumers can disable lifecycle scripts. The package exports ES modules and TypeScript declarations.

```sh
npm install --ignore-scripts github:hydra-mesh/peer-network
```

This is a pre-1.0 library. For reproducible installs, append `#<full-commit-SHA>` to the Git dependency and commit your lockfile. Distribution is through GitHub. There is no npm registry release. See the [MIT license](LICENSE) and [third-party notices](THIRD-PARTY-NOTICES.md).

## Join a room

Generate a high-entropy secret once when creating an invitation and share the room ID and secret with participants through a trusted channel. An invitation shared as a URL can put its secret in the fragment.

In two browser pages served over HTTPS or localhost, call `connect` with the same invitation (`roomId` and `secret`). Keep the returned room open while using it.

```js
import {joinRoom} from '@hydra-mesh/peer-network'

export async function connect(options) {
  const room = await joinRoom(options)
  room.handleRequest('echo', ({data}) => data)
  return room
}
```

Use the connected peer's current ID. For example, run this from a button after discovery on one page. You can update the button from `room.onPeer` and read `room.peers` for the initial state.

```js
const peer = room.peers.find(peer => peer.state === 'connected')
if (peer) {
  const reply = await room.request('echo', 'hello', {target: peer.peerId, timeoutMs: 2000})
  console.log(reply) // hello
}
```

Call `await room.leave()` when done. To return, call `connect` again and reinstall application listeners.

One way to generate an invitation is to hex-encode 24 cryptographically random bytes. Hex is accepted by the secret format.

```ts
const secret = Array.from(crypto.getRandomValues(new Uint8Array(24)),
  byte => byte.toString(16).padStart(2, '0')).join('');
```

- **Room and peers.** A successful join initializes the local endpoint. Read `peers` for current presence and use `onPeer` for updates. Set `waitForPeerMs` when you need an authenticated remote peer before continuing. A mismatched invitation can surface as an authentication error or a deadline if the relay offers no usable evidence. A creator can join an empty room with the default settings.
- **Messages and RPC.** JSON, `ArrayBuffer` and `Uint8Array` payloads are capped at 128 KiB. Receivers see binary as `Uint8Array`. Omit `target` to broadcast to connected peers. `send` completes after local submission. Requests return one response and accept a deadline and an `AbortSignal`. Disruption after submission gives `NetworkError.code === 'indeterminate'` when execution may have occurred. Application handlers should validate their own schemas and implement idempotency where needed.
- **Files.** Pass `sendFile({name, size, read}, {target, signal, onProgress})` a range reader such as `File.slice(offset, offset + length).arrayBuffer()` wrapped in a `Uint8Array`. Register `onTransfer(offer => sink)` on the receiver. Peers can switch between serial and pipelined transfers as the link changes. The sink writes a chunk at a time and receives `close()` on verified completion or `abort(error)` after interruption. Progress reports acknowledged bytes. Retry explicitly after interruption. Transfers start at zero unless both sides opt into the staged prefix described below. Use a staged sink and publish the file only from `close()`.
- **Audio.** `addAudioTrack` accepts a caller-owned live track. It publishes to current connections. Sharing the same track twice with a recipient fails with `busy`. After a confirmed departure, publish again to the returning peer. The returned function removes only that publication. Stop the track yourself when finished. `onAudioStream` delivers remote streams. `sendAudioFrame` and `onAudioFrame` exchange bounded, timestamped PCM16 little-endian bytes on the reliable data channel. Capture, clock alignment and playback buffering belong to the caller.
- **Measurements.** `ping` returns application RTT in milliseconds. `stats` exposes the selected route and ICE RTT where the runtime reports them. `probe` is an explicit, cancellable goodput test capped at 16 MiB. Queued bytes are the application's local reservations.
- **Recovery.** Trystero attempts to rediscover peers after a dropped connection. Watch for `left` and then `reconnected` or `joined`. A surviving endpoint may reconnect with the same peer ID. A reload or runtime restart may change identity. Application state, file offsets and pending RPC execution require caller handling. `leave()` releases the room and its subscriptions.

## Failure handling

Catch `NetworkError` and branch on `code`. Invalid arguments such as `target: null`, detached buffers and non-function handlers fail with `invalid`. To broadcast, omit the target. Use binary payloads at the top level and plain JSON inside objects. A listener that throws or rejects reports `rejected` through `onError`. A subscription added inside a callback starts with the next event.

When the outgoing queue is full, `busy` means the operation was refused locally. Wait for in-flight work to finish before retrying. A remote handler failure can return `rejected`. A caller deadline limits waiting and leaves execution uncertain. The receiver starts its own timer when the handler begins, using the requested duration (default 10 seconds, maximum 60 seconds). Older peers may use 60 seconds. Explicit cancellation after submission sends a best-effort notice. Handlers should observe their `signal` and use bounded I/O. Releasing a handler slot cannot undo side effects.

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


## Signalling and Node.js

See [signalling, STUN, TURN and Cloudflare](docs/connectivity.md) for deployment choices and credential handling.

For a relay you control, use Trystero's WebSocket relay server. In a checkout, run `npm ci` and `npm run relay` to start it on `127.0.0.1:3002`. Set `RELAY_HOST` and `RELAY_PORT` when deploying behind your HTTPS WebSocket reverse proxy. Pass the same `signallingUrls: ['wss://relay.example.com/']` on all peers. For local tests on localhost, use `ws://127.0.0.1:3002`. Trystero defaults to Google's public STUN endpoints and Cloudflare STUN unless you supply `iceServers`. Set `iceServers: []` for host candidates only. In this mode the room waits for local candidates to include in its initial offer and answer. This can add setup time. With default or nonempty ICE servers, candidates can still arrive separately. TURN is opt-in via `iceServers`. For example, with the local relay running on port 3002 and your domain pointing at the server, Caddy can terminate TLS and forward the WebSocket upgrade:

```caddyfile
relay.example.com {
  reverse_proxy 127.0.0.1:3002
}
```

Node.js peers can install `werift@0.29.4` separately and pass its `RTCPeerConnection` constructor as `rtcPolyfill`. In TypeScript, werift's DOM compatibility type may require an explicit `as unknown as typeof globalThis.RTCPeerConnection` cast. The same room ID, secret and relay settings work for browser and CLI participants. Linux and Windows Node.js runners have verified CLI-only and browser/CLI data interoperability. Native audio tracks and physical cross-OS/mobile combinations still need verification.

Signalling relays can observe signalling traffic, timing and connection metadata. The shared invitation grants room admission. Keep it private and use separate application-level identity when participants require individually verifiable authorization. The app transmits message, file and audio content on WebRTC. Peers might stay connected when signalling goes down. New connections and some recoveries need reachable signalling, and restrictive NAT or firewalls can prevent a direct connection without TURN.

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

See [changing network conditions](tests/VARIABLE.md), the [poor-network benchmarks](tests/NETWORK.md), [stress tests and measurements](tests/STRESS.md) and [recovery tests and two-device checklist](tests/README.md) for reproduction commands and outcomes. The [implementation notes](docs/IMPLEMENTATION-NOTES.md) describe protocol behaviour and the verification matrix. The [benchmark report](docs/BENCHMARK-REPORT.md) contains comparative results and reproduction commands. To test on physical devices, open the Pages demo, follow its multi-device checklist and export the redacted results.
