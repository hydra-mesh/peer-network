import {setTimeout as delay} from 'node:timers/promises';
import {expect, test} from '@playwright/test';
import {connect, echo, fixture, join, open, pair, peersOf, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();

const stress = process.env.PEER_NETWORK_STRESS === '1';

test('Chromium WebRTC under packet loss, blackout and recovery', async () => {
  test.skip(!stress, 'Run with PEER_NETWORK_STRESS=1');
  test.setTimeout(180_000);
  const [a, b] = await Promise.all([open(), open()]);
  const session = await a.page.context().newCDPSession(a.page);
  await session.send('Network.enable');
  const impair = (packetLoss, latency = 0) => session.send('Network.emulateNetworkConditionsByRule', {
    matchedNetworkConditions: [{urlPattern: '', latency, packetLoss, downloadThroughput: -1, uploadThroughput: -1}],
  });
  await impair(0);
  const {ids: [, target]} = await connect([a, b]);
  await a.page.evaluate(id => window.networkTest.sendTrack(id), target);
  await poll(() => b.page.evaluate(() => window.networkTest.receivers.length)).toBe(1);
  const counters = () => b.page.evaluate(() => window.networkTest.inboundAudio());
  await poll(async () => (await counters()).received).toBeGreaterThan(5);
  let observedLoss = 0;
  for (const [loss, latency] of [[0, 0], [1, 10], [5, 25], [0, 0]]) {
    await impair(loss, latency);
    const before = await counters();
    const start = performance.now();
    const samples = [];
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      expect(await echo(a, target, i)).toBe(i);
      samples.push(performance.now() - t);
    }
    const fileStart = performance.now();
    await a.page.evaluate(id => window.networkTest.sendFile(id, 262145), target);
    const fileMs = performance.now() - fileStart;
    await delay(Math.max(0, 3000 - (performance.now() - start)));
    const after = await counters();
    expect(after.received).toBeGreaterThan(before.received);
    if (loss) observedLoss += after.lost - before.lost;
    console.log({loss, latency, received: after.received - before.received, lost: after.lost - before.lost,
      p95: samples.sort((x, y) => x - y)[18], fileMs});
  }
  expect(observedLoss).toBeGreaterThan(0);
  await impair(100);
  await delay(200);
  const code = await a.page.evaluate(target => window.networkTest.room.request('echo', 1, {target, timeoutMs: 500})
    .then(() => 'success', error => error.code), target);
  await impair(0);
  expect(code).toBe('indeterminate');
  expect(await echo(a, target, 'back')).toBe('back');
  await a.page.evaluate(id => window.networkTest.sendFile(id, 1), target);
  expect(await b.page.evaluate(() => window.networkTest.received.map(file => file.size)))
    .toEqual([262145, 262145, 262145, 262145, 1]);
  expect(fixture.errors).toEqual([]);
});

