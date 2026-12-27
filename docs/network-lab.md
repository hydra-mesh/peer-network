# Testing offline LANs in Docker

Two separate Chromium processes run in disposable Linux containers. Each page loads the built package through its public export on a loopback-only HTTP fixture. The test driver transfers the two URL fragments over container standard I/O. The peers exchange application messages and RPC directly via WebRTC. The driver never prints the fragments.

## Requirements

- Linux x86-64, Docker with bridge networking, Node.js 22+ and `/usr/bin/ip` (iproute2).
- A local `node:22-bookworm` image and the Playwright Chromium headless shell.
- Compatible system libraries under `/usr/lib/x86_64-linux-gnu`. The two disposable containers mount these, the browser, dependencies, distribution and test script read-only. Use an isolated test machine with a trusted checkout.
- The lab adds `NET_ADMIN` **inside each test container** so it can set the container's default route. It does not use host networking, modify host routes or require changing router settings.

From the repository root, install prerequisites once, then run the test.

```sh
npm ci
npx playwright install --with-deps chromium
docker pull node:22-bookworm
npm run build
node scripts/netlab/test.mjs
```

## Procedure

1. Start both browsers on a Docker `--internal` network without a default route. Attempt an invitation in each process. Log whether Chromium emits a candidate or the library reports `unsupported`. This outcome may vary across browser builds.
2. On that same isolated network, set a container-local default route to its internal gateway and reload the pages. Docker continues to isolate the bridge. Pair and verify bidirectional messages and RPC.
3. Attach a second internal bridge, remove the first and set the new local route. Keep both pages running. Verify both processes discard the old peer connection. Exchange fresh invitations, verify traffic again, and require changed local ICE addresses.
4. Switch to an ordinary Docker bridge, repeat the connection and traffic checks, then leave. Confirm both endpoints have zero peers and zero open WebRTC connections.

The driver checks direct ICE route types and compares local addresses from WebRTC statistics to the actual addresses on the container interfaces. A selected local candidate can be reported as `host` or `prflx` (peer-reflexive). The latter can result from connectivity checks between the two browsers, even when both supplied descriptions contain only host candidates and no external STUN service is configured. A relay or an address from the previous network fails the test.

Chromium runs with explicit local IP candidates instead of mDNS obfuscation so that the address change is observable. No camera or microphone permission is requested. Playwright blocks page requests outside the local fixture and reports unexpected WebSockets. The lab tests an isolated network topology. It does not simulate radio conditions, browser privacy defaults, a LAN with client isolation, or offline caching by a consuming app.
