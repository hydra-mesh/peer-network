import {randomBytes, randomUUID} from 'node:crypto';
import {chromium, expect, firefox, test, webkit} from '@playwright/test';
import {startRelay} from './relay.mjs';
import {startTestSite} from './test-site.mjs';

const browserEngines = {chromium, firefox, webkit};
const launchOptions = {
  chromium: {
    args: [
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--autoplay-policy=no-user-gesture-required',
    ],
  },
  firefox: {firefoxUserPrefs: {
    'media.peerconnection.ice.obfuscate_host_addresses': false,
    'media.navigator.streams.fake': true,
    'media.navigator.permission.disabled': true,
  }},
};

export let fixture;

/** Register isolated relay, browser and page-error tracking for this spec. */
export function setupBrowsers() {
  test.beforeEach(async () => {
    const [{site, url}, {relay, url: relayUrl}] =
      await Promise.all([startTestSite(), startRelay()]);
    fixture = {
      site,
      url,
      relay,
      browsers: [],
      errors: [],
      credentials: {
        roomId: randomUUID(),
        secret: randomBytes(24).toString('base64url'),
        signallingUrls: [relayUrl],
      },
    };
  });

  test.afterEach(async () => {
    if (!fixture) return;
    await Promise.allSettled(fixture.browsers.map(browser => browser.close()));
    await Promise.allSettled([fixture.relay.close(), fixture.site.close()]);
  });
}

export async function open(engine = 'chromium') {
  const browser = await browserEngines[engine].launch(launchOptions[engine]);
  fixture.browsers.push(browser);
  const page = await browser.newPage();
  page.on('pageerror', error => fixture.errors.push(`${engine}: ${error.message}`));
  if (engine === 'webkit') await page.context().grantPermissions(['microphone']);
  if (process.env.PEER_NETWORK_LOOPBACK_ICE === '1') {
    await page.addInitScript(() => { window.peerNetworkTestLoopbackIce = true; });
  }
  await page.goto(fixture.url);
  await page.waitForFunction(() => window.networkTest && window.isSecureContext);
  return {browser, page, version: browser.version()};
}

export async function join({page}, credentials = fixture.credentials) {
  return page.evaluate(options => window.networkTest.join(options), credentials);
}

export const peersOf = ({page}) => page.evaluate(() => window.networkTest.peers());
export const poll = action => expect.poll(action, {timeout: 25_000, intervals: [75, 150, 500]});
export const connect = async (participants, credentials) => {
  const start = performance.now();
  const ids = await Promise.all(participants.map(participant => join(participant, credentials)));
  await poll(async () => (await Promise.all(participants.map(peersOf))).some(peers => peers.length > 0))
    .toBe(true);
  const firstMs = performance.now() - start;
  await poll(() => Promise.all(participants.map(peersOf))).toEqual(
    ids.map(id => ids.filter(peer => peer !== id).sort()),
  );
  return {ids, firstMs, meshMs: performance.now() - start};
};

export async function echo({page}, target, data) {
  return page.evaluate(({target, data}) =>
    window.networkTest.room.request('echo', data, {target, timeoutMs: 5000}),
  {target, data});
}
