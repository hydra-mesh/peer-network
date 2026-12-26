import {test, expect} from '@playwright/test';
import {open, setupBrowsers, connect, poll, fixture, echo} from './browser-fixture.mjs';

setupBrowsers();
const stress = process.env.PEER_NETWORK_STRESS === '1';

test('simultaneous uploads survive a blackout while RPC expires and storage stalls', async () => {
  test.skip(!stress);
  test.setTimeout(150000);
  const [a, b] = await Promise.all([open(), open()]);
  const session = await a.page.context().newCDPSession(a.page);
  await session.send('Network.enable');
  const impair = (packetLoss, latency) =>
    session.send('Network.emulateNetworkConditionsByRule', {
      matchedNetworkConditions: [
        {urlPattern: '', latency, packetLoss, downloadThroughput: -1, uploadThroughput: -1},
      ],
    });
  await impair(0, 0);
  const {
    ids: [left, right],
  } = await connect([a, b]);
  for (const [index, duration] of [300, 1800, 3500].entries()) {
    await impair(0, 55);
    const start = ({page}, target) =>
      page.evaluate(
        ({target, index}) => {
          const t = window.networkTest;
          t.written = 0;
          t.streamDelay = 3;
          t.done = t.sendFile(target, 1024 * 1024 + index + 1, undefined, 'duplex-' + index).then(
            () => 'ok',
            (e) => e.code,
          );
        },
        {target, index},
      );
    await Promise.all([start(a, right), start(b, left)]);
    await poll(async () =>
      Promise.all([a, b].map(({page}) => page.evaluate(() => window.networkTest.written > 0))),
    ).toEqual([true, true]);
    await impair(100, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const interrupted = a.page.evaluate(
      (target) =>
        window.networkTest.room.request('echo', 42, {target, timeoutMs: 150}).then(
          () => 'ok',
          (e) => e.code,
        ),
      right,
    );
    await new Promise((resolve) => setTimeout(resolve, duration));
    await impair(0, 0);
    expect(await interrupted).toBe('indeterminate');
    expect(await Promise.all([a, b].map(({page}) => page.evaluate(() => window.networkTest.done)))).toEqual([
      'ok',
      'ok',
    ]);
    for (const {page} of [a, b]) {
      const state = await page.evaluate(() => {
        const t = window.networkTest;
        return {count: t.received.length, aborted: t.aborted.length};
      });
      expect(state).toEqual({count: index + 1, aborted: 0});
    }
    expect(await Promise.all([echo(a, right, index), echo(b, left, index)])).toEqual([index, index]);
  }
  expect(fixture.errors).toEqual([]);
});

test('one stalled destination cancels without cancelling the reverse transfer', async () => {
  const [a, b] = await Promise.all([open(), open()]);
  const {
    ids: [left, right],
  } = await connect([a, b]);
  for (let n = 0; n < (stress ? 15 : 2); n++) {
    await b.page.evaluate(() => {
      const t = window.networkTest;
      t.pauseWrite = () =>
        new Promise((resolve) => {
          delete t.pauseWrite;
          t.unblock = resolve;
        });
    });
    await a.page.evaluate((target) => {
      const t = window.networkTest;
      t.stop = new AbortController();
      t.result = t.sendFile(target, 524289, t.stop.signal).then(
        () => 'ok',
        (e) => e.code,
      );
    }, right);
    await poll(() => b.page.evaluate(() => !!window.networkTest.unblock)).toBe(true);
    const reverse = b.page.evaluate((target) => window.networkTest.sendFile(target, 524289), left);
    expect(
      await a.page.evaluate(() => {
        window.networkTest.stop.abort();
        return window.networkTest.result;
      }),
    ).toBe('transfer-interrupted');
    await reverse;
    await poll(() => b.page.evaluate(() => window.networkTest.aborted.length)).toBe(n + 1);
    await b.page.evaluate(() => {
      window.networkTest.unblock();
      delete window.networkTest.unblock;
    });
    await a.page.evaluate((target) => window.networkTest.sendFile(target, 1), right);
    expect(await b.page.evaluate(() => window.networkTest.received.map((x) => x.size))).toEqual(
      Array(n + 1).fill(1),
    );
    expect(await a.page.evaluate(() => window.networkTest.received.map((x) => x.size))).toEqual(
      Array(n + 1).fill(524289),
    );
  }
  expect(fixture.errors).toEqual([]);
});