test('bad callbacks and malformed targets do not poison a live room', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [, target]} = await connect([a, b]);
  await b.page.evaluate(() => {
    const {room} = window.networkTest;
    room.handleRequest('bad', ({data}) => {
      if (data === 0) throw Error('local handler detail');
      if (data === 1) return undefined;
      if (data === 2) return new Uint8Array(131073);
      return new Map();
    });
    room.onMessage(async () => { throw Error('listener failure'); });
    window.calls = 0;
    const rotate = () => {
      off();
      if (++window.calls < 10) off = room.onMessage(rotate);
    };
    let off = room.onMessage(rotate);
  });
  const result = await a.page.evaluate(async target => {
    const {room} = window.networkTest;
    const outcome = promise => promise.then(() => 'accepted', e => e.code ?? e.name);
    const badReplies = await Promise.all([0, 1, 2, 3].map(n => outcome(room.request('bad', n, {target}))));
    const wrongTarget = await outcome(room.send('oops', 1, {target: null}));
    const fakeTrack = await outcome(room.addAudioTrack({kind: 'audio', readyState: 'live'}, {target}));
    const source = {size: 1, name: 'sample', read: () => Uint8Array.of(0)};
    const shortRead = await outcome(room.sendFile({...source, read: () => new Uint8Array()}, {target}));
    const progress = await outcome(room.sendFile(source, {target, onProgress: async () => {
      throw Error('progress failure');
    }}));
    await room.send('healthy', 42, {target});
    return {badReplies, wrongTarget, fakeTrack, shortRead, progress};
  }, target);
  expect(await echo(a, target, 'healthy')).toBe('healthy');
  await a.page.evaluate(target => window.networkTest.sendFile(target, 10), target);
  const remote = await b.page.evaluate(() => {
    const {messages, received, errors} = window.networkTest;
    return {calls: window.calls, topics: messages.map(m => m.topic), sizes: received.map(f => f.size),
      errors: errors.map(e => e.code)};
  });
  expect({result, remote, errors: fixture.errors}).toEqual({
    result: {badReplies: Array(4).fill('rejected'), wrongTarget: 'invalid', fakeTrack: 'invalid',
      shortRead: 'transfer-interrupted', progress: 'transfer-interrupted'},
    remote: {calls: 1, topics: ['healthy'], sizes: [10], errors: ['rejected']},
    errors: [],
  });
});

test('outgoing pressure respects action and byte limits and drains after each burst', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [, target]} = await connect([a, b]);
  const rounds = stress ? 50 : 1;
  for (const size of [32, 131072]) {
    const limit = Math.min(64, 2097152 / size);
    const result = await a.page.evaluate(async ({target, size, rounds}) => {
      const t = window.networkTest;
      const data = new Uint8Array(size);
      let busy = 0;
      const started = performance.now();
      for (let i = 0; i < rounds; i++) {
        const batch = Array.from({length: 512}, () => t.room.send('burst', data, {target}));
        for (const outcome of await Promise.allSettled(batch)) {
          if (outcome.status === 'fulfilled') continue;
          if (outcome.reason.code !== 'busy') throw outcome.reason;
          busy++;
        }
        if ((await t.room.stats(target)).queuedBytes) throw Error('Queue did not drain');
        if (await t.room.request('echo', i, {target}) !== i) throw Error('RPC failed after burst');
      }
      return {busy, ms: performance.now() - started};
    }, {target, size, rounds});
    console.log({size, rounds, ...result});
    expect(result.busy).toBe(rounds * (512 - limit));
    await poll(() => b.page.evaluate(() => window.networkTest.messages.length)).toBe(rounds * limit);
    await b.page.evaluate(() => { window.networkTest.messages = []; });
  }
  expect(fixture.errors).toEqual([]);
});

test('RPC saturation, peer reload and recovery under simultaneous requests', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [sender, receiver]} = await connect([a, b]);
  const pending = a.page.evaluate(target => {
    const {room} = window.networkTest;
    return Promise.all(Array.from({length: 16}, (_, n) =>
      room.request('blackhole', {n}, {target, timeoutMs: 15000}).then(() => 'accepted', e => e.code)));
  }, receiver);
  await poll(() => b.page.evaluate(() => window.networkTest.pending)).toBe(16);
  expect(await a.page.evaluate(target => window.networkTest.room.request('echo', 0, {target})
    .then(() => 'accepted', e => e.code), receiver)).toBe('rejected');
  await b.page.reload();
  await b.page.waitForFunction(() => window.networkTest !== undefined);
  const replacement = await join(b);
  expect(replacement).not.toBe(receiver);
  await pair(a, b);
  await expect(pending).resolves.toEqual(Array(16).fill('indeterminate'));
  await poll(() => peersOf(a)).toEqual([replacement]);
  await poll(() => peersOf(b)).toEqual([sender]);
  expect(await a.page.evaluate(id => window.networkTest.room.stats(id), receiver))
    .toMatchObject({state: 'left', queuedBytes: 0});
  expect(await echo(a, replacement, 'fresh')).toBe('fresh');
  expect(fixture.errors).toEqual([]);
});

