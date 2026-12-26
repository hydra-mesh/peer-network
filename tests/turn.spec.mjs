import {expect, test} from '@playwright/test';
import {connect, echo, fixture, open, poll, setupBrowsers} from './browser-fixture.mjs';

setupBrowsers();
test('Chromium uses TURN for both directions of RPC and verified files', async () => {
  test.skip(!process.env.PEER_TEST_TURN_PASSWORD, 'Run sh scripts/turn-test.sh');
  const nodes = await Promise.all([open(), open()]);
  for (const {page} of nodes) await page.evaluate(() => { window.testRelayOnly = true; });
  const server = {urls: 'turn:127.0.0.1:34789?transport=udp', username: 'test'};
  const failures = await Promise.all(nodes.map(({page}) => page.evaluate(options =>
    window.networkTest.join(options).then(() => 'unexpected success', error => error.code), {
      ...fixture.credentials, waitForPeerMs: 2000, iceServers: [{...server, credential: 'wrong'}],
    })));
  expect(failures).toEqual(['timeout', 'timeout']);
  const {ids} = await connect(nodes, {
    ...fixture.credentials,
    iceServers: [{...server, credential: process.env.PEER_TEST_TURN_PASSWORD}],
  });
  await Promise.all(nodes.map(async (node, i) => {
    const target = ids[1 - i];
    await poll(() => node.page.evaluate(async id =>
      (await window.networkTest.room.stats(id)).route, target)).toBe('relay');
    expect(await echo(node, target, i)).toBe(i);
    await node.page.evaluate(id => window.networkTest.sendFile(id, 262145), target);
  }));
  for (const {page} of nodes) {
    expect(await page.evaluate(() => window.networkTest.received.map(file => file.size))).toEqual([262145]);
    expect(await page.evaluate(() => window.networkTest.errors)).toEqual([]);
  }
  await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.leave())));
  expect(fixture.errors).toEqual([]);
});
