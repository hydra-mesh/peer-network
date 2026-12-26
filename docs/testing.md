# Verification before field testing

Start with `npm ci`, `npm run build` and `npx playwright install --with-deps chromium firefox webkit`. Use synthetic data. See the [complete browser and recovery instructions](../tests/README.md).

## Short checks

- Run `sh scripts/container-test.sh` on Linux with Docker and a local daemon. The host warms a temporary npm cache from the lockfile. A pinned Debian Node 22 container with two CPUs, 1 GiB RAM and networking disabled installs offline and runs package, release and unit checks. The browser suite runs separately.
- Run `PEER_NETWORK_LOOPBACK_ICE=1 npm run test:scale` for 2, 4 and 6 separate Chromium processes. Each sends one broadcast and one concurrent RPC to every other peer. The fixture checks the full peer list, each sender, replies and browser errors. The timings include browser automation and polling.
- On Linux with coturn, OpenSSL and Chromium, run `sh scripts/turn-test.sh`. This starts a temporary UDP relay on 127.0.0.1 port 34789 with random credentials and relay ports 54880–54920. The test harness forces relay-only ICE. Never reuse this loopback configuration in production.
- Run `npm run test:consumer` after committing. A JS application installs Git HEAD and a TS application installs the tarball (locally packed by default, downloaded from the package job in CI). Both disable install scripts, bundle the README example and exchange a Chromium RPC.

## Local reference run

Linux, Node 24, Playwright Chromium, private signalling, host-only ICE. One sample per size. The full mesh has n(n−1)/2 connections. The small sample counts make the p95 especially sensitive to scheduling.

| Participants | Connections | Mesh ready (ms) | Directed RPCs | RPC p95 (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 1 | 385 | 2 | 57 |
| 4 | 6 | 322 | 12 | 38 |
| 6 | 15 | 481 | 30 | 76 |

All broadcasts and RPCs passed. This measures a short burst on one machine. It establishes no sustained capacity or recommended maximum room size. The separate coturn 4.6.1 check returned timeout on both sides for bad credentials with a two-second join deadline. Rejoining the same room with valid credentials selected a relay on both sides. Each browser completed an echo RPC and verified a 262145-byte file from the other browser.

## Further checks

Before physical trials, repeat with isolated network namespaces, asymmetric shaping, relay interruptions and credential expiry. Measure resource use during simultaneous audio and transfers across larger rooms. Run [stress tests](../tests/STRESS.md) and endurance as separate, explicit operations. Neither extended mode runs on a normal push. Keep [two-device results](../tests/README.md) separate from automated browser evidence.