for (const engine of stress ? ['chromium', 'firefox', 'webkit'] : ['chromium']) {
  test(`seeded JSON and binary round trips including size boundaries (${engine})`, async () => {
    if (stress) test.setTimeout(240_000);
    const [a, b] = await Promise.all([open(), open(engine)]);
    const {ids: [, target]} = await connect([a, b]);
    const rounds = stress ? 1000 : 20;
    const count = await a.page.evaluate(async ({target, rounds}) => {
      const {room} = window.networkTest;
      const rpc = value => room.request('echo', value, {target, timeoutMs: 5000});
      let seed = 0xcafe;
      const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
      const sizes = [0, 1, 16383, 16384, 16385, 131071, 131072];
      for (let n = 0; n < rounds; n++) {
        const size = sizes[n] ?? random() % 8192;
        const bytes = new Uint8Array(new ArrayBuffer(size + 6), 3, size);
        for (let j = 0; j < size; j++) bytes[j] = random() >>> 24;
        const value = {n, text: '🔈é\n'.repeat(random() % 64), list: [false, null, [random(), true]]};
        const [copy, json] = await Promise.all([rpc(bytes), rpc(value)]);
        if (!(copy instanceof Uint8Array) || copy.length !== size || !copy.every((v, i) => v === bytes[i]) ||
          JSON.stringify(json) !== JSON.stringify(value)) throw Error('Round trip mismatch at ' + n);
      }
      return rounds;
    }, {target, rounds});
    expect(count).toBe(rounds);
    expect(fixture.errors).toEqual([]);
  });
}

test('remote handler slots recover on deadline and explicit cancellation', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [, target]} = await connect([a, b]);
  const start = performance.now();
  const results = await a.page.evaluate(target => {
    const {room} = window.networkTest;
    return Promise.all(Array.from({length: 16}, (_, n) =>
      room.request('blackhole', {n}, {target, timeoutMs: 1000}).then(() => 'accepted', e => e.code)));
  }, target);
  expect(results).toEqual(Array(16).fill('indeterminate'));
  expect(await a.page.evaluate(id => window.networkTest.room.stats(id), target)).toMatchObject({queuedBytes: 0});
  await expect.poll(() => b.page.evaluate(() => window.networkTest.pending),
    {timeout: 3000, intervals: [25]}).toBe(0);
  expect(await echo(a, target, 'ready')).toBe('ready');
  console.log('16 handler slots released after', performance.now() - start, 'ms');
  const rounds = stress ? 25 : 2;
  for (let round = 0; round < rounds; round++) {
    await a.page.evaluate(target => {
      const t = window.networkTest;
      t.controllers = [new AbortController(), new AbortController()];
      t.calls = Promise.all(Array.from({length: 16}, (_, n) =>
        t.room.request('blackhole', n, {target, timeoutMs: 60000, signal: t.controllers[n % 2].signal})
          .then(() => 'accepted', e => e.code)));
    }, target);
    await poll(() => b.page.evaluate(() => window.networkTest.pending)).toBe(16);
    await a.page.evaluate(() => window.networkTest.controllers[0].abort());
    await expect.poll(() => b.page.evaluate(() => window.networkTest.pending), {timeout: 3000}).toBe(8);
    expect(await echo(a, target, 'partial')).toBe('partial');
    const outcomes = await a.page.evaluate(() => {
      window.networkTest.controllers[1].abort();
      return window.networkTest.calls;
    });
    expect(outcomes).toEqual(Array(16).fill('indeterminate'));
    await expect.poll(() => b.page.evaluate(() => window.networkTest.pending), {timeout: 3000}).toBe(0);
    expect(await echo(a, target, round)).toBe(round);
  }
  expect(fixture.errors).toEqual([]);
});

