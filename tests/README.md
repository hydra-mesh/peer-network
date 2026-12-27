# Testing serverless pairing and recovery

## Public contract

Each process imports `connect` from `@hydra-mesh/peer-network`. A creates an invitation, B accepts it and A accepts B's answer. The fixture copies these strings using Playwright or child-process IPC. For a group of N participants it supplies only N−1 links. The other links must appear through in-band introductions.

A transient `reconnecting` can clear on the same connection. Presence can lag a silent loss until the heartbeat or ICE detects it. A third connected peer can introduce two disconnected peers. After losing every path, exchange fresh pairing strings. Re-pairing two surviving rooms preserves IDs and may emit `reconnected`. Calling `connect()` again creates a fresh identity. Use the new ID for targeted operations and publish tracks again. No messages are replayed.

| Fault or input | Assertions |
| --- | --- |
| Close data channels during an 8 MiB send and a running RPC | A reports `transfer-interrupted` and `indeterminate`. B aborts one partial sink and its handler signal fires. Both see zero peers on departure. Neither has an open connection or channel. |
| B explicitly leaves and returns twice | A observes each departure. Sending to the departed ID fails with `disconnected`. The new rooms see each other as `joined` after pairing. |
| Exchange before loss and after each return | Each direction gets one numbered message, one echo response, a verified 300,000-byte file, a 640-byte PCM frame and one live unmuted remote track. Old receiver tracks end. Reuse a live source, invoke the old unsubscribe, attempt duplicate publication and count one attached sender. |
| Drop one edge in a triangle | After three cuts during stalled writes and RPC, the other route still works, the broken edge heals without a new invitation and a new file can be sent while the old write remains blocked. |
| Split six browsers | Each subgroup still works independently. Reunite via one, two or three bridges. Verify exact peer IDs and counts of open connections. |
| Simulate a paused tab | CDP halts JavaScript for 9.4 s. A synthetic freeze/resume notification preserves the link. A silent pause requires re-pairing. This is a controlled suspension, not a physical sleep test. |
| Kill a CLI process during an accepted RPC | The browser request settles within the 2 s deadline plus 3 s scheduling tolerance. Wait for removal, start a new process and check fresh delivery under its new ID. |

### Uncertain RPC execution

A call can return `indeterminate` after the handler has already applied a side effect. Deadlines, cancellation and reconnection cannot undo that action. The library does not automatically retry. Query the resulting state or use an application operation ID with deduplication before retrying a non-idempotent request. The [RPC tests](rpc.spec.mjs) deliberately cut the connection between execution and response, reconnect the same rooms, then query the execution count. They also check nested requests, replay a complete successful reply and delay a rejection until another request is in flight.

## Run locally

Use Node 22+ and Git. From the repository root run the following in a POSIX shell.

```sh
npm ci
npx playwright install --with-deps chromium firefox webkit
npm test
npm run demo:build
npm run test:browser
npm run test:native
npm run test:browser -- -g 'repeated channel' --repeat-each=3
PEER_NETWORK_STRESS=1 npm run test:browser -- tests/topology.spec.mjs
PEER_NETWORK_SIZES=2,4,6,8,12,16 npm run test:scale
```

The HTTP fixture serves a static Vite production build on loopback. Browser tests reject external HTTP requests and WebSockets and check that the injected WebRTC constructor gets no ICE servers. The Node fixture also checks the explicit opt-out from werift's default STUN service. These are checks on application behaviour, not a packet capture of every browser background service.

Chromium and Firefox use explicit host-address preferences. Playwright WebKit grants virtual microphone access, briefly opens a synthetic device and stops its tracks to make local candidates available. The optional `PEER_NETWORK_LOOPBACK_ICE=1` replaces remote .local addresses with loopback inside the test constructor only. Use this override exclusively on one host. It cannot provide missing candidates or validate real mDNS.

See [stress and fault injection](STRESS.md), [loss and resume](NETWORK.md) and [mid-file changes](VARIABLE.md) for optional network runs. The benchmark-only comparisons can disable transfer policy negotiation to exercise their reference modes. Normal tests use the package's public API.

## Automated results

Linux x64, Node 24.22.3, Playwright 1.66.1, Chromium 161.0.8219.4, Firefox 162.0.1 and WebKit 27.2. The following cases passed locally without the loopback ICE override.

- Chromium paired with each of Chromium, Firefox and WebKit for three interruptions per pairing. The three-engine mesh transferred 4 MiB bidirectionally with 240 PCM frame deliveries and 25 echo samples. The test also checks an active audio track. Firefox uses a virtual capture device in the recovery test. Other senders use Web Audio.
- Three Node processes formed a mesh using werift 0.29.4. One Chromium and two Node processes exchanged files and RPC in both directions. The browser also recovered after two explicit departures and a process kill. This covers PCM in Node, while live RTP track publication is a browser test.
- Chromium groups of 2, 4, 6, 8, 12 and 16 participants exchanged all-to-all broadcasts and RPCs. The 8, 12 and 16 runs built 28, 66 and 120 links respectively and completed 56, 132 and 240 directed RPCs. They also checked shutdown. The elapsed time for complete mesh formation was approximately 2.94, 4.96 and 5.49 s in those three runs. These are single-host observations under concurrent load. RPC timings in this test include Playwright control overhead.

