# Transfer scheduling comparison

Run on a quiet machine with Node 24. Install dependencies and build before starting.

```sh
npm run build
node benchmarks/ranges.mjs --smoke
node benchmarks/ranges.mjs > ranges.jsonl
```

[The benchmark](../benchmarks/ranges.mjs) loads both transfer state machines from temporary copies of the compiled module. The copies use a logical clock and matched settings. Changes to chunk boundaries or part sizes in only one peer would break compatibility. No package files change. Every arm retains independent incremental SHA-256 verification at both ends. Two simultaneous 2 MiB files have different contents. Each sink must observe every byte at the correct offset and exactly one successful publication. Every acknowledgement must return before the transfer completes.

## Controls

| Arm | Change from the package |
| --- | --- |
| adaptive | Shipped scheduling policy |
| serial | Disable adaptation and force one range at a time |
| pipeline | Disable adaptation and force 16 outstanding 4 KiB parts at most |
| range64 | Reduce 256 KiB source ranges to 64 KiB |
| part8 | Increase 4 KiB parts to 8 KiB |
| window8 / window32 | Limit the part window to 8 or 32 |
| views | Use a view for each part until the transport takes its synchronous snapshot |
| native | Use Node's incremental SHA-256 implementation in place of the package's JS dependency |
| balanced | Combine 8 KiB parts with an eight-part window, preserving the default 64 KiB part budget |
| combined | Apply views and native hashing to balanced |

The source arrays stay immutable. Every transport submission snapshots the bytes, including in the views arm. A view would risk corruption if a deferred transport retained a mutable source after another read. Native hashing applies only to Node. CPU measurements for views and native include the rest of the harness.

## Controlled traffic

The fixture replaces the request transport with one shared FIFO queue. The simulated round trip includes 128 bytes of per-request overhead. A submission after a slower request cannot overtake its acknowledgement. Each stream starts with 24,000 bytes/ms serialization capacity and 8 ms base round trip. Requests in the interval [256 KiB, 1280 KiB) of each file use 1,500 bytes/ms and 190 ms instead, then return to the original settings. The interval is based on source offsets to keep the changed region identical across all variants. This does not model changing conditions on a common wall clock.

In the second profile a deterministic 5% selection of 4 KiB regions in the slow interval adds 25 ms of recovery cost per hit to the shared queue. The same offsets incur stalls across variants. These penalties approximate delayed reliable delivery. They do not measure SCTP loss. Use [the packet replay test](impairment.md) for lower-level scheduling and [Chromium runs](BENCHMARK-REPORT.md) for browser evidence.

## Reading the results

Smoke mode checks all 11 arms with the recovery profile and seed 413. A full run logs 66 JSON lines from both profiles and seeds 413, 717 and 1447, reversing and rotating arm order. Seeds affect only recovery stalls. Without stalls, repeated virtual schedules should match. Each line contains two rows in submission order.

- `done` reports virtual completion time in ms. `finishSkewMs` is the difference between the two completion times. Compare both the later finish and the skew to detect a speedup that favors one sender.
- `serial`, `parts` and `stalls` count range submissions, windowed submissions and recovery events. The 64 KiB range may stay below the slow-range threshold, so check whether adaptation actually occurred.
- `peakBytes` counts submitted payload bytes awaiting acknowledgement per sender. This excludes source memory, pending snapshots, JavaScript objects and headers.
- `cpuMs` reports process user plus system CPU for the two transfers, including event dispatch, hashing, copying and byte assertions. CPU never advances the simulated link. Compare medians and repeat on the same host before drawing conclusions.

No fixture result alone justifies changing the package wire format, queue limit or hashing dependency. The test models a shared bottleneck and estimates scheduling effects. Real application backpressure, browser-specific hashing performance and disk delays require separate checks.
