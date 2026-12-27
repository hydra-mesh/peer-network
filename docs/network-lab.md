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

## Interpreting a network change

When both participants change addresses and lose their only path, the driver has to exchange a new offer and answer. It first tries this with both original pages still open. If both ends still have zero peers after 25 seconds with no errors other than a possible disconnected event, the driver records the stalled attempt, closes both endpoints and tries once more after reloading the pages. A line containing `after reload` means a new identity on each side. Do not count this as transparent reconnection. The `ms` field measures the polling interval after each operation. In particular, it excludes the Docker commands used to change the route and network, so it is unsuitable as a precise time-to-detect measurement.

In the initial Chromium 161.0.8219.4 runs, both participants returned `unsupported` on an isolated bridge without a default route. After adding a local route to the same Docker-internal gateway and reloading the pages, both exchanged messages and RPC. This suggests that local interface selection matters independently of internet connectivity. A test network with no gateway is not equivalent to a home network with a working router and its uplink disconnected.

On the first interface change, one run reconnected with a local `prflx` address, exposing an overly strict host-only assertion in the test. In another run both peers still had one pending connection and no connected peers after 16.5 seconds. The driver now records UDP candidate addresses separately from selected addresses so that stale interface selection can be identified in subsequent runs.

## Kernel impairment coverage

A separate one-off capability probe ran `tc qdisc add dev eth0 root netem delay 10ms` inside a disposable Docker-internal container with its own network namespace and `NET_ADMIN`. The available kernel returned `Error: Specified qdisc kind is unknown.` (exit 2). No host networking changes were made. This run does not cover kernel-level asymmetric delays, burst loss, packet reordering, duplication, or a reduced-MTU file transfer. Those remain open for a test host with netem support.

## Recorded run

[Chromium 161 raw JSON lines](../scripts/netlab/chromium-161.jsonl) show both endpoints' state in the completed run. The same test evaluated each transition on both participants.

| Docker network | Result |
| --- | --- |
| Internal 172.18 without a default route | Both invitations failed with `unsupported`. |
| Internal 172.18 with a local gateway | Both peers joined, sent messages and received RPC replies. |
| Internal 172.19 with a local gateway | Both peers reported `reconnecting`, then `left`. A fresh offer and answer in the original pages yielded no joined peer after 25 seconds. Reloading both pages and pairing again restored messages and RPC. |
| Ordinary 172.20 bridge | Both peers reported `left` and then `reconnected` after a fresh exchange in the same pages. Messages and RPC worked both ways. |
| Explicit shutdown | Both reported zero peers and zero open WebRTC connections. |

The manual exchange alone did not reliably restore connectivity after address changes. The test recorded no active offer by the time the stalled attempt was sampled, so its root cause remains unresolved.
