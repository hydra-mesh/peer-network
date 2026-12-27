# Measuring the local transport

Build with `npm run build`, install Playwright Chromium and run `node benchmarks/run.mjs > result.json`. This replaces the [historical transport comparison](https://github.com/hydra-mesh/peer-network/tree/1d50890/benchmarks). The older JSON files under benchmarks/results relate to that retired implementation.

Two separate processes create new endpoints for six passes. Every pass publishes live RTP in both directions, verifies advancing inbound counters, sends 48 PCM frames per endpoint and checks 36 echo replies each way. Bulk adds simultaneous 4 MiB verified transfers. Contention adds a 32 MiB WebAssembly memory sweep in a worker and repeated 55 ms main-thread stalls on each page. This simulates contention without downloading a model.

The output includes per-endpoint RPC and PCM inter-arrival p50/p95/p99 in milliseconds, file completion time, inbound RTP counters, main thread time and long tasks. After each pass both endpoints close, the fixture verifies zero peer connections and channels and captures Chromium metrics following a forced collection. A short heap sample cannot establish leak freedom. PCM inter-arrival gaps include sender scheduling and are not mouth-to-ear latency.

Use a quiet system for comparisons. The launcher includes browser and asset startup time. Repeat with the same runtime, hardware and network profile. Keep cold, warm and contended measurements separate. For network emulation and recovery see [network tests](../tests/NETWORK.md).

## Short impairment probe

Use `SHORT=1 MIB=1 LOSS=1 LATENCY=25 node benchmarks/run.mjs` to run a control pass and a mixed pass under Chromium network emulation on one endpoint. Set LOSS to 0 or 5 for alternate percentages. LATENCY is in ms. The command fails if the 5 s RPC deadline is exceeded. A failure is an outcome of the experiment.

During concurrent load on a four-core Linux worker, the 256 KiB range implementation completed the unimpaired run but exceeded the RPC deadline at both 1% and 5% loss with 25 ms added latency. A disposable build changing the range to 64 KiB on both ends also timed out at 1%. It completed at 5% with individual file times over 24 s and RPC p95 above 3 s. Results from single passes with different machine load do not justify a wire format change. A second trial combining small payloads with their headers had inconsistent file and PCM results. Neither variant was retained. See [group traffic](group-load.md) for a separate concurrency comparison.
