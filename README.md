# Peer Network

A browser-first TypeScript library for direct, encrypted peer-to-peer communication between devices. Built for [Hydra Mesh](https://github.com/hydra-mesh), independent of Hydra, AI models and workload scheduling.

**Status:** implementation brief and proposed interface. The library, benchmarks and public demo are not yet implemented or verified.

## Proposed usage

```ts
import { joinRoom } from '@hydra-mesh/peer-network';

const room = await joinRoom({
  roomId: invitation.roomId,
  secret: invitation.secret,
});

const unsubscribe = room.onMessage(message => {
  console.log(message.peerId, message.topic, message.data);
});

await room.send('device-status', { ready: true });
unsubscribe();
await room.leave();
```

The example is illustrative, not an already working API. The final implementation should keep the interface simple:

| Capability | Expected result |
| --- | --- |
| Join/leave a room | Discover and connect to other devices automatically. |
| Peer presence and health | Observe membership, connection state and reconnects. |
| Messages and RPC | Target peers or broadcast; send typed data and request responses. |
| Binary and streaming transfer | Efficient typed-array traffic and large files, with backpressure, progress and integrity checks. |
| Audio/media | Exchange WebRTC media tracks or timestamped binary audio frames. |
| Network measurements | Measure per-peer latency and throughput on demand; observe available connection health. |

All implementation-specific protocol details stay private. Ordinary consumers should not have to know how signalling, framing, chunking or reconnection works.

## Architecture

Start with [Trystero](https://trystero.dev/) for room discovery, identity, connections, media and messaging. Evaluate [Pooled](https://github.com/Nehanth/pooled)'s specialized WebRTC wire implementation as a reference for faster binary transfer; adopt optimizations only when reproducible benchmarks show a benefit.

Browser-only rooms are mandatory. Optional native/CLI peers must use the same WebRTC protocol, not a second network. A room must survive the departure of its original creator while other peers remain connected. Own signalling infrastructure must be supported. Established direct connections may continue without internet, but new connections and some reconnects still need an available signalling mechanism.

Keep recovery semantics explicit: reliable channels do not guarantee delivery across disconnects, and application state or incomplete inference jobs are not automatically recovered by the network library. The library provides transport and recovery primitives, not AI orchestration or session persistence. No hidden data relay, telemetry, mandatory server-side processing, required native install or WebGPU dependency.

## Installation from GitHub

Once implemented and verified, install the library directly from this public repository:

```sh
npm install github:hydra-mesh/peer-network
```

Pin a published Git tag for reproducible builds. The package must build and import successfully in fresh TypeScript and JavaScript consumer projects. No npm registry publication or npm API key is needed.

## Browser demo

**Required deliverable:** deploy a browser-only test page at the expected GitHub Pages URL https://hydra-mesh.github.io/peer-network/. It must use the same exported library API, allow real multi-device room tests, messaging, file and audio transfers, network benchmarks, and reconnect tests. Deployment is pending implementation; this is not a verified live link.

## Implementation and evaluation

Read [docs/IMPLEMENTATION-NOTES.md](docs/IMPLEMENTATION-NOTES.md) for the actual coding assignment, qualification of upstream libraries, benchmarking methodology, compatibility and fault tests, signalling/privacy requirements, packaging, and demo deployment.

Once implementation and testing are complete, rewrite this README and the implementation notes to document the actual API, dependencies, measured performance and verified platform support. Preserve comparative experiments in a separate historical benchmark report. Do not retain speculative functionality as if it were already implemented.
