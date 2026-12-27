# Replaying simulated peer lifecycle sequences

Run `npm run build` and `node --test tests/unit/churn.test.mjs`. For one seed use `node --test --test-name-pattern=717 tests/unit/churn.test.mjs`. A failure reports the seed and ordered prefix of actions, with 0 or 1 identifying the sender. Replay the prefix before reducing the sequence to a focused regression.

The three seeds (413, 717 and 1447) each drive 32 actions. Two simulated peers use the package's URL handshake, transport framing, request handlers and transfer implementation. A replacement endpoint pairs again at the next step. The fixture emulates ordered data channels in microtasks. It dispatches document pause and resume events without freezing the event loop.

All three sequences passed. Across the 96 steps, the tests observed 14 pause/resume pairs, 10 pairing cancellations, 14 echo calls, 12 deadline expirations, 14 aborted requests, 10 verified transfers, 8 transfers interrupted during a blocked read, and 14 other departures. A blocked reader is released only after the operation has rejected. Each affected sink must abort once and never publish.

The model checks membership, connection counts, outstanding requests, transfer state and unexpected errors after each step. Final checks cover lifecycle and connection listener removal, closed connections and channel callbacks. The test inspects internal counters to check cleanup. It does not measure real ICE negotiation, packet loss, browser scheduling, or long-term memory use.
