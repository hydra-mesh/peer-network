# File transfers on impaired WebRTC links

> The measurements and version comparisons below are historical, recorded before the serverless migration. The commands have been updated for the current package. See [the serverless test guide](README.md) for current results.

See [mid-transfer adaptation and stress tests](VARIABLE.md) for the subsequent comparison against this initial mode selection.

## Decision

Keep a bounded pipeline for high round trips and an explicit retry from staged bytes. Leave RPC deadlines and scheduling unchanged. In these tests the biggest repeatable gain on lossy links came from avoiding retransmission of already staged bytes. There is no general speedup for arbitrary packet loss.

The sender estimates one round trip from the offer acknowledgement, subtracting time spent preparing the sink. This is a noisy estimate. A retransmitted offer can make a short link look long. At 90 ms or more, if the receiver agreed and more than 16 KiB remain, the sender uses at most sixteen 4 KiB requests at once. The threshold lies between the measured 50 and 120 ms round trips. It is a heuristic, not a measured optimum. Otherwise the transfer uses sequential 256 KiB requests. Both modes use reliable ordered WebRTC and verify the full file.

The source still reads up to 256 KiB at a time. Only 64 KiB of part payload can be awaiting acknowledgement per direction and peer in the pipeline. This excludes the source buffer, transport overhead and application staging. Sink writes remain serial and ordered. Sinks with high per-write costs may need buffering. A progress callback drains all outstanding responses before the next range. The receiver can release a blocked window on cancellation or expiry.

## Reproduce

Use Node 24, the locked dependencies and the static browser fixture. Chromium sends to Chromium, Firefox or Playwright WebKit. A global DevTools rule on the sender applies the requested packet loss percentage and latency in milliseconds. Use loopback mapping only on a shared test host.

```sh
npm ci
npx playwright install --with-deps chromium firefox webkit
npm test
for ENGINE in chromium firefox webkit; do
  ENGINE=$ENGINE PEER_NETWORK_TUNING=1 PROFILES=0:0,0:60,1:25,1:60,5:25,5:60 ROUNDS=3 KIB=384 \
    npm run test:browser -- tests/tuning.spec.mjs
done
PEER_NETWORK_RESUME=1 npm run test:browser -- tests/resume.spec.mjs
PEER_NETWORK_DEADLINES=1 npm run test:browser -- tests/deadlines.spec.mjs
```

The timing fixture alternates reference and automatic transfers on one connection, reversing order each round. The reference suppresses part negotiation. The automatic path reports the number of transmitted parts, including zero when it selects the same serial path. Each transfer checks offsets, every byte and publication. A synthetic RTP audio stream remains active. Echoes run sequentially with 30 ms between replies and the next request. RTP counters establish audio impairment but do not measure SCTP loss. Timing includes source generation, verification and remote storage callbacks. Small sample sizes, concurrent local test processes and stochastic loss limit precision. These are automated host tests. No physical Wi-Fi or listening test was performed.

## Screening experiments

The starting point was `f882dd3`. Experimental parameters were varied in local builds. The shipping benchmark compares only the retained policy and the reference path.

- **Pipelining alone.** With 768 KiB and 256 KiB blocks, two runs per mode, the median at 0% / 60 ms fell from 3,362 to 2,872 ms with two in flight and 2,679 ms with up to four. At 5% / 25 ms the same modes took 7,126, 7,683 and 8,052 ms. Large concurrent blocks did not justify the added memory.
- **Block size alone.** With 384 KiB at 0% / 60 ms a single sweep took 1,786, 3,836 and 6,518 ms at 256, 64 and 15 KiB respectively. At 5% / 25 ms it took 3,673, 3,811 and 8,411 ms. Smaller serial requests add round trips.
- **Block size and window.** Tested 1, 4, 8, 15, 64 and 256 KiB with selected windows between 1 and 32. At 0% / 60 ms the 4 KiB × 16 window completed 384 KiB in 909 ms versus 1,865 ms serial (two Chromium runs per mode). Forcing that window at 1% / 25 ms slowed transfers to all three receiver engines in a separate sweep. This motivated the round-trip gate. At 5% / 80 ms, three Chromium runs with 256 KiB gave 8,271 ms serial and 7,191 ms pipelined. At 0% / 120 ms the same comparison was close at 2,232 and 2,196 ms.
- **Control priority.** While an echo was outstanding, limiting a 15 KiB × 8 window to two requests reduced the median per-transfer echo p95 from 526 to 344 ms at 0% / 60 ms, but increased file time from 1,064 to 1,737 ms. At 1% / 25 ms it increased both echo p95 (335 to 505 ms) and file time (902 to 2,161 ms). A four-request cap also slowed this profile. Two runs per mode. No priority override was retained.
- **Adaptive deadlines.** Compared the default 10 s budget with six times the sixth sorted sample from ten echoes, bounded to 1–10 s. The estimate selected 1 s on both 0% / 60 ms and 5% / 25 ms. All four requests with 500 ms or 2 s blackouts expired early while the default completed in 1.28–2.95 s. Both policies returned an uncertain outcome in both 11 s blackouts. A fresh echo succeeded after waiting for connectivity. Respect caller deadlines and avoid automatic retries.

