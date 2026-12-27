# Changelog

## Unreleased

- Breaking change for all participants. Replace shared room credentials and hosted discovery with local two-way pairing through `connect()`. See the [migration guide](README.md#migration-from-the-earlier-room-api).
- Add QR and acoustic package exports, automatic introductions and bounded mesh repair. The demo uses these public imports.
- Move application traffic to a direct WebRTC transport, with coordinated live audio negotiation. Retain staged file verification, RPC deadlines and explicit resume.
