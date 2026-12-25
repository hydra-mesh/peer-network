# Transport benchmark report

Production uses Trystero's stock WebRTC data path. Raw RTCDataChannel and Pooled-inspired settings moved bulk faster on this host. Their higher control latency under load outweighed that gain for the target mix of binary, control and audio traffic.

## Environment and method

Linux x64 Cloud workspace, AMD EPYC 9V74, five visible logical CPUs, Node 24.22.3 and Playwright Chromium 161.0.8219.4. The peers were independent Chromium processes on one machine, with a localhost WebSocket relay and host ICE candidates. These are same-host application measurements. Physical Wi-Fi, WAN, and cross-machine impairment are unmeasured.

The baseline run covered eight configurations over three rotated rounds (24 successful pairs). Each pair warmed up with eight application echoes per payload. It then measured 64 sequential echoes each for JSON and 4, 10, 16, 32, 40 and 80 KiB binary, plus 128 sustained 40 KiB echoes with eight outstanding requests. Bulk sends a deterministic 100 MiB stream in 128 KiB logical blocks and checks every byte and the total size. The mixed test repeats bulk alongside JSON echoes and 20 ms PCM echo deadlines. A missed scheduler tick while waiting on a PCM echo is counted as a skip. All configurations use reliable ordered delivery, with ordering per SCTP association for the striped experiment. Connection times measure setup from the pair driver and include different signalling costs.

