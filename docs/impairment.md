# Replayable network impairment test

Run from the repository root with Node 24, after installing dependencies.

```sh
npm run build
node --test tests/impairment.mjs
```

[The fixture](../tests/impairment.mjs) connects two independent pairs using the public package. The pairs share one forward and one reverse transmission queue. All four participants simultaneously send a generated 786,433-byte file. At virtual 0, 150, 500, 700 and 1,100 ms each sends a numbered message, a 640-byte PCM frame and an echo RPC. After draining the queues every participant sends a fresh RPC and leaves.

The harness supplies the RTC constructor. The package performs pairing, framing, request matching, file negotiation, digest verification and cleanup. The fixture models the reliable ordered channel below those operations. It partitions a frame into logical packets, schedules individual attempts, and releases a copy of the original frame only after every packet has arrived and all earlier frames have been released. Late duplicates are filtered before application delivery. Packet bytes are accounted for by length. The receiver separately verifies offsets and every payload byte.

## Profiles

| Virtual time at attempt | Forward / reverse capacity in bytes/s | Maximum packet payload | One-way propagation |
| --- | ---: | ---: | ---: |
| 0–60 ms | 6,000,000 / 6,000,000 | 1,440 bytes | 3 ms |
| 60–1,000 ms | 850,000 / 360,000 | 640 bytes | 45–90 ms |
| After 1,000 ms | 6,000,000 / 6,000,000 | 1,440 bytes | 3 ms |

In the degraded interval a wait over 150 ms causes tail drop. For admitted attempts the network drops all packets from 400 to 640 ms, drops bursts during the first 22 ms of each 150 ms period and otherwise drops 5% randomly. It duplicates 7% of survivors. Reordering results from jitter. Failed packets retry after 110–170 ms. Previously admitted traffic retains its scheduled times. The control run keeps the initial profile throughout.

Use the counts to verify that every impairment fired and that different senders competed for the same queue. Drops count attempts including retransmissions. They cannot be combined into an end-to-end file loss rate.

## Observations

Node 24.22.3 on Linux. Each impaired seed ran twice with identical counters and virtual completion times.

| Seed | Four file completion times in virtual ms | Random / burst / outage / queue drops | Duplicate / reordered packets |
| --- | --- | --- | --- |
| Control | 284, 284, 287, 287 | 0 / 0 / 0 / 0 | 0 / 0 |
| 413 | 1265, 1306, 1315, 1318 | 62 / 177 / 479 / 5199 | 86 / 984 |
| 717 | 1294, 1335, 1344, 1347 | 58 / 271 / 494 / 5566 | 91 / 950 |
| 1447 | 1281, 1322, 1331, 1334 | 70 / 181 / 472 / 5179 | 103 / 990 |

All seven scenarios passed. Each delivered exactly four verified files, 20 messages, 20 PCM frames and 24 RPC replies. Every handler ran once per request. No unexpected errors, queued bytes or open test connections remained. Every impaired file spanned the restoration.

The fixture controls packet scheduling and the monotonic clock. Native cancellation timers remain on wall time. Mesh control traffic bypasses the scheduler. This is a functional test of behavior under delayed, ordered delivery. It cannot qualify real SCTP congestion control, MTU discovery, physical packet loss, long outages, RTP quality or live throughput. Use the [Chromium impairment benchmarks](BENCHMARK-REPORT.md) and [browser recovery tests](../tests/README.md) for complementary evidence.