The topology suite also includes a seeded state machine that checks membership, stale answers, cancellation and closed resources after each transition. Use `PEER_NETWORK_STRESS=1 PEER_NETWORK_SEED=12648430 npm run test:browser -- -g 'seeded pairing'` to reproduce the 32-step sequence. The Playwright step identifies the failing prefix and endpoint. The suspension test separately used the loopback override.

### Optional browser privacy comparison

```sh
node tests/compatibility.mjs
PEER_NETWORK_VIRTUAL_MIC=1 node tests/compatibility.mjs
```

The optional probe runs two headless processes at a time. Playwright Chromium 161 sends the invitation. There are no test ICE flags or address substitutions. The first run uses the automation profiles' defaults. The second explicitly opens and stops a virtual microphone on each side before pairing. Browser settings and simulated devices can affect candidate availability. Each success requires mutual presence and an RPC in both directions.

| Receiver | Default | With virtual microphone |
| --- | --- | --- |
| Playwright Chromium 161.0.8219.4 | Connected | Connected |
| Playwright Firefox 162.0.1 | Connected | Connected |
| Playwright WebKit 27.2 | No mutual presence within 10 s after answer | Connected |
| System Chromium 156.0.8078.79 | `unsupported` on accept | `unsupported` on accept |

These are single observations on one Linux host. The 10 s observation window is shorter than the package pairing expiry. A timeout does not establish a permanent failure. The system browser returned an error during invitation acceptance in both runs. Do not automatically request microphone access to work around connectivity problems.

The script reports missing system Chromium as `not-installed` and honours `PEER_NETWORK_CHROMIUM` for alternative executable paths. Inspect the JSON outcomes. Expected unsupported or incomplete pairings are reported separately from unexpected exceptions, which fail the process.

### Impairment experiments

Chromium DevTools applied one global WebRTC condition at the sender during an active audio track. At each step the test sent 20 echoes and verified a 262,145-byte file. A final total blackout expired a 500 ms RPC as `indeterminate`. Another echo and transfer completed after restoration.

| Configured loss and latency | RTP received / lost | Echo p95 (ms) | File (ms) |
| --- | ---: | ---: | ---: |
| 0%, 0 ms | 148 / 0 | 51 | 297 |
| 1%, 10 ms | 272 / 4 | 676 | 2,401 |
| 5%, 25 ms | 389 / 12 | 500 | 4,520 |
| Restored | 192 / 0 | 94 | 265 |

The RTP counters confirm impairment of the audio path. They do not measure SCTP packet loss. A separate mixed test interrupted simultaneous transfers for 300, 1,800 and 3,500 ms while storage was slow. Each in-flight request exceeded its 150 ms deadline and both files completed after recovery.

For the variable-network test a Chromium sender changed the conditions mid-file and restored them before the end. The fixed mode made a decision at startup, while the adaptive mode could revise that decision. Both used the same import and in-band negotiation. The timings are milliseconds to verification.

| Receiver | 60 ms delay, fixed / adaptive | 5% loss + 50 ms, fixed / adaptive |
| --- | ---: | ---: |
| Chromium | 7,277 / 5,246 | 20,536 / 15,060 |
| Firefox | 3,632 / 11,420 | 39,676 / 21,869 |
| WebKit | 15,720 / 14,509 | 17,900 / 23,983 |

These are single observations per mode while unrelated work also ran on the host. The initial sampling decision could change with machine load. For example, both Chromium loss runs stayed serial, so their apparent difference cannot be attributed to an adaptive switch. The comparison establishes verified delivery under variable conditions. More isolated repetitions are needed before tuning thresholds.

```sh
PEER_NETWORK_STRESS=1 npm run test:browser -- -g 'under packet loss|simultaneous uploads'
for ENGINE in chromium firefox webkit; do
  ENGINE=$ENGINE PEER_NETWORK_VARIABLE=delay,loss REPEATS=1 npm run test:browser -- tests/variable.spec.mjs
done
```

## Optional longer runs

Run only when scheduled for explicit endurance or large-file qualification.

```sh
PEER_NETWORK_ENDURANCE=1 npm run test:browser -- -g endurance
PEER_NETWORK_TEST_1GIB=1 npm run test:browser -- -g 'optional 1 GiB'
```

Two independent Chromium processes run one warm-up and 100 measured departures. B leaves while A's source read is pending. After re-pairing A retries a 262145-byte file before releasing the old reader. Each round checks one verified receipt, 25 batches of eight parallel echoes and zero reserved application bytes after drain. Rejoin time includes pairing and Playwright polling. This short cycle test does not qualify the package for a day-long session.

## Physical devices — untested

Open the [HTTPS demo](https://hydra-mesh.github.io/peer-network/) after deployment or serve the built demo over trusted HTTPS. Keep both devices on the same Wi-Fi and the pages in the foreground.

1. On A create an invitation. Open or paste the invitation on B. Return B's answer to A and complete pairing. Exchange numbered messages and an echo in both directions.
2. Share a test tone and start a synthetic transfer. Disable B's Wi-Fi and cellular data during progress. Note both peer lists, sound and transfer status. Wait for confirmed departure. No partial file should become available to save.
3. Restore Wi-Fi and exchange fresh pairing strings. Repeat the messages, restart the transfer and publish audio again. Stop playback and check for silence. Swap roles and repeat twice.
4. Repeat with the router's internet uplink disconnected after loading the assets. Record physical devices, OS, browser, network and events separately from automation. If pairing fails, check host candidates, mDNS reachability and wireless client isolation.