## Combined measurements

Linux, Node 24.22.3, Chromium 161, Firefox 162 and WebKit 27.2. Each cell below is the median file time or median of per-transfer nearest-rank echo p95 values, in milliseconds. There were typically only six or seven echo samples per transfer. The latter is often the slowest echo.

| Receiver | Loss / latency | Pairs | Serial file | Auto file | Serial echo p95 | Auto echo p95 | Auto used parts |
|---|---|---:|---:|---:|---:|---:|---:|
| Chromium | 0% / 0 ms | 3 | 45 | 42 | 2 | 2 | 0/3 |
| Chromium | 0% / 60 ms | 3 | 2021 | 913 | 594 | 129 | 3/3 |
| Firefox | 0% / 60 ms | 2 | 1907 | 900 | 587 | 125 | 2/2 |
| WebKit | 0% / 60 ms | 2 | 2289.5 | 944.5 | 841.5 | 140 | 2/2 |
| Chromium | 1% / 25 ms | 3 | 2078 | 2235 | 616 | 857 | 0/3 |
| Chromium | 1% / 60 ms | 3 | 4344 | 4305 | 1416 | 849 | 3/3 |
| Chromium | 5% / 0 ms | 3 | 908 | 67 | 416 | 16 | 0/3 |
| Chromium | 5% / 25 ms | 3 | 3915 | 4910 | 1360 | 1872 | 1/3 |
| Chromium | 5% / 60 ms | 3 | 8318 | 7971 | 3105 | 1894 | 3/3 |
| Firefox | 5% / 60 ms | 7 | 9332 | 9218 | 3306 | 1970 | 7/7 |
| WebKit | 5% / 60 ms | 2 | 9435 | 9559 | 3475.5 | 1775 | 2/2 |

The high-latency, loss-free runs consistently improved file and RPC times. At 5% / 60 ms, RPC tails improved across engines while file times were mixed. Five extra Firefox pairs followed the initial two slower automatic file results. At 5% / 25 ms one automatic transfer selected parts and took 5526 ms. At 5% / 0 ms both modes always used serial chunks, illustrating how much the measured timings can vary even on the same path. Avoid attributing such differences to the pipeline. For interactive applications monitor both RPC and file times.

## Resume after interruption

The browser regression closes a live channel after the first acknowledged 256 KiB of a 512 KiB file. It exchanges a fresh invitation and answer, offers a corrupted prefix, requires failure without publication, then tests valid retries. The benchmark alternates two full retries and two retries reusing the same snapshot at each impairment. Times below include the local prefix reads and progress callbacks, excluding the outage and re-pairing.

| Loss / latency | Full retry, ms | Resume, ms |
|---|---:|---:|
| 0% / 60 ms | 1270 | 776 |
| 1% / 25 ms | 2424.5 | 1117.5 |
| 5% / 25 ms | 5103 | 3035 |
| 5% / 60 ms | 12535 | 6929.5 |

A separate serial-only Chromium experiment at 0% / 60 ms took 2241.5 ms for a full retry and 1258 ms with resume. The combined policy took 776 ms with resume. These short runs use in-memory staging. A real sink must account for disk speed and prevent stale writes. See [the package README](../README.md).

A mixed-version check paired the new library with `f882dd3` in Chromium. Each direction exchanged an echo and files of 0, 1, 4096 and 262145 bytes. Older peers retain whole-file retries and serial transfers.
