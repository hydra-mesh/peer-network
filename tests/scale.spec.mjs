import {expect, test} from '@playwright/test';
import {connect, echo, fixture, open, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();
for (const size of [2, 4, 6]) {
  test(`Chromium mesh with ${size} participants`, async () => {
    const nodes = await Promise.all(Array.from({length: size}, () => open()));
    const {ids, meshMs} = await connect(nodes);
    const start = performance.now();
    const latencies = [];
    await Promise.all(nodes.map(async (node, i) => {
      const targets = ids.filter(id => id !== ids[i]);
      await Promise.all([
        node.page.evaluate(id => window.networkTest.room.send('scale', id), ids[i]),
        ...targets.map(async target => {
          const sent = performance.now();
          expect(await echo(node, target, ids[i])).toBe(ids[i]);
          latencies.push(performance.now() - sent);
        }),
      ]);
      await poll(() => node.page.evaluate(() => window.networkTest.messages
        .filter(m => m.topic === 'scale' && m.data === m.peerId).map(m => m.peerId).sort()))
        .toEqual(targets.sort());
    }));
    const elapsed = performance.now() - start;
    latencies.sort((a, b) => a - b);
    console.log(JSON.stringify({size, meshMs, elapsed, requests: latencies.length,
      p95Ms: latencies[Math.ceil(latencies.length * .95) - 1]}));
    await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.room.leave())));
    for (const {page} of nodes) {
      expect(await page.evaluate(() => window.networkTest.errors)).toEqual([]);
    }
    expect(fixture.errors).toEqual([]);
  });
}
