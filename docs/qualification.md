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
