# Requalification after the LAN migration

Start at b776176 on Linux x64 with four CPU cores and Node 24.22.3. A clean checkout passed build, lint, type checks, packaging, releases, 53 unit tests (one virtual stream opt-in) and 30 browser tests (13 optional tests skipped). See [issue #5](https://github.com/hydra-mesh/peer-network/issues/5) for measured results and the exact revision under test. Timing numbers on this machine include local scheduling delays.

## Test matrix

| Risk and method | Pass condition | Evidence and reproduction |
|---|---|---|
| Input properties, malformed JS, boundaries | Every invalid case returns a typed error and the next valid operation works | `PEER_FUZZ_SEED=65535 PEER_FUZZ_CASES=30000 node --test tests/unit/invalid.test.mjs`, repeat with 0 and 4294967295. Each iteration generates two calls. |
| Model, race, stale callbacks, cancellation | Rejoining leaves expected membership and old unsubscribe functions cannot remove later registrations | [Churn](churn.md), `node --test tests/unit/churn.test.mjs`. Four new subscription cases failed on the baseline. |
| Fault injection, failover, deadlines | Timeout at 10 s, no late description applied. Retry on a fresh pair with a single active track | Three tests failed on the baseline in `tests/unit/audio-turn.test.mjs`. [Browser reproduction](../tests/pressure.spec.mjs) forces createOffer failure. |
| Backpressure and responsiveness | Full local channel returns busy without executing anything. A retry executes once | Baseline gave indeterminate in the new churn test. The browser pressure test counts completed, refused and duplicate calls. |
| Crash consistency and idempotency | Interrupted staging never publishes. A lost final response can leave the destination committed once | [Transfer phases](phases.md), `npm run test:native` for process exit. Storage durability belongs to the application's sink. |
| Deterministic simulation, combinatorial stress | Exact bytes and order through shared queues, changing MTU, loss, reordering and restoration | [Simulation](impairment.md) and [range experiments](ranges.md) |
| Metamorphic and differential tests | Changing chunk size and scheduler preserves the file. Audio source indices match delivered indices plus explicit drops | [PCM matrix](audio-qa.md), [transfer comparisons](ranges.md) |
| Convergence and lifecycle | Exact identities after splits, no stale streams after re-pair, no duplicate execution | [Browser matrix and debugger suspension](../tests/README.md) |
| Contract, mutations, upgrade and rollback | Both consumers install. Each deliberate defect fails its intended assertion. Old and new clients exchange verified data across swaps | `npm run test:consumer`, [mutation and rolling tests](mutations.md) |
| Cross-browser, accessibility, visual reflow | Keyboard pairing and text enlargement without clipped controls. Check missing device APIs before retry | [Platform checks](platform.md). Geometry checks cannot establish screen reader usability. |
| Resource leaks, load, spike, stress, soak, flakiness | No unaccounted operations. Repeated closes drain queues and release connections. Report failures before retrying | Commands below, [limits](group-load.md) and [measurement caveats](BENCHMARK-REPORT.md) |

The earlier [failed demo run](https://github.com/hydra-mesh/peer-network/actions/runs/52117268807) timed out waiting for the tone control during re-pairing. The stale answer regression remains in the suite. Related failure patterns include [RPC stalls on degraded links](https://github.com/livekit/client-sdk-js/issues/1937), [events held during reconnection](https://github.com/livekit/client-sdk-js/issues/2183) and [duplicate track publication](https://github.com/livekit/client-sdk-js/issues/507). The local tests require a new RPC after a blackout, usable membership after re-entry and one attached sender after duplicate publication. They do not exercise LiveKit.

## Reproduce

Run from the root after `npm ci`, `npm run demo:build` and `npx playwright install --with-deps chromium firefox webkit`. Use a full checkout for rolling compatibility. Keep benchmarks serial on the same host.

```sh
PEER_NETWORK_STRESS=1 PEER_SIMULATE_8GIB=1 npm test
PEER_NETWORK_FULL_STREAM=1 node --max-old-space-size=256 --test --test-name-pattern='stream 8 GiB' tests/unit/phases.test.mjs
node --test tests/impairment.mjs
node tests/mutations.mjs
node tests/upgrade.mjs
PEER_NETWORK_STRESS=1 npm run test:browser -- tests/pressure.spec.mjs --repeat-each=3
PEER_NETWORK_STRESS=1 PEER_NETWORK_RESUME=1 PEER_NETWORK_DEADLINES=1 npm run test:browser
PEER_NETWORK_GROUP_LOAD=4,8 npm run test:browser -- tests/group-load.spec.mjs
PEER_NETWORK_SIZES=2,4,6,8,12,16 npm run test:scale -- --timeout=200000
PEER_NETWORK_TEST_1GIB=1 npm run test:browser -- -g 'optional 1 GiB'
```

The 8 GiB stream uses two transfer state machines in one Node process. It varies content by range, checks every byte, computes two real digests and limits sampled process RSS to 512 MiB. Only a source block and a reference block are retained by the fixture. The 1 GiB case uses actual Chromium data channels.

The spike workload holds each RPC handler for 20 ms. After four warm-up batches, run 20 batches of four requests, one batch of 400, ten batches of four, three batches each from 8 to 1024 doubling each time, then 20 recovery batches of four. Record successful requests/s, nearest-rank p95, local peak reserved bytes and the first completed batch after each transition. The queue must drain after every batch. Each of the four requests in the first recovery batch must complete within its five-second deadline. Reject unaccounted calls, duplicate effects and any refusal at or below 16 in flight. Local admission stops at 64 actions. Up to 16 concurrent handlers may execute remotely. A 16-link endpoint ceiling includes pending links. These bounds cannot predict performance on a home LAN.

## Endurance

Use [the staged plan](testing.md) with one explicitly approved stage at a time. Set `PEER_NETWORK_ENDURANCE=1 STAGE_MINUTES=15 MIB=1 node benchmarks/run.mjs > stage15.jsonl`. Run `node benchmarks/trends.mjs stage15.jsonl 15` and review drift before repeating with 60. The script compares equal elapsed thirds after warm-up using the median of endpoint p95 values, post-collection heaps and listener counts. The run fails on missing inbound RTP, incomplete delivery, queue residue, live receiver tracks after shutdown or any page error. The previous asynchronous wait could accept an unresolved promise. Polling packet counts explicitly prevents zero packets being counted as readiness. Physical trials remain [separate](../tests/README.md#physical-devices--untested).

## Additional reproductions

```sh
PEER_NETWORK_CHURN_1000=1 node --test --test-name-pattern='1000 simulated' tests/unit/churn.test.mjs
PEER_NETWORK_TRACK_CYCLES=30 npm run test:browser -- -g 'simultaneous live track'
PEER_NETWORK_GROUP_LOAD=4 npm run test:browser -- tests/group-load.spec.mjs --repeat-each=4
```

The first command keeps one endpoint alive across 1,000 fresh peer IDs. Each pair sends an RPC and a two-byte checked file, then verifies one publication, a joined and left event, zero reserved bytes and closed connections. This is a functional regression with simulated WebRTC. The fixture retains edge objects for assertions, so do not use its heap to assess leaks.

In a four-browser run, one of two survivors still reported a live unmuted receiver 25 seconds after simultaneous removal. Four fresh runs passed, as did 30 two-browser cycles. The original observation lacked per-track diagnostic state. The updated assertion reports whether the owner disappeared or still has a transceiver and an outstanding negotiation. It retains the same mute or end requirement. Keep the initial failure visible until reproduced and explained.

The first 1 GiB browser trial was terminated by the harness at 240 seconds. The diagnostic version reports verified receiver offsets every 30 seconds. It allows up to 600 seconds for the entire browser test, leaving the library's per-operation timeouts unchanged. Plain indexed loops generate and check the same deterministic byte sequence with fewer callback invocations. Compare completion time against the original budget separately. No production transport speedup is implied.

The repeat verified the 1 GiB file in 164.94 seconds (6.21 MiB/s). It completed inside the original four-minute test budget. The simulated re-entry run passed 1,000 cycles. The stress workflow repeats that simulation. Neither figure counts as physical Wi-Fi qualification.

## Agreed production acceptance criteria

These are release targets. Passing a container benchmark alone does not establish support.

| Scope | Required evidence |
| --- | --- |
| 8 participants | Full functionality at once, including fresh pairing, introductions, all-to-all messaging, RPC, verified transfers, simultaneous audio, departure and re-entry |
| 12 participants | Scale exercise with per-peer counts, convergence and failures reported separately |
| 1,000 recovery cycles | Verify fresh traffic after every return. Distinguish simulated, browser and physical cycles |
| Integrity and cleanup | No lost acknowledged data, no stale connections after departure or shutdown |
| Normal home Wi-Fi | RPC round trip p95 strictly below 100 ms and acoustic end-to-end delay p95 strictly below 200 ms |

Use three distinct home networks, three independent ten-minute sessions on each and at least 1,000 observations of each measured quantity per profile per network. Report each network separately. Keep ordinary foreground use apart from induced loss, Wi-Fi interruptions and CPU stress. For the normal profile, use the same local access point, no client isolation, no deliberate impairment and the supported workload. Record actual load, band, distance and ambient noise. Repeat pairing after assets have loaded with the internet uplink disconnected. Mark missing profiles as untested.

Measure RPC from submission to verified reply on the originating device. Record timeout and failure counts alongside successful samples. For audible delay, capture the source impulse and the remote speaker in the same recording with a common clock, distinguish their channels, record placement and sample rate and measure corresponding onset differences. Avoid feedback and count unmatched signals. PCM arrival gaps and RTC packet counters cannot substitute for speaker output. Use nearest rank (sorted sample number ceil(0.95 × n)). Retain raw durations without peer identities or room recordings. Never pool networks to hide an outlier.

Follow the [device procedure](../tests/README.md#physical-devices--untested) with each pairing method. For every run, record the commit, session, profile, access point, uplink, participant count, device models, OS and browser builds, RPC and acoustic sample counts, p95 values, failures, confirmed bytes, observed peer lists and active receivers before, during and after interruption. Note whether new pairing was necessary and whether sound stopped after removal. Keep simulation and physical reports separate.

## Delayed audio removal

```sh
PEER_NETWORK_DELAY_STOP=1 PEER_NETWORK_GROUP_CYCLES=6 PEER_NETWORK_GROUP_LOAD=4 npm run test:browser -- tests/group-load.spec.mjs
```

This is also part of the manual stress workflow. Two members leave. The two remaining browsers delay traffic by 100 or 25 ms before stopping their live tracks together. One main thread stalls for 150 ms in four of six cycles. Restore the normal path during removal. Inspect the event order, transceiver directions, sender tracks and negotiation state. Require muted or ended receivers and no increase in inbound audio packets for 300 ms before rejoining and verifying traffic. The first six delayed cycles yielded 12 mute events and 12 track removals with no later unmute observed. The earlier 25-second failure did not recur in those or 13 ordinary cycles.

The demo had a separate reproducible issue. If the sender stopped sharing without leaving, the receiver kept the player and its stream attached. The built demo test now checks three publish/stop cycles on the same connection. Remote track removal or end releases the player. A temporary mute alone does not. This UI fix does not explain the earlier WebRTC receiver observation.
