# Changelog

## Unreleased

### Breaking changes

- Replace shared room credentials and hosted discovery with local two-way pairing through `connect()`. Upgrade all participants that used the earlier room API together and exchange fresh pairing links. See the [migration guide](README.md#migration-from-the-earlier-room-api).
- Move application traffic to direct WebRTC with host-only ICE. The library no longer uses a hosted signalling service or a public relay. Locally available app assets are required for offline startup.

### Features

- Add QR and acoustic package exports, automatic introductions and bounded mesh repair. The demo uses these public imports.
- Coordinate live audio negotiation while retaining staged file verification, RPC deadlines and explicit resume.

### Fixes

- Detach the demo player and release its media source when the remote publication ends, including when both peers stay connected.
- Avoid redundant browser timers on synchronous message and PCM writes and preserve one deadline per RPC side.
- Isolate replacement listeners and handlers from old unsubscribe functions. Report a full local channel as `busy` before an RPC is submitted.
- Retire a failed audio negotiation and its link on timeout or browser error. Re-pair before publishing again.
- Preserve the pending invitation on keyboard submission of the answer in the demo. Wrap long filenames and make message history keyboard accessible.
- Restore strict Node 22 installation support for the acoustic decoder's Reed–Solomon dependency.
