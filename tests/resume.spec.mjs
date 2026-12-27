import { test, expect } from '@playwright/test';
import { open, setupBrowsers, connect, pair, fixture, poll, peersOf } from './browser-fixture.mjs';

setupBrowsers();
const benchmark = process.env.PEER_NETWORK_RESUME === '1';

test('resume from staged bytes after channel loss, verify the entire file', async () => {
  test.setTimeout(benchmark ? 360000 : 90000);
  const [a, b] = await Promise.all([open(), open(process.env.ENGINE || 'chromium')]);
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
    ids: [sender, target],
  } = await connect([a, b]);
  const size = 512 * 1024;
  await b.page.evaluate((size) => {
    window.networkTest.stage = new Uint8Array(size);
  }, size);
  const send = (resume, interrupt = false) =>
    a.page.evaluate(
      async ({ target, size, resume, interrupt }) => {
        const t = window.networkTest;
        const progress = [];
        const start = performance.now();
        const status = await t.room
          .sendFile(
            {
              name: 'resume.bin',
              size,
              read: (offset, length) =>
                Uint8Array.from({ length }, (_, i) => (Math.imul(i + offset, 17) ^ ((i + offset) >>> 9)) & 255),
            },
            {
              target,
              resume,
              onProgress(bytes) {
                progress.push(bytes);
                if (interrupt && bytes >= size / 2) t.dropConnections();
              },
            },
          )
          .then(
            () => 'ok',
            (e) => e.code,
          );
        return { status, first: progress[0], last: progress.at(-1), ms: Math.round(performance.now() - start) };
      },
      { target, size, resume, interrupt },
    );
  expect((await send(false, true)).status).toBe('transfer-interrupted');
  await poll(() => b.page.evaluate(() => window.networkTest.aborted.length)).toBe(1);
  await poll(() => peersOf(a)).toEqual([]);
  await poll(() => peersOf(b)).toEqual([]);
  await pair(a, b);
  await poll(() => peersOf(a)).toEqual([target]);
  await poll(() => peersOf(b)).toEqual([sender]);
  await b.page.evaluate((size) => {
    const t = window.networkTest;
    t.staged = t.stage.slice(0, size / 2);
    t.staged[0] ^= 1;
  }, size);
  expect((await send(true)).status).toBe('transfer-interrupted');
  expect(await b.page.evaluate(() => window.networkTest.received)).toHaveLength(0);
  await b.page.evaluate(() => {
    window.networkTest.staged[0] ^= 1;
  });
  let count = 0;
  for (const [loss, latency] of benchmark
    ? [
        [0, 60],
        [1, 25],
        [5, 25],
        [5, 60],
      ]
    : [[0, 60]]) {
    await impair(loss, latency);
    for (let n = 0; n < (benchmark ? 2 : 1); n++) {
      for (const resume of n % 2 ? [true, false] : [false, true]) {
        const result = await send(resume);
        expect(result).toMatchObject({ status: 'ok', first: resume ? size / 2 : 0, last: size });
        expect(await b.page.evaluate(() => window.networkTest.received.length)).toBe(++count);
        console.log('RESUME', JSON.stringify({ loss, latency, resume, ...result }));
      }
    }
  }
  expect(fixture.errors).toEqual([]);
});
