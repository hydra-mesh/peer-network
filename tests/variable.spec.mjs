import {test, expect} from '@playwright/test';
import {open, setupBrowsers, connect, poll, fixture} from './browser-fixture.mjs';

setupBrowsers();
// Each phase is [loss percentage, configured latency in ms, number of 256 KiB ranges].
const profiles = {
  delay: [
    [0, 0, 1],
    [0, 60, 4],
    [0, 0, 3],
  ],
  loss: [
    [0, 0, 1],
    [5, 50, 3],
    [0, 0, 3],
  ],
  burst: [
    [0, 60, 1],
    [5, 60, 2],
    [0, 60, 2],
    [0, 0, 2],
  ],
  short: [
    [0, 0, 1],
    [1, 25, 3],
    [0, 0, 2],
  ],
  wave: [
    [0, 0, 1],
    [0, 70, 2],
    [0, 0, 2],
    [0, 70, 2],
    [0, 0, 2],
  ],
};
const {PEER_NETWORK_VARIABLE: profilesToRun, ENGINE = 'chromium', REPEATS = '2'} = process.env;
test('change the link mid-file while measuring verified ranges, echo and RTP', async () => {
  test.skip(!profilesToRun);
  test.setTimeout(1800000);
  const [a, b] = await Promise.all([open(), open(ENGINE)]);
  const session = await a.page.context().newCDPSession(a.page);
  await session.send('Network.enable');
  const impair = ([packetLoss, latency]) =>
    session.send('Network.emulateNetworkConditionsByRule', {
      matchedNetworkConditions: [
        {urlPattern: '', latency, packetLoss, downloadThroughput: -1, uploadThroughput: -1},
      ],
    });
  await impair([0, 0]);
  const {
    ids: [, target],
  } = await connect([a, b]);
  await a.page.evaluate((id) => window.networkTest.sendTrack(id), target);
  await poll(() => b.page.evaluate(() => window.networkTest.receivers.length)).toBe(1);
  const counters = () => b.page.evaluate(() => window.networkTest.inboundAudio());
  await a.page.exposeFunction('changeLink', async (profile) => {
    await impair(profile);
    return counters();
  });
  let count = 0;
  for (const name of profilesToRun.split(',')) {
    const plan = profiles[name];
    expect(plan, 'Unknown network profile').toBeDefined();
    for (let n = 0; n < Number(REPEATS); n++) {
      const modes = ['fixed', 'adaptive'];
      if (n % 2) modes.reverse();
      for (const mode of modes) {
        await impair(plan[0]);
        const before = await counters();
        const result = await a.page.evaluate(
          async ({target, mode, plan}) => {
            const {room} = window.networkTest;
            const transfers = room.transfers;
            const action = transfers.action;
            const unit = 256 * 1024;
            const ranges = plan.flatMap(([loss, delay, length], phase) =>
              Array.from({length}, () => ({phase, loss, delay, parts: 0, peak: 0, echo: []})),
            );
            const size = unit * ranges.length;
            let index = 0,
              inflight = 0;
            transfers.action = {
              async request(data, options) {
                const m = options.metadata;
                if (m.op === 'begin' && mode === 'fixed') delete m.adaptive;
                const r = ranges[Math.floor(m.offset / unit)];
                if (m.op === 'sample') ranges[index].sample = true;
                if (m.part) {
                  r.parts++;
                  r.peak = Math.max(r.peak, ++inflight);
                }
                try {
                  return await action.request(data, options);
                } finally {
                  if (m.part) inflight--;
                }
              },
            };
            await room.request('echo', 0, {target});
            let active = true;
            let started;
            let control;
            const runEcho = async () => {
              let seq = 0;
              while (active) {
                const r = ranges[index];
                const time = performance.now();
                const reply = await room.request('echo', seq, {target, timeoutMs: 15000});
                if (reply !== seq++) throw Error('Wrong reply');
                r.echo.push(Math.round(performance.now() - time));
                await new Promise((resolve) => setTimeout(resolve, 30));
              }
            };
            const start = performance.now();
            try {
              await room.sendFile(
                {
                  name: mode,
                  size,
                  read: (offset, length) =>
                    Uint8Array.from({length}, (_, i) => (Math.imul(i + offset, 17) ^ ((i + offset) >>> 9)) & 255),
                },
                {
                  target,
                  async onProgress(bytes) {
                    if (!bytes) {
                      started = performance.now();
                      control = runEcho();
                      return;
                    }
                    const r = ranges[index];
                    r.ms = Math.round(performance.now() - started);
                    if (bytes !== unit * (index + 1)) throw Error('Unexpected progress');
                    if (bytes === size) {
                      active = false;
                      return;
                    }
                    index++;
                    if (r.phase !== ranges[index].phase)
                      r.rtp = await window.changeLink(plan[ranges[index].phase]);
                    started = performance.now();
                  },
                },
              );
              return {ms: Math.round(performance.now() - start), ranges};
            } finally {
              active = false;
              transfers.action = action;
              await control;
            }
          },
          {target, mode, plan},
        );
        const after = await counters();
        expect(await b.page.evaluate(() => window.networkTest.received.length)).toBe(++count);
        expect(result.ranges.every((r) => r.peak <= 16)).toBe(true);
        if (mode === 'fixed') expect(result.ranges.some((r) => r.sample)).toBe(false);
        expect(after.received).toBeGreaterThan(before.received);
        console.log('LINK', JSON.stringify({name, engine: ENGINE, n, mode, before, after, ...result}));
      }
    }
  }
  expect(fixture.errors).toEqual([]);
});