- Trystero 0.27.0 used the upstream `@trystero-p2p/ws-relay` client and server. Upstream checkout inspected at `d0e72da7954c9f920de7df194c37dce4cd92baaf` (MIT).
- PeerJS 1.5.5 used PeerServer 1.0.2 and its binary serialization, with the same deterministic workloads and a bounded send watermark.
- Pooled commit `328dc6244188adc75d15022154c79cdffa1b339c` (MIT) was inspected for its 4,600-byte slices, negotiated channel ID 77, 8/4 MiB watermarks, reusable buffers and multiple SCTP associations. The experiment implements independent framing and tested these parameters on native RTCDataChannel. Pooled-specific protocols, compute code, duplicate tiny packets and its unreliable keepalive were excluded. [Pooled source](https://github.com/Nehanth/pooled/tree/328dc6244188adc75d15022154c79cdffa1b339c)
- Raw baselines use 16 or 64 KiB frames and 512/256 KiB watermarks. Split raw uses distinct bulk and control channels on one trusted association. Stripe4 spreads frames across four associations, changing association count and ordering behaviour.

## Comparative results

Values are medians of the three per-round metrics. RTT and mixed control tails are in milliseconds. Bulk values are useful MiB/s. The benchmark records every payload size, sample count, wire send count, errors and PCM results in the raw JSON.

| Transport | 40 KiB RTT p50 / p95 / p99 | Bulk | Mixed bulk | Mixed control p95 / p99 | PCM skips per mixed run |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stock Trystero | 4.2 / 6.2 / 37.2 | 24.7 | 20.1 | 10.8 / 36.1 | 24 |
| PeerJS | 2.3 / 4.5 / 7.7 | 37.4 | 38.8 | 39.6 / 69.6 | 37 |
| Raw 64 KiB | 2.7 / 3.6 / 6.4 | 50.7 | 57.0 | 21.2 / 42.4 | 7 |
| Raw 16 KiB | 1.7 / 2.4 / 2.8 | 48.4 | 46.8 | 28.5 / 56.2 | 13 |
| Pooled-inspired 4.6 KB | 2.2 / 3.1 / 3.9 | 39.2 | 45.1 | 258.1 / 258.1 | 96 |
| 4.6 KB + scratch reuse | 1.8 / 2.4 / 3.5 | 39.1 | 46.1 | 237.3 / 237.3 | 94 |
| 4.6 KB + four associations | 1.7 / 3.1 / 5.3 | 49.9 | 53.8 | 560.1 / 560.1 | 67 |
| Raw 64 KiB split | 2.4 / 9.9 / 16.0 | 45.3 | 47.7 | 16.0 / 35.7 | 4 |

Stock Trystero's median sender channel high-water was 65 KiB, versus 576 KiB for raw 64 KiB and about 8 MiB for the Pooled-inspired settings. Scratch reuse improved some sequential echoes and provided no repeatable bulk increase. Splitting raw channels reduced mixed latency relative to raw 64 KiB alone. The p99 Trystero result varied across rounds, and the number of mixed control samples fell when transport queues delayed echoes. The 24 pair runs reported no payload validation failures. These loopback results support retaining a bounded stock transport. They do not measure Wi-Fi behaviour or peak process RSS.

A separate qualification run measured the three-process stock Trystero mesh. First link and full mesh were ready in 159 ms and 165 ms. The chained 40 KiB application echo p50/p95/p99 was 6.9/10.8/14.1 ms (24 samples). Three PCM sources emitted 595 acknowledged frames over four seconds with five skipped ticks in total. After killing the creator process, surviving peers detected departure in 10.74 s, continued exchanging messages while the relay was down, and reached a replacement peer 1.83 s after it joined on the restored relay.

## Library integration and resource cost

The final facade adds typed limits, SHA-256 verification, per-chunk sink acknowledgements and recovery semantics. Its full engine mesh became ready in 798 ms. The workload transferred 100 MiB in each direction and delivered all 240 expected PCM receipts across the three engines. Overall elapsed time was 18.05 s. Application echo p50/p95/p99 was 7.41/14.43/15.62 ms (25 samples); PCM arrival gap p95/p99 was 34.60/37.00 ms (234 gaps). The suite separately delivered a live synthetic WebRTC audio track from Chromium to Firefox.

A dedicated opt-in 1 GiB transfer between two independent Chromium processes verified every byte and SHA-256, with 256 KiB reads and writes. It completed in 118.35 s at 8.65 MiB/s. The source and receiver held only bounded chunks and hash state. The browser build measured about 192 KB minified and 68 KB gzip, including both signalling strategies and the demo. The three-round side-by-side rerun used the same workloads and host for stock Trystero and the public message facade.

| Transport | 40 KiB RTT p50 / p95 / p99 | Bulk MiB/s | Mixed control p95 / p99 | Verified file MiB/s |
| --- | ---: | ---: | ---: | ---: |
| Stock Trystero | 3.4 / 5.8 / 6.6 ms | 32.3 | 6.4 / 14.1 ms | — |
| Peer Network | 4.3 / 6.7 / 14.8 ms | 31.7 | 5.3 / 10.5 ms | 8.3 |

The verified file test used the production `sendFile` API and its sequential acknowledgements, with a different sink and checksum from the message-stream benchmark. Median sender renderer task duration across the echo, bulk and mixed portions was 1.47 s for the facade and 1.32 s for stock. Median sender JavaScript heap sampled after those portions was 4.26 MB and 3.80 MB respectively. These Chrome DevTools snapshots are neither peak memory nor process RSS and exclude some backing storage. The library did not increase raw message goodput in the rerun. Its bounded file path trades throughput for verified sink completion and an explicit failure outcome.

## Reproduce

```sh
npm ci
npm run build
cd benchmarks
npm ci
npx playwright install chromium
BENCH_METHODS=trystero,peerjs,raw-64k,raw-16k,pooled-4.6k,pooled-4.6k-reuse,pooled-4.6k-stripe4,raw-64k-split npm run bench
BENCH_METHODS=library,trystero BENCH_MESH=0 BENCH_OUTPUT=results/facade.json npm run bench
```

From the repository root, `PEER_NETWORK_BULK_MIB=100 npm run test:browser` selects 100 MiB per direction in the integration test. Set `PEER_NETWORK_TEST_1GIB=1` and use Playwright's `-g 'optional 1 GiB'` filter for the opt-in large transfer. Tests and benchmarks require the browser installation and OS dependencies. Stop other local builds and benchmarks while measuring.

Raw results are preserved in [transport.json](../benchmarks/results/transport.json), [qualification.json](../benchmarks/results/qualification.json) and [facade-final.json](../benchmarks/results/facade-final.json). The comparative run's additional mesh stage was interrupted by a development file reload after all 24 pair samples had completed. The separate qualification run provides the reported mesh result. The current runner disables development reloads while measuring.
