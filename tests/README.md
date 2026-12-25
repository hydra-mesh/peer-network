# Reproducing room recovery

See [stress and fault injection](STRESS.md) for generated inputs, saturation and loss tests.

## What counts as recovery

Start from the [public contract](../README.md#join-a-room). Discovery is best effort. A peer can remain listed while ICE detects loss. A transient `reconnecting` can clear on the same connection. After `left`, wait for a connected peer and use its current ID. A recent returning ID can produce `reconnected` even though its connection is new. Await `leave()` before opening another endpoint in the same runtime.

| Fault or input | What to check on both sides |
| --- | --- |
| Close B's data channel during an 8 MiB send and a running RPC | A reports `transfer-interrupted` and `indeterminate`. B aborts one partial sink and its handler signal fires. Both see zero peers on `left`, then one on `reconnected`. |
| B explicitly leaves and joins twice | B's closed room is empty. The new room sees A as `joined`. A sees departure and return. A targeted send to an absent ID fails with `disconnected`. |
| Exchange before loss and after each return | Each direction gets one numbered message, one echo response, a verified 300,000-byte file, a 640-byte PCM frame and one live unmuted remote track. Old receiver tracks end. Reuse a live source, invoke the old unsubscribe, attempt duplicate publication and count one attached sender. |
| Kill a CLI process during an accepted RPC | The browser request settles within the 2 s deadline plus 3 s scheduling tolerance. Presence can lag. Wait for removal, start a new process and check fresh delivery under its new ID. |
| Cancel discovery, stall a file read, delay or reject sink publication | Reopen the room, check relay subscription count and local callback retention, retry immediately and observe only one publication outcome. |

## Run locally

Use Node 22+ and Git. From the repository root run the [development commands](../README.md#develop-and-verify). For the full local CI browser fixture use `PEER_NETWORK_LOOPBACK_ICE=1 npm run test:browser`. The following commands isolate recovery checks after installation, build and browser setup.

```sh
node --test tests/unit/lifecycle.test.mjs
PEER_NETWORK_LOOPBACK_ICE=1 npm run test:browser -- -g 'repeated channel' --repeat-each=3
node --test --test-name-pattern 'Chromium recovers' tests/native.test.mjs
PEER_NETWORK_ENDURANCE=1 PEER_NETWORK_LOOPBACK_ICE=1 npm run test:browser -- -g endurance
PEER_NETWORK_TEST_1GIB=1 npm run test:browser -- -g 'optional 1 GiB'
```

The CI workflow runs the short tests on PRs. In Actions → CI → Run workflow, enable **Include recovery endurance and the 1 GiB transfer** for the long tests. Read the browser step log for timings and the native jobs for process events. Each command propagates its exit code. The separate Pages workflow deploys the demo from main.

## Local review results

Baseline `1be9574`, Debian 13 x64, AMD EPYC 9V74 (5 visible CPUs, quota 4), Node 24.22.3, Playwright 1.66.1, Trystero 0.27.0, local WebSocket relay. Clean install, build, typecheck, lint, demo build and typecheck, 5 unit, 5 default browser and 2 native tests passed with the CI loopback fixture. The unmodified three-engine mesh timed out on the Firefox/WebKit leg without loopback mDNS mapping. This host also needed WebKit shared libraries. Install with `npx playwright install --with-deps chromium firefox webkit` on a supported host. The README Git install and fresh JS and strict TS Vite projects exchanged an echo in Chromium. The consumer test uses the local Git HEAD by default. Set `PEER_NETWORK_GIT_SPEC=github:hydra-mesh/peer-network#<full-sha>` to test a pushed revision.

**Automated browsers.** Chromium 161.0.8219.4 paired with another Chromium, Firefox 162.0.1 and Playwright WebKit 27.2. Three runs per pair passed (27 interruptions). Firefox used a fake capture device, the others a Web Audio oscillator. These checks measure track state and attachment, not acoustic output. Transport warnings during forced loss did not prevent subsequent delivery. On the baseline a late unsubscribe removed the new sender, a duplicate publication could also remove the original, and the demo kept sharing after its last listener left. The updated demo stops its own source and permits sharing again.

**Browser and CLI.** Linux Chromium and Node with werift 0.29.4 passed two explicit departures and a process kill. The survivor observed `joined → left → reconnected → left → reconnected → reconnecting → left → joined`. All three interrupted calls settled as `indeterminate`. Four bidirectional rounds passed with distinct messages, RPC, files of 262145–262148 bytes and PCM16. Stock Node lacks global `MediaStream`, so this does not cover native RTP audio.

## Endurance method

Two independent Chromium processes run one warm-up and 100 measured departures. B leaves while A's source read is pending. After rejoin A retries a 262145-byte file before releasing the old reader. If blocked, the test records the failure, releases the reader and retries to finish the measurement. Each round checks one verified receipt, 25 batches of eight parallel echoes and zero reserved application bytes after drain. Rejoin time includes Playwright polling from leave through mutual presence. RPC time is measured inside Chromium. Both p95s use nearest rank. These are single-host observations, not latency guarantees or heap measurements.

| Sequential runs | Blocked first retries | Correct echoes | RPC p95 | Rejoin p95 | Measured time |
| --- | ---: | ---: | ---: | ---: | ---: |
| `1be9574` | 100/100 | 20,000 | 3.2 ms | 211 ms | 26.34 s |
| Fixed | 0/100 | 20,000 | 3.8 ms | 161 ms | 25.74 s |

Both runs drained to zero queued bytes every round. The change fixes first-attempt correctness. The timing differences from one pair of runs do not establish a speedup. A separate 1 GiB synthetic transfer passed byte verification.

To reproduce the baseline in a separate worktree, copy the new browser spec and harness over the old tests, keeping the original library:

```sh
git worktree add --detach ../recovery-base 1be9574
cp tests/browser.spec.mjs tests/browser-fixture.mjs tests/browser-harness.js ../recovery-base/tests/
(cd ../recovery-base && npm ci && PEER_NETWORK_ENDURANCE=1 PEER_NETWORK_LOOPBACK_ICE=1 npm run test:browser -- -g endurance)
```

The baseline should exit nonzero at the blocked count assertion. The fixed build should exit zero.

## Physical devices — untested

No second physical device, microphone pair or real Safari was available. Use the [HTTPS demo](https://hydra-mesh.github.io/peer-network/) after deployment or serve the built `demo/dist` over trusted HTTPS. Keep both pages in the foreground.

1. On A select **Create room** and **Copy invitation**. Open it privately on B and select **Join room**. Exchange numbered messages and use **Ping** (an RPC) both ways.
2. Share a test tone and start a synthetic file up to 32 MiB. Disable B's Wi-Fi and cellular data during progress. Note both peer lists, sound and transfer status. Wait for confirmed departure. No partial file should become available to save. A short outage may recover before departure.
3. Restore connectivity. If needed use **Leave room** and **Join room** on B. Expect one peer per device. Repeat messages and Ping, restart the file from zero, save and compare it. Stop any previous sharing and share again. Check for one audible tone, then silence after stopping. Swap roles and repeat twice.
4. Use **Export redacted results** on both devices. Record OS, browser, network, observed transitions and elapsed times separately. If discovery fails, verify signalling and try a network that permits direct ICE.
