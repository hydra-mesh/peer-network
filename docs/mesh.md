# Local pairing and recovery contract

One call to `connect()` creates one participant identity. Keep this instance alive while pairing. Load application assets locally before taking the internet uplink offline. Use a secure browser context with WebRTC and Web Crypto.

## Two-way exchange

```ts
import {connect} from '@hydra-mesh/peer-network'

// These endpoints normally run in separate browser processes.
const alice = connect()
const bob = connect()
alice.onPeer(({type, peer}) => console.log(type, peer.peerId))
bob.onPeer(({type, peer}) => console.log(type, peer.peerId))

const invitation = await alice.createInvitation()
// Transfer the invitation to Bob via a link, QR or acoustic encoding.
const answer = await bob.acceptInvitation(invitation)
// Transfer the answer back to the original Alice instance.
await alice.acceptAnswer(answer)
```

Wait for a connected peer before sending. Applying the answer starts connectivity checks. Each participant sees its own timeline. Use `onError` for asynchronous errors. Call `cancelPairing()` to cancel all unfinished manual negotiations on this instance. Active peers and automatic introductions remain connected. Call `await room.leave()` to release this participant.

The exchange uses a URL fragment such as `#hm3=…`. To produce a clickable link, set the fragment on a trusted URL for the same application. If a link opens a second tab, deliver its answer fragment to the instance holding the original invitation. A page refresh loses that instance. Keep the two fragments private. They contain network details and temporary connection credentials. Avoid recording real fragments in issue reports or analytics.

## Timing, errors and limits

- An invitation is valid for about 90 seconds from creation. The correlation ID carries its creation time in seconds. A receiving clock more than 30 seconds behind the sender may cause a timeout. An ICE failure before a manual pairing completes can also emit `disconnected` through `onError`. Keep device clocks reasonably aligned. Create a fresh invitation after expiry or cancellation.
- A single instance may have several pending invitations. The answer must match one outstanding ID. Duplicate, mismatched and malformed input rejects with `invalid`. Expired invitations reject with `timeout`. Each receiver remembers up to 256 recent accepted IDs during their validity window. The replay check is local to that instance.
- The handshake gathers ICE candidates before emitting a fragment. A missing host candidate raises `unsupported`. Check local connectivity, browser permissions and interface selection. Access point client isolation or multicast filtering can prevent peers from reaching each other. No hosted discovery, external STUN or TURN service is configured. A host candidate alone does not certify physical co-location or subnet membership.
- Compact profiles encode exact SDP fields and can retain an extra section by recording the changed bytes. Unknown descriptions can use compressed full SDP. Packing verifies the restored description byte for byte. The decoder caps input at 4 KiB, decompression at 16 KiB and SDP length at 14,000 characters. CRC-16 detects accidental transmission errors. Share invitations with trusted participants only.
- An endpoint allows up to 16 active and pending connections combined. Further requests reject with `busy`. This is a resource bound. See the [mixed group results](group-load.md) for capacity observations.

## What recovers

Direct peers introduce their neighbors over an existing control channel. The lower peer ID initiates each missing connection. Each side ranks crossed offers by the same pair of per-connection nonces. A duplicate may be replaced during convergence. Listeners can observe a departure followed by reconnection.

Only one automatic negotiation per target is pending at a time. Negotiations time out after 25 seconds. The initiator rotates available intermediaries, slows down after each third attempt and stops after six attempts or one pass through all intermediaries, whichever is larger. A changed set of intermediary connections enables new attempts.

Heartbeat checks normally run every 1.25 seconds. A peer can be removed after 6.5 seconds of silence. A delivered browser freeze notification extends the grace period to about 24 seconds unless the transport closes first. Browser scheduling can delay detection. These timers are implementation details. Applications should observe peer events and operation outcomes.

If a route through another participant survives, the group can negotiate a replacement direct connection. If two groups lose all shared paths, exchange a fresh invitation and answer across the split. A new endpoint has a new ID. Joining again does not replay missed messages or guarantee that an interrupted RPC did not execute. Check local file staging and publish new media to new connections as needed.

## Reproducible checks

```sh
npm run build
node --test tests/unit/codec.test.mjs tests/unit/mesh.test.mjs
```

The seeded tests exercise all 16 compact SDP profile combinations, truncation and mutation, extended descriptions, duplicate negotiation, cancellation, expiry, resource limits and a reference model of connection membership. They complement real browser and Node integration tests.

### URL and description coverage

The deterministic unit corpus exercises 1,024 compact descriptions (16 flag combinations × 64 samples). Each sample has an exact round trip, a single-bit mutation and a truncation. An additional 16 synthetic offer/answer cases combine four base profiles with four interface layouts:

- multiple private IPv4 addresses,
- global documentation, unique-local and link-local IPv6 addresses,
- a mixed IPv4/IPv6 layout with a private interface and a shared address resembling a VPN interface,
- UUID-style and ordinary mDNS names combined with a numeric address.

Each layout includes a previously unknown attribute and must survive the browser-compatible URL hash setter and decoder byte for byte, including candidate order. The suite also rejects every strict prefix of a representative valid fragment, percent and double encoding, extra padding, a second fragment, an old protocol marker, and malformed compressed envelopes with valid checksums.

The mesh tests use a controlled clock and a WebRTC fixture. They check a sender ahead by exactly 30 seconds and by one millisecond beyond the allowed skew, expiry at 90 seconds, concurrent replay of a URL and its bare fragment, replay after cancellation, and a late answer after expiry. Missing candidates, malformed candidate structure, non-host candidates and additional media sections are rejected before creating a connection. Fresh valid data must still work afterward.

These are serialization, validation and lifecycle tests. Real ICE reachability, mDNS resolution, VPN policy, interface selection, browser handling of new SDP fields, clipboard permissions and cross-tab routing require separate integration checks. The parser extracts the fragment and ignores the URL prefix. Applications must independently choose and verify the origin they open. The codec preserves unknown attributes. The WebRTC implementation ultimately decides whether their values are usable.
