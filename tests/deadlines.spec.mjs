import { test, expect } from '@playwright/test';
import { open, setupBrowsers, connect, pair, fixture, poll, peersOf } from './browser-fixture.mjs';

setupBrowsers();
test('compare fixed and estimated RPC deadlines during blackouts', async () => {
  test.skip(process.env.PEER_NETWORK_DEADLINES !== '1');
  test.setTimeout(150000);
  const a = await open(),
    b = await open();
  const session = await a.page.context().newCDPSession(a.page);
  await session.send('Network.enable');
  const impair = (packetLoss, latency) =>
    session.send('Network.emulateNetworkConditionsByRule', {
      matchedNetworkConditions: [
        { urlPattern: '', latency, packetLoss, downloadThroughput: -1, uploadThroughput: -1 },
      ],
    });
  await impair(0, 0);
  const {
    ids: [, target],
  } = await connect([a, b]);
  for (const [loss, latency] of [
    [0, 60],
    [5, 25],
  ]) {
    await impair(loss, latency);
    const delays = await a.page.evaluate(async (target) => {
      const times = [];
      for (let n = 0; n < 10; n++) {
        const start = performance.now();
        await window.networkTest.room.request('echo', n, { target });
        times.push(performance.now() - start);
      }
      return times;
    }, target);
    const budget = Math.min(10000, Math.max(1000, Math.ceil(6 * delays.sort((a, b) => a - b)[5])));
    for (const duration of [500, 2000, 11000]) {
      await impair(100, latency);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const requests = a.page.evaluate(
        async ({ target, budget }) =>
          Promise.all(
            [10000, budget].map(async (timeoutMs) => {
              const start = performance.now();
              const code = await window.networkTest.room
                .request('echo', 'OK', { target, timeoutMs })
                .catch((e) => e.code);
              return { timeoutMs, code, ms: Math.round(performance.now() - start) };
            }),
          ),
        { target, budget },
      );
      await new Promise((resolve) => setTimeout(resolve, duration));
      await impair(loss, latency);
      const results = await requests;
      console.log('DEADLINE', JSON.stringify({ loss, latency, duration, results }));
      if (duration === 11000) {
        await poll(() => peersOf(a)).toEqual([]);
        await poll(() => peersOf(b)).toEqual([]);
        await pair(a, b);
      }
      await poll(() => peersOf(a)).toEqual([target]);
      expect(
        await a.page.evaluate((target) => window.networkTest.room.request('echo', 0, { target }), target),
      ).toBe(0);
    }
  }
  expect(fixture.errors).toEqual([]);
});
