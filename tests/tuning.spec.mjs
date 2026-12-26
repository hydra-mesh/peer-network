import { test, expect } from '@playwright/test';
import { open, setupBrowsers, connect, poll, fixture } from './browser-fixture.mjs';

setupBrowsers();
const { PROFILES = '0:0,0:60,1:25,5:60', ENGINE = 'chromium', ROUNDS = '3', KIB = '384' } = process.env;
test('file goodput with concurrent echoes and RTP', async () => {
  test.skip(process.env.PEER_NETWORK_TUNING !== '1');
  test.setTimeout(1800000);
  const [a, b] = await Promise.all([open(), open(ENGINE)]);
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
  await a.page.evaluate((id) => window.networkTest.sendTrack(id), target);
  await poll(() => b.page.evaluate(() => window.networkTest.receivers.length)).toBe(1);
  const stats = () => b.page.evaluate(() => window.networkTest.inboundAudio());
  let count = 0;
  for (const profile of PROFILES.split(',')) {
    await impair(...profile.split(':').map(Number));
    for (let n = 0; n < Number(ROUNDS); n++) {
      const modes = ['serial', 'auto'];
      if (n % 2) modes.reverse();
      for (const mode of modes) {
        const before = await stats();
        const result = await a.page.evaluate(
          async ({ target, mode, size }) => {
            const t = window.networkTest;
            // Only the benchmark fixture suppresses negotiation on reference transfers.
            const transfers = t.room.transfers;
            const original = transfers.action;
            let parts = 0;
            transfers.action = {
              request(data, options) {
                if (mode === 'serial' && options.metadata.op === 'begin') delete options.metadata.parts;
                if (options.metadata.part) parts++;
                return original.request(data, options);
              },
            };
            await t.room.request('echo', 0, { target });
            const start = performance.now();
            let active = true;
            const times = [];
            const control = (async () => {
              while (active) {
                const time = performance.now();
                const reply = await t.room.request('echo', times.length, { target });
                if (reply !== times.length) throw Error('wrong echo');
                times.push(Math.round(performance.now() - time));
                await new Promise((resolve) => setTimeout(resolve, 30));
              }
            })();
            try {
              await t.sendFile(target, size, undefined, mode);
            } finally {
              transfers.action = original;
              active = false;
            }
            const ms = Math.round(performance.now() - start);
            await control;
            times.sort((a, b) => a - b);
            return { ms, parts, rpc: times.length, p95: times[Math.ceil(times.length * 0.95) - 1], times };
          },
          { target, mode, size: Number(KIB) * 1024 },
        );
        const after = await stats();
        expect(await b.page.evaluate(() => window.networkTest.received.length)).toBe(++count);
        console.log(
          'MEASURE',
          JSON.stringify({
            engine: ENGINE,
            profile,
            n,
            mode,
            kib: Number(KIB),
            ...result,
            rtp: after.received - before.received,
            lost: after.lost - before.lost,
          }),
        );
      }
    }
  }
  expect(fixture.errors).toEqual([]);
});
