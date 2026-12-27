# Measuring the local transport

Build with `npm run build`, install Playwright Chromium and run `node benchmarks/run.mjs > result.json`. This replaces the [historical transport comparison](https://github.com/hydra-mesh/peer-network/tree/1d50890/benchmarks). The older JSON files under benchmarks/results relate to that retired implementation.

Two separate processes create new endpoints for six passes. Every pass publishes live RTP in both directions, verifies advancing inbound counters, sends 48 PCM frames per endpoint and checks 36 echo replies each way. Bulk adds simultaneous 4 MiB verified transfers. Contention adds a 32 MiB WebAssembly memory sweep in a worker and repeated 55 ms main-thread stalls on each page. This simulates contention without downloading a model.

The output includes per-endpoint RPC and PCM inter-arrival p50/p95/p99 in milliseconds, file completion time, inbound RTP counters, main thread time and long tasks. After each pass both endpoints close, the fixture verifies zero peer connections and channels and captures Chromium metrics following a forced collection. A short heap sample cannot establish leak freedom. PCM inter-arrival gaps include sender scheduling and are not mouth-to-ear latency.

Use a quiet system for comparisons. The launcher includes browser and asset startup time. Repeat with the same runtime, hardware and network profile. Keep cold, warm and contended measurements separate. For network emulation and recovery see [network tests](../tests/NETWORK.md).

## Short impairment probe

Use `SHORT=1 MIB=1 LOSS=1 LATENCY=25 node benchmarks/run.mjs` to run a control pass and a mixed pass under Chromium network emulation on one endpoint. Set LOSS to 0 or 5 for alternate percentages. LATENCY is in ms. The command fails if the 5 s RPC deadline is exceeded. A failure is an outcome of the experiment.

During concurrent load on a four-core Linux worker, the 256 KiB range implementation completed the unimpaired run but exceeded the RPC deadline at both 1% and 5% loss with 25 ms added latency. A disposable build changing the range to 64 KiB on both ends also timed out at 1%. It completed at 5% with individual file times over 24 s and RPC p95 above 3 s. Results from single passes with different machine load do not justify a wire format change. A second trial combining small payloads with their headers had inconsistent file and PCM results. Neither variant was retained. See [group traffic](group-load.md) for a separate concurrency comparison.

## Resource and impairment observations

`MIB=1 node benchmarks/run.mjs` records process CPU time across surviving Chromium processes, summed resident memory in KiB and open descriptor counts on Linux when accessible. Shared pages can be counted more than once. Samples at workload completion and after shutdown miss peaks. Timers record excess delay above a 20 ms interval. Forced GC time includes the DevTools round trip. It cannot measure normal GC pauses. Each invocation launches fresh processes. The last idle pass reuses the first pair of browsers with new endpoints.

In one six-pass run, endpoint RPC p95 was 30/39 ms at first idle, 150/116 ms under contention and 42/36 ms at final idle. Descriptor counts were 179 per browser at every workload snapshot. Post-collection heaps rose from about 1.55 MB to 1.84–1.86 MB. Two bulk passes on the same pair differed by more than 70% in completion time. This sample warrants longer observation before drawing conclusions about memory growth or setting a timing gate.

A repeat of the short impairment probe completed at each setting below. Other CPU activity overlapped some runs. Loss is a requested DevTools setting. The underlying random packet sequence is not seedable. These are individual samples, including variability in the scheduler. They do not supersede the earlier deadline failures.

| Loss with 25 ms delay | File time A / B (ms) | RPC p95 A / B (ms) |
| ---: | ---: | ---: |
| 0% | 5520 / 3627 | 553 / 666 |
| 1% | 7472 / 7442 | 1981 / 2618 |
| 5% | 15184 / 15134 | 1467 / 1420 |

## Channel layout comparison

Use `SHORT=1 MIB=1 LAYOUT=file node benchmarks/run.mjs`. Compare with `LAYOUT=shared` (shipped) and `LAYOUT=pcm`. The two experimental variants patch the in-memory benchmark bundle on both ends to use a second ordered channel for either file traffic or PCM. Both channels still share SCTP congestion control. Live RTP stays separate. The benchmark checks both channels close. The layout experiment never alters the distribution.

`lateFrames` counts PCM frames whose arrival minus sender timestamp exceeds the minimum observed in that direction by more than 40, 100 and 200 ms respectively. The subtraction cancels a constant clock offset. These are hypothetical jitter buffer misses. They exclude sender scheduling gaps before timestamping. The benchmark neither delays playback nor drops frames. File time and p95 gaps must be considered alongside this metric.

[Raw Chromium measurements](../benchmarks/results/local.jsonl) include the preceding resource and impairment runs and the layout trials. Linux x64, four CPU cores, Node 24, Chromium 161.0.8219.4. The first three runs predate the extra lateness counters. Each layout row below summarizes four endpoint observations from two fresh runs. Columns are medians, except for the final column which sums counts over 192 PCM frames. Idle passes excluded.

| Layout | Loss / added delay | File ms | RPC p95 ms | PCM gap p95 ms | Over 40 / 100 / 200 ms |
| --- | --- | ---: | ---: | ---: | ---: |
| Shared | 0 / 0 | 455 | 90 | 76 | 27 / 2 / 0 |
| Separate files | 0 / 0 | 358 | 50 | 50 | 5 / 0 / 0 |
| Separate PCM | 0 / 0 | 571 | 122 | 54 | 10 / 0 / 0 |
| Shared | 1% / 25 ms | 6303 | 1448 | 47 | 166 / 158 / 147 |
| Separate files | 1% / 25 ms | 4909 | 441 | 130 | 163 / 106 / 37 |

Run order was file, pcm, shared, shared, pcm, file. Then set `LOSS=1 LATENCY=25` and run file, shared, shared, file. Both file and RPC times improved with a separate file channel. Under loss the gap p95 rose from 47 to 130 ms even though fewer frames arrived very late relative to the fastest one. A long pause followed by tightly grouped late frames can produce small gaps. Keep the existing transport pending broader tests with real playback, independently varied load and mixed runtimes. The alternative channel is an experiment with no compatibility negotiation.