test('host-only peers can connect without follow-up ICE messages', async () => {
  const pair = await Promise.all([open(), open()]);
  await Promise.all(pair.map(({page}) => page.evaluate(() => {
    window.initialCandidates = [];
    // Simulate missing candidates sent separately from the offer and answer.
    RTCPeerConnection.prototype.addIceCandidate = async () => {};
  })));
  const {ids: [, target]} = await connect(pair);
  for (const {page} of pair) {
    await poll(() => page.evaluate(() => window.initialCandidates.length)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.initialCandidates.every(Boolean))).toBe(true);
  }
  await poll(() => peersOf(pair[0])).toEqual([target]);
  expect(await echo(pair[0], target, 'ready')).toBe('ready');
  expect(fixture.errors).toEqual([]);
});

test('sequential small files over a delayed link', async () => {
  test.skip(!stress, 'Run with PEER_NETWORK_STRESS=1');
  const [a, b] = await Promise.all([open(), open()]);
  const session = await a.page.context().newCDPSession(a.page);
  await session.send('Network.enable');
  const delayLink = latency => session.send('Network.emulateNetworkConditionsByRule', {
    matchedNetworkConditions: [{urlPattern: '', latency, packetLoss: 0, downloadThroughput: -1, uploadThroughput: -1}],
  });
  await delayLink(0);
  const {ids: [, target]} = await connect([a, b]);
  await delayLink(50);
  const times = await a.page.evaluate(async target => {
    const samples = [];
    for (let n = 0; n < 21; n++) {
      const start = performance.now();
      await window.networkTest.sendFile(target, 4096, undefined, String(n));
      samples.push(performance.now() - start);
    }
    return samples.slice(1).sort((a, b) => a - b);
  }, target);
  console.log('4096 bytes, 50 ms link setting', {median: (times[9] + times[10]) / 2, p95: times[18]});
  expect(await b.page.evaluate(() => window.networkTest.received.map(file => file.name)))
    .toEqual(Array.from({length: 21}, (_, n) => String(n)));
  expect(fixture.errors).toEqual([]);
});

test('blocked storage, concurrent destinations and restart before the old write returns', async () => {
  const [a, b, c] = await Promise.all([open(), open(), open()]);
  const {ids: [, slow, fast]} = await connect([a, b, c]);
  const rounds = stress ? 20 : 2;
  for (let n = 0; n < rounds; n++) {
    await b.page.evaluate(() => {
      const t = window.networkTest;
      t.pauseWrite = () => new Promise(resolve => {
        t.releaseWrite = resolve;
        delete t.pauseWrite;
      });
    });
    await a.page.evaluate(target => {
      const t = window.networkTest;
      t.controller = new AbortController();
      t.blocked = t.sendFile(target, 4096, t.controller.signal, 'blocked')
        .then(() => 'accepted', e => e.code);
    }, slow);
    await poll(() => b.page.evaluate(() => !!window.networkTest.releaseWrite)).toBe(true);
    const results = await a.page.evaluate(async ({slow, fast, n}) => {
      const t = window.networkTest;
      return Promise.all([
        t.sendFile(slow, 1).then(() => 'accepted', e => e.code),
        t.sendFile(fast, 262145, undefined, String(n)).then(() => 'sent'),
        t.room.request('echo', n, {target: slow}),
        t.room.request('echo', n, {target: fast}),
      ]);
    }, {slow, fast, n});
    expect(results).toEqual(['busy', 'sent', n, n]);
    expect(await a.page.evaluate(() => {
      window.networkTest.controller.abort();
      return window.networkTest.blocked;
    })).toBe('transfer-interrupted');
    await a.page.evaluate(id => window.networkTest.sendFile(id, 17), slow);
    await b.page.evaluate(() => {
      window.networkTest.releaseWrite();
      delete window.networkTest.releaseWrite;
    });
    expect(await echo(a, slow, n)).toBe(n);
  }
  expect(await b.page.evaluate(() => window.networkTest.received.map(file => file.size))).toEqual(Array(rounds).fill(17));
  expect(await b.page.evaluate(() => window.networkTest.aborted)).toHaveLength(rounds);
  expect(await c.page.evaluate(() => window.networkTest.received.map(file => file.name)))
    .toEqual(Array.from({length: rounds}, (_, n) => String(n)));
  expect(fixture.errors).toEqual([]);
});

