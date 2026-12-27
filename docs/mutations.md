# Mutation checks and rolling compatibility

From a full Git checkout with Node 24 and the locked dependencies, run the following commands. The upgrade test needs the baseline object in local Git history.

```sh
npm run build
node tests/mutations.mjs
npx playwright install --with-deps chromium
node tests/upgrade.mjs
```

## Targeted mutation testing

The runner copies the compiled modules and test fixtures to a temporary directory, verifies a passing control, changes exactly one expression and reruns the same named test in a fresh Node process. It requires the targeted test to fail and checks its diagnostic. Missing patterns, ambiguous replacements, missing tests, process crashes and timeouts fail the experiment. The runner restores the copy before each new case and removes the temporary directory on exit.

| Deliberate defect | Expected detection |
| --- | --- |
| Reject a payload exactly at the byte limit | A valid boundary case fails |
| Report a timeout for explicit cancellation | Cancellation code differs |
| Leave the sink eligible for abort during publication | The staged sink aborts while publishing |
| Let a stale unsubscribe remove the newer transfer handler | Duplicate registration succeeds unexpectedly |
| Check listener identity without checking the registration token | A replacement listener receives the current event |
| Delay the audio negotiation deadline by 1 ms | The simulated clock reaches 10 seconds without the required timeout |

All six controls passed and all six mutations were detected. This measures the six selected rules only. Update the mutation sites when generated code changes.

## Upgrade and rollback

The test serves two static bundles to independent Chromium processes. The previous bundle imports the compiled core modules from [b776176](https://github.com/hydra-mesh/peer-network/commit/b776176739f167152a83807e9269157127821dfd) through a build-only plugin. The current bundle uses the local distribution. Both use the same test app and installed dependencies. The plugin checks that the historical entry point, transport, mesh, transfer and live audio modules were loaded.

In each step both participants exchange a message, echo, PCM frame, verified 262,145-byte file and synthetic live audio track. The receiver must observe a live unmuted track and at least three inbound RTP packets. One participant leaves, both endpoints must release channels and connections and the received tracks must end. The other page remains open. A replacement page gets a fresh ID and exchanges new pairing fragments.

| Step | A | B | Chromium result |
| --- | --- | --- | --- |
| Initial | Previous | Previous | Passed |
| Upgrade B | Previous | Current | Passed |
| Upgrade A | Current | Current | Passed |
| Roll back B | Current | Previous | Passed |
| Roll back A | Previous | Previous | Passed |

This checks WebRTC wire compatibility across these builds after a fresh handshake. It does not cover dependency upgrades, pre-serverless versions, persisted application state, active transfer migration or recovery of an existing WebRTC session after page replacement. The browser uses numeric host candidates for this same-machine test. No physical devices or live releases are involved.
