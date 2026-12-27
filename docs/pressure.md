# Simultaneous CPU load, network loss and transfer scheduling

Run on a quiet four-core Linux worker with Node 24, after installing dependencies and Playwright Chromium.

```sh
npm run build
LOSS=1 LATENCY=25 ROUNDS=2 node benchmarks/pressure.mjs > pressure.jsonl
```

The benchmark builds an in-memory bundle with sender scheduling controls. Every trial creates fresh endpoints on the same pair of Chromium processes. Both ends publish synthetic live audio and concurrently send one 1 MiB file, 36 sequential echo requests with a 5 s deadline and 48 PCM frames at a nominal 20 ms interval. Each page repeatedly sweeps a 32 MiB WebAssembly buffer in a worker and blocks its main thread for 55 ms every 250 ms. Chromium applies requested network impairments on the first endpoint. Loss sequences are stochastic.

The first trial order is base, early, both, narrow. The next is reversed. Base uses the shipped 90 ms threshold and 16-part sender window. Early lowers the threshold to 35 ms. Narrow limits the sender to eight outstanding 4 KiB parts. Both applies these two changes together. The receiver window stays at 16 in every trial.

Each JSON line records one trial. Per endpoint, file is the elapsed transfer time, rpc the p95 round trip and gap the p95 PCM inter-arrival gap in milliseconds. Parts counts windowed payload requests. Packets measures inbound RTP packet growth. A passing run requires correct bytes and offsets, one verified publication per receiver, all echoes and frames, advancing RTP, empty application queues and no remaining test connections or channels. This does not measure rendered sound quality.

## Recorded isolated trials

The comparison used a separate worktree of ef27081, Chromium 161.0.8219.4 and Node 24.22.3 on four shared Linux CPU cores. All eight trials passed at 1% requested loss and 25 ms added latency. Each cell reports A / B in that order. The global 5 s RPC deadline stayed unchanged.

| Trial | File ms | RPC p95 ms | PCM gap p95 ms | Windowed parts |
| --- | --- | --- | --- | --- |
| base 1 | 8233 / 8145 | 763 / 752 | 118 / 123 | 256 / 256 |
| early 1 | 9320 / 9406 | 844 / 895 | 119 / 196 | 256 / 256 |
| both 1 | 11225 / 11225 | 659 / 713 | 134 / 124 | 256 / 256 |
| narrow 1 | 10058 / 11388 | 572 / 689 | 155 / 95 | 192 / 256 |
| narrow 2 | 6466 / 6440 | 747 / 395 | 95 / 27 | 192 / 192 |
| both 2 | 9340 / 9372 | 589 / 484 | 163 / 187 | 256 / 256 |
| early 2 | 8560 / 8489 | 725 / 789 | 127 / 144 | 256 / 256 |
| base 2 | 6816 / 8944 | 1925 / 1895 | 31 / 59 | 0 / 128 |

RPC p95 was lower with the narrower window in both comparisons. The slower file in each narrow trial took 11.39 s and 6.47 s versus 8.23 s and 8.94 s for base. The combined variant produced longer file times than base in both comparisons. In the first trial base and early used windowed parts for all data. Their difference cannot be attributed to an earlier switch. Two trials per variant with variable initial mode selection and packet delivery do not justify a default change. Keep the existing threshold and window.

## Delivery timers

The transport writes a message or PCM frame synchronously. An RPC already starts a timer for its response and the other endpoint enforces the handler deadline. A second local timer was redundant. The optimized path reuses the room lifetime unless the caller supplies an abort signal. A message, a PCM frame and an echo now create two deadlines together instead of five. Pre-abort, room closure, link loss and the elapsed-time check on late replies remain in effect.

Run `node --expose-gc benchmarks/delivery.mjs` after building. For comparison with ef27081, use the same benchmark and simulated-peer fixture in that checkout. After 500 warm-up iterations, send 5,000 sequences of PCM, message and verified RPC on one simulated pair. Four fresh Node 24.22.3 processes per revision ran in baseline, candidate, candidate, baseline order and then the reverse. Median process CPU time fell from 2,842 to 1,810 ms. The heap snapshot at completion fell from 67.9 to 31.7 MiB. This includes garbage pending collection. One candidate process used more CPU than any baseline process. These are local execution costs.

For the Chromium comparison run `CASES=base ROUNDS=1 LATENCY=25 LOSS=1 node benchmarks/pressure.mjs` and repeat with LOSS=0. Each loss setting ran baseline, candidate, candidate, baseline using fresh processes. Medians over four endpoint results per row:

| Loss | Timers | File ms | RPC p95 ms | PCM gap p95 ms |
| --- | --- | ---: | ---: | ---: |
| 0% | previous | 2285 | 399.5 | 202 |
| 0% | reduced | 2765.5 | 272.5 | 193 |
| 1% | previous | 5756.5 | 765.5 | 97.5 |
| 1% | reduced | 5902.5 | 674 | 184 |

All eight browser trials passed. RPC tails improved in this sample. File times increased and the 1% loss case showed wider PCM gaps. Pipeline activation and packet drops differed across trials. Retain the deterministic reduction in timer allocations. Treat end-to-end latency and throughput under contention as unresolved, especially the wide range of PCM gaps.
