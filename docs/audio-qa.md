# PCM scheduling under simultaneous file and RPC load

Run on a quiet machine with Node 24, the locked dependencies and Playwright Chromium installed. Use separate invocations to avoid overlapping CPU loads.

```sh
npm ci
npm run build
npx playwright install --with-deps chromium
LOSS=0 LATENCY=0 KIB=512 ROUNDS=2 node benchmarks/audio.mjs > control.jsonl
LOSS=1 LATENCY=25 KIB=512 ROUNDS=2 node benchmarks/audio.mjs > impaired.jsonl
```

One JSON line represents one case and round. The second round reverses the order. Set `CASES=shared,priority` to select cases. A failed assertion terminates the benchmark. Preserve stderr and count failed trials. Chromium emulation requests loss in percent and latency in milliseconds on the sender in the mixed phase. The packet sequence is stochastic. The scheduling plan, frame bytes and file contents are deterministic.

## Workload

Two Chromium processes on the same host run fresh pages per case. The sender and receiver exchange URL fragments over the test driver. All traffic then uses WebRTC. Each trial has three consecutive phases on one connection.

1. Send ten PCM frames without extra load. Verify a reverse echo.
2. Offer sixty 20 ms frames, start a verified file and issue four echo requests per burst at frames 0, 20 and 40. The synthetic source models a 130 ms application stall at frame 20 and retains scheduled capture timestamps when dispatch resumes. The RPC caller yields for 3 ms after each submission. Bursts can consequently delay frames queued at the same dispatch. The file proceeds independently. The phase finishes after the file, all echoes and all submitted PCM frames arrive.
3. Clear network impairment. Send fifteen further frames and verify a reverse echo. Close both endpoints and require zero connections and data channels.

The script checks every frame's timestamp, payload, order, sample rate, channel count and length. Every offered index must be sent exactly once or explicitly dropped by the caller. It checks all twelve echo results and receiver file publication. The 12-second RPC deadline remains active during impairment. The recovery phase measures service after the backlog drains. See the [separate interruption tests](../tests/README.md) for loss of the peer itself.

## Variants

| Case | Difference from shared |
| --- | --- |
| shared | Submit every frame after the coincident RPC burst on the shipped transport. |
| priority | Submit ready PCM frames before starting the coincident burst. |
| bounded | Keep only the newest three queued frames per dispatch. |
| fresh | Skip frames already over 60 ms old before submission. |
| combined | Apply priority, the queue limit and the age cutoff together. |
| file | Move files to their own reliable ordered channel. |
| pcm | Move PCM to its own reliable ordered channel. |

Scheduling changes apply only to the caller during the mixed phase. They cannot retract a frame already submitted. Channel experiments use [temporary matched bundles](../benchmarks/layout.mjs) at both ends. They share SCTP congestion control and are excluded from the package.

## Interpretation

- Timing arrays report nearest-rank p50, p95 and p99 in milliseconds. Each phase uses a short sample. Include variation across rounds.
- `ageMs` runs from scheduled capture until the receive callback. `deliveryMs` starts just before submission. Both use the same host's browser performance time origins. Timer precision and process scheduling affect short delays. These measurements exclude microphones, speakers and RTP playout.
- `gapMs` is the interval between consecutive arrivals. `jitterMs` is the absolute difference between that interval and the corresponding capture interval. An application drop lengthens the capture interval.
- `buffers` replays each trace against fixed 40, 100 and 200 ms playout deadlines. `late` counts delivered frames missing their deadline. `missed` also counts frames discarded before submission. `longestMs` gives the longest consecutive missing span at playout. This model assumes silence for a missed slot. It does not simulate device clocks, time stretching or concealment. Compare missed slots before interpreting lower latency among surviving frames.
- `highWater` counts retained PCM frames at a dispatch, excluding browser and network buffers. `rpcMs` includes the caller's pacing since the start of each burst. File goodput includes source generation, verification and acknowledgement. `cpuMs` estimates sender and receiver Chromium process CPU time from phase start through receipt, excluding exited processes and reverse checks.
- A timing change alone cannot justify a transport change. Check recovery, missed slots, long gaps, RPC tails and file throughput together, then repeat under the relevant browser and device conditions.
