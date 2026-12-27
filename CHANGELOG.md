# Changelog

## Unreleased

- Isolate replacement listeners and handlers from old unsubscribe functions. Report a full local channel as `busy` before an RPC is submitted.
- Retire a failed audio negotiation and its link on timeout or browser error. Re-pair before publishing again.
- Preserve the pending invitation on keyboard submission of the answer in the demo. Wrap long filenames and make message history keyboard accessible.

- Breaking change for all participants. Replace shared room credentials and hosted discovery with local two-way pairing through `connect()`. See the [migration guide](README.md#migration-from-the-earlier-room-api).
- Add QR and acoustic package exports, automatic introductions and bounded mesh repair. The demo uses these public imports.
- Move application traffic to a direct WebRTC transport, with coordinated live audio negotiation. Retain staged file verification, RPC deadlines and explicit resume.
