# A link that changes during one file

> The measurements and version comparisons below are historical, recorded before the serverless migration. The commands have been updated for the current package. See [the serverless test guide](README.md) for current results.

## Policy and compatibility

The reference is `6145e82`. It selects the transfer mode when the receiver accepts the offer. The new peers also negotiate `adaptive`. If either endpoint lacks that capability, the initial mode stays fixed. The public calls and integrity check are unchanged. Each decision belongs to one transfer and is discarded on exit.

- A 256 KiB serial range taking 350–1999 ms triggers a small request for the receiver's current offset. An acknowledgement taking at least 90 ms selects up to sixteen outstanding 4 KiB parts for the next range. The sample avoids treating slow storage alone as high round-trip latency. After a short sample the next two serial ranges skip sampling.
- At 2000 ms or more for 256 KiB (128 KiB/s or less), stay serial. Adding concurrency when a link is already throughput-limited did not consistently help. This is a conservative heuristic. The measured duration includes sink work. It does not identify packet loss directly.
- After at least sixteen part replies below 40 ms in a range, drain remaining acknowledgements and go back to serial. Checking different entry and exit thresholds limits rapid switching. If the receiver or runtime stays busy, switching back can take longer. No mode change occurs with 16 KiB or less left.
- The receiver allows changes only at 256 KiB boundaries relative to the accepted prefix, with no pending writes or waiting offsets. A lost sample can add delay. An invalid acknowledgement or expired request interrupts the transfer, using the existing explicit retry contract.

## Stress inventory and checks performed

| Scenario | What the test checks |
|---|---|
| Latency step and recovery | One 2 MiB file, one clean range, four at 60 ms, three clean. Record mode, time, RPC latency and RTP counters. |
| Loss and recovery | One 1.75 MiB file, one clean range, three at 5% and 50 ms, three clean. Verify all bytes, order and publication. |
| Repeated changes | Two 70 ms excursions interleaved with clean ranges in one 2.25 MiB transfer. |
| Short RTT with loss | Three ranges at 1% and 25 ms between clean phases. Check whether sampling causes unnecessary switches. |
| Loss on a delayed link | Begin at 60 ms, introduce 5% loss, restore the delayed link, then remove the delay. Compare sixteen requests to a trial with a reduced window. |
| Bidirectional outage | Both browsers write slowly and send at the same time. Drop all traffic for 300, 1800 and 3500 ms after a short 100 ms settling interval. A 150 ms echo expires as indeterminate. Both files must finish exactly once, followed by two successful echoes. |
| Independent cancellation | In 15 rounds, block one write, cancel it, finish the reverse upload, release the stale write and verify a one-byte retry. |
| Slot saturation | Hold four source reads. Refuse a fifth sender and receiver, drop one peer and reuse its slot. Close with the other reads pending. |
| Storage fault sweep | Fail each of 128 consecutive 4 KiB write positions across two ranges. Require one abort and one successful new transfer per fault. |
| Transition races | With a simulated clock, cover a 173-byte resume prefix, slow storage, the throughput guard, old capability negotiation, cancellation and incorrect replies during a sample. Reject switches past queued or active writes and inside a range. |
| Mixed builds | Chromium pages on the reference and new build exchanged echoes and files of 0, 1, 4096 and 1048577 bytes in both directions with 60 ms configured delay. |

## Reproduce

Use the locked dependencies and the static browser fixture. Loopback mapping is specific to tests sharing one host.

```sh
npm ci
npx playwright install --with-deps chromium firefox webkit
PEER_NETWORK_STRESS=1 npm test
PEER_NETWORK_STRESS=1 npm run test:browser -- tests/contention.spec.mjs
PEER_NETWORK_VARIABLE=loss,delay,short,wave,burst REPEATS=3 npm run test:browser -- tests/variable.spec.mjs
for ENGINE in firefox webkit; do
  ENGINE=$ENGINE PEER_NETWORK_VARIABLE=delay,loss REPEATS=2 npm run test:browser -- tests/variable.spec.mjs
done
```

The extended CI job includes one pair each for delay and loss. There is no speed threshold in CI. The test checks delivery and the window bound. The deterministic unit tests check transitions.

## Method

The initial baseline ran on the original checkout. For paired comparisons, the test suppresses just the adaptive capability on the reference transfers. This preserves the initial round-trip decision, including initial pipelining on a delayed link. The two paths alternate on one connection and reverse order each round. Each file spans all phases. The sender changes Chromium's DevTools rule after acknowledged ranges via the progress callback. The bidirectional blackout test instead changes the link while data is in flight.

Every LINK line includes total milliseconds, individual range times, the observed peak number of parts in flight, sample requests and individual echo times attributed to their starting range. The measured total includes offer, final publication and test driver overhead. Range times omit the time to change the network rule. Echo p95 uses nearest rank within each file. Synthetic RTP audio ran alongside the transfers. Audio packet counters confirm impairment and do not estimate data-channel loss or audible quality.

These are small, stochastic Linux-host experiments with Chromium 161 as sender and Chromium 161, Firefox 162 or Playwright WebKit 27.2 as receiver. Several runs shared CPU time with other browser tests. Tests did not use physical devices.

## Screening decisions

The first switching prototype had no throughput guard. During the 5% / 50 ms excursion, median Chromium times rose from 12.44 to 14.31 seconds, Firefox from 13.14 to 14.37 and WebKit from 12.42 to 12.72. This motivated the conservative upper bound. At 60 ms without loss it reduced median completion times by about 30% in all three pairs.

Another trial halved the window to eight parts after a range took over two seconds and reopened it on faster completion. Across three Chromium pairs per profile the 5% / 50 ms median increased from 12.79 to 14.36 seconds and the delayed loss burst from 13.90 to 15.32 seconds. The reduced window was discarded. The retained change switches between the original two modes.

## Retained policy

Each cell gives a median in milliseconds. The reference column uses the fixed initial choice. RPC columns are medians of file-level echo p95s. The two paths reversed order on successive rounds. A pair consists of two separate transfers. The same loss percentage does not reproduce the same lost packets.

| Excursion | Receiver | Pairs | Fixed file | Adaptive file | Fixed RPC | Adaptive RPC |
|---|---|---:|---:|---:|---:|---:|
| 60 ms | Chromium | 3 | 4434 | 3660 | 629 | 593 |
| 60 ms | Firefox | 2 | 4661.5 | 4249.5 | 658 | 215.5 |
| 60 ms | WebKit | 2 | 4424.5 | 2930.5 | 611.5 | 338.5 |
| Twice at 70 ms | Chromium | 3 | 6018 | 5493 | 859 | 826 |
| 1% / 25 ms | Chromium | 3 | 3591 | 3467 | 650 | 644 |
| 5% / 50 ms | Chromium | 3 | 12675 | 14471 | 2559 | 2962 |
| 5% / 50 ms | Firefox | 2 | 12185.5 | 12553.5 | 2523.5 | 2521.5 |
| 5% / 50 ms | WebKit | 2 | 11347.5 | 14185.5 | 2330 | 3130.5 |

All seven adaptive files on the 60 ms step entered the pipeline. Six returned to serial before completion. In one Firefox run acknowledgements remained slow through the end. Five of six 70 ms excursions triggered a switch. On the 1% profile the sender sampled once per transfer and remained serial. On the 5% profile all seven adaptive transfers stayed serial without even a sample. Their measured medians were worse despite identical chunk scheduling. This comparison shows considerable variance and no demonstrated benefit under heavy loss. Keep the high-latency improvement and avoid inferring that the heuristic can diagnose loss.
