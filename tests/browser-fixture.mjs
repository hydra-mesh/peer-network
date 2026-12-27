import {chromium, expect, firefox, test, webkit} from '@playwright/test';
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

/** The HTTP fixture only loads the package. Playwright exchanges pairing strings. */
export function setupBrowsers() {
  test.beforeEach(async () => {
    fixture = {...await startTestSite(), browsers: [], errors: []};
  });

  test.afterEach(async () => {
    if (!fixture) return;
    await Promise.allSettled(fixture.browsers.map(browser => browser.close()));
    await fixture.site.close();
    expect(fixture.errors).toEqual([]);
  });
}

export async function open(engine = 'chromium') {
  const browser = await browserEngines[engine].launch(launchOptions[engine]);
  fixture.browsers.push(browser);
  const page = await browser.newPage();
  page.on('pageerror', error => fixture.errors.push(`${engine}: ${error.message}`));
  page.on('websocket', () => fixture.errors.push(`${engine}: unexpected WebSocket`));
  await page.route('**/*', route => {
    const {origin} = new URL(route.request().url());
    if (origin === new URL(fixture.url).origin) return route.continue();
    fixture.errors.push(`${engine}: unexpected request to ${origin}`);
    return route.abort();
  });
  if (engine === 'webkit') await page.context().grantPermissions(['microphone']);
  if (process.env.PEER_NETWORK_LOOPBACK_ICE === '1') {
    await page.addInitScript(() => { window.peerNetworkTestLoopbackIce = true; });
  }
  await page.goto(fixture.url);
  await page.waitForFunction(() => window.networkTest && window.isSecureContext);
  if (engine === 'webkit') {
    // Playwright WebKit may withhold all host addresses until capture permission is exercised.
    await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      for (const track of stream.getTracks()) track.stop();
    });
  }
  return {browser, page, version: browser.version()};
}

export function join({page}) {
  return page.evaluate(() => window.networkTest.join());
}

export async function pair(a, b) {
  const invite = await a.page.evaluate(() => window.networkTest.room.createInvitation());
  const answer = await b.page.evaluate(value => window.networkTest.room.acceptInvitation(value), invite);
  await a.page.evaluate(value => window.networkTest.room.acceptAnswer(value), answer);
}

export const peersOf = ({page}) => page.evaluate(() => window.networkTest.peers());
export const poll = action => expect.poll(action, {timeout: 25_000, intervals: [75, 150, 500]});
export const connect = async (participants) => {
  const start = performance.now();
  const ids = await Promise.all(participants.map(join));
  // Supply just N-1 direct links. Remaining edges must be introduced in-band.
  const [first, second, ...rest] = participants;
  await pair(first, second);
  await poll(() => Promise.all([peersOf(first), peersOf(second)])).toEqual([[ids[1]], [ids[0]]]);
  const firstMs = performance.now() - start;
  for (const participant of rest) {
    await pair(first, participant);
    await poll(() => peersOf(participant)).toContain(ids[0]);
  }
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
