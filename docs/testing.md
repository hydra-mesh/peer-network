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

## Diagnostic fixtures

- [Lifecycle sequences](churn.md) replay 96 seeded actions in simulated channels.
- [Transfer phases](phases.md) exercise lost acknowledgements and a virtual 8 GiB source.
- [Acoustic comparison](ablation.md) compares first attempts and retries under five codec configurations.
- [Process and channel measurements](BENCHMARK-REPORT.md) use separate Chromium processes.
- The package job installs with strict engine checks on Node 22. The acoustic decoder needs only the Reed–Solomon modules. Keep their imports and browser bundle sizes under test when changing ZXing. Version 0.23.0 requires Node 24, so the lockfile uses 0.21.3.

## Staged endurance plan

Keep this workload disabled until the operator explicitly approves a duration. The staged harness checks both `PEER_NETWORK_ENDURANCE=1` and `STAGE_MINUTES` before starting. Use one stage at a time with `MIB=1 node benchmarks/run.mjs`, saving standard output as JSON Lines. Available durations are 15, 60, 240, 720, 1440 and 4320 minutes. Stop on the first correctness failure. Inspect logs before advancing. There is no automatic escalation to the next stage.

The same two browsers open and close endpoints repeatedly. After warm-up, alternate idle, bulk, contention with 25 ms added latency, restored bulk and idle. Every pass includes synthetic RTP, PCM and RPC. Allow the last pass to finish. Discard warm-up and compare first and last thirds by profile for post-GC heap, listener counts, descriptors, timer drift, RPC tails, PCM gaps and file times. Compare repeated cold runs separately. The independent recovery fixture covers an interrupted reader and peer replacement. Recycling endpoints cannot qualify a single continuously open connection.

Proposed performance review budget, advisory only. Run at least ten paired cold launches alternating baseline and candidate on the same idle machine. Report per-pass medians, median absolute deviations and failures. Investigate changes exceeding both 15% and three baseline median absolute deviations in file time, RPC p95 or PCM gap p95. Require zero corrupt payloads, wrong pairings and stale connections after explicit close. Treat timeouts as failures and report their count alongside successful timings. Do not use shared-runner timing as a release gate.

## Single uninterrupted connection

Use `CONTINUOUS=1 MIB=1 node benchmarks/run.mjs` for six short passes. For an approved hour run:

```sh
CONTINUOUS=1 PEER_NETWORK_ENDURANCE=1 STAGE_MINUTES=60 MIB=1 node benchmarks/run.mjs > continuous.jsonl
node benchmarks/trends.mjs continuous.jsonl 60
```

The measured hour starts after both endpoints receive RTP. Both publish continuously. Only the work profile changes. The test checks the original peer connection, data channels and receiver on each side, rejects a second join, state transitions or muted media, and verifies increasing RTP counters and exact PCM counts each pass. It clears the harness's file and PCM records between passes. Teardown runs once, after the last interval. A truncated log lacks a final teardown marker and fails analysis.

Unlike the cycling benchmark, these heap and listener medians are live snapshots before collection. Compare `liveAfterGc` every 25 passes and at the end to distinguish retained objects from garbage awaiting collection. Only the last row contains post-close metrics. A passing run excludes observed interruptions and renegotiated replacements in this workload. It cannot rule out every short audio gap.