test('leave called from a handler abort listener shares the same shutdown', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [, target]} = await connect([a, b]);
  await b.page.evaluate(() => {
    const t = window.networkTest;
    t.room.handleRequest('hold', ({signal}) => new Promise(resolve => {
      t.started = true;
      signal.addEventListener('abort', () => {
        t.nested = t.room.leave();
        resolve(null);
      }, {once: true});
    }));
  });
  const result = a.page.evaluate(target => window.networkTest.room.request('hold', null, {target})
    .then(() => 'accepted', e => e.code), target);
  await poll(() => b.page.evaluate(() => window.networkTest.started)).toBe(true);
  const same = await b.page.evaluate(async () => {
    const t = window.networkTest;
    const first = t.room.leave();
    await Promise.all([first, t.nested]);
    return first === t.nested;
  });
  expect(await result).toBe('indeterminate');
  expect(same).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test('cancelled writes that never settle do not exhaust transport capacity', async () => {
  test.skip(!stress, 'Exercises the underlying 64 request limit');
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [, target]} = await connect([a, b]);
  await b.page.evaluate(() => {
    const t = window.networkTest;
    t.stalls = 0;
    t.pauseWrite = () => {
      t.stalls++;
      return new Promise(() => {});
    };
  });
  for (let n = 1; n <= 70; n++) {
    await a.page.evaluate(target => {
      const t = window.networkTest;
      t.controller = new AbortController();
      t.blocked = t.sendFile(target, 1, t.controller.signal).then(() => 'accepted', e => e.code);
    }, target);
    await expect.poll(() => b.page.evaluate(() => window.networkTest.stalls),
      {timeout: 3000, intervals: [20]}).toBe(n);
    expect(await a.page.evaluate(() => {
      window.networkTest.controller.abort();
      return window.networkTest.blocked;
    })).toBe('transfer-interrupted');
    await expect.poll(() => b.page.evaluate(() => window.networkTest.aborted.length),
      {timeout: 3000, intervals: [20]}).toBe(n);
  }
  await b.page.evaluate(() => { delete window.networkTest.pauseWrite; });
  await a.page.evaluate(id => window.networkTest.sendFile(id, 17), target);
  expect(await b.page.evaluate(() => window.networkTest.received.map(file => file.size))).toEqual([17]);
  expect(fixture.errors).toEqual([]);
});

test('a late successful RPC cannot win a delayed deadline timer', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {ids: [, target]} = await connect([a, b]);
  // The wall timers keep their real duration. Only the endpoint's monotonic
  // clock moves forward, reproducing a queued reply running before the timer.
  const caller = await a.page.evaluate(async target => {
    const now = performance.now.bind(performance);
    const request = window.networkTest.room.request('echo', 'late', {target, timeoutMs: 10000});
    performance.now = () => now() + 20000;
    try {
      return await request.then(() => 'accepted', error => error.code);
    } finally {
      delete performance.now;
    }
  }, target);
  expect(caller).toBe('indeterminate');
  await b.page.evaluate(() => {
    window.networkTest.room.handleRequest('late', () => {
      const now = performance.now.bind(performance);
      performance.now = () => now() + 20000;
      return 'late';
    });
  });
  const receiver = await a.page.evaluate(target => window.networkTest.room
    .request('late', null, {target, timeoutMs: 10000}).then(() => 'accepted', error => error.code), target);
  await b.page.evaluate(() => { delete performance.now; });
  expect(receiver).toBe('rejected');
  expect(await echo(a, target, 'healthy')).toBe('healthy');
});
