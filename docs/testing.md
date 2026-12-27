# Verification before field testing

Use Node 22 or 24, npm and Git. Run `npm ci`, `npm run build` and `npx playwright install --with-deps chromium firefox webkit`. Use synthetic data. See the [concurrent group workload](group-load.md) and [complete browser and recovery instructions](../tests/README.md).

## Short checks

- `npm test` exercises the protocol, mesh, codecs, admission, file staging and cleanup. `PEER_NETWORK_STRESS=1 npm test` expands seeded invalid-input cases.
- `npm run demo:build && npm run test:browser` runs the built demo and static fixtures. Each participant imports the library. Playwright moves invitation fragments between browsers. No external discovery service is involved. CI can substitute loopback addresses for mDNS names in the test fixture only.
- `npm run test:native` runs Node and Chromium data interoperability using werift.
- `node tests/media-browser.mjs` uses virtual devices. Run `node tests/media-qr.mjs` and `node tests/media-simulation.mjs` separately. The speech simulation needs FFmpeg with flite.
- `PEER_NETWORK_SIZES=8,12,16 npm run test:scale` makes independent Chromium processes exchange all-to-all broadcasts and RPCs. These are brief bursts. Connection and message timings include driver overhead.
- `node benchmarks/run.mjs` measures simultaneous RTP, PCM and RPC with and without file traffic and synthetic CPU contention. Save stdout for comparisons. See the [report](BENCHMARK-REPORT.md).
- `npm run test:consumer` after committing installs Git HEAD and a tarball into separate JS and TS applications, builds them and tests all three pairing codecs and bidirectional RPC.
- `sh scripts/container-test.sh` uses a local Docker daemon on Linux. A pinned Debian Node 22 container with two CPUs, 1 GiB RAM and networking disabled installs offline from a warmed cache and checks the package, release and units. See also the [network lab](network-lab.md).

## Interpretation

Run performance comparisons on a quiet machine. Record the commit, browser build, seed, CPU limits, number of trials, network profile, percentile definition and failures. Compare both good and impaired paths, including recovery. Treat a faster file transfer with much worse audio gaps as a trade-off. Keep changing thresholds out of correctness tests until there are repeatable baselines.

The [production checklist](https://github.com/hydra-mesh/peer-network/issues/5) tracks additional profiles, long-duration testing and device validation. The endurance switch is opt-in. Simulated cameras, microphones and browser profiles do not establish device support.
