import {access} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium, firefox, webkit} from 'playwright';
import {startTestSite} from './test-site.mjs';

// No address substitution, ICE preferences or network exemptions. Discovering
// an unsupported configuration is a reported outcome of this optional probe.
const path = process.env.PEER_NETWORK_CHROMIUM || '/usr/bin/chromium';
const profiles = {chromium, firefox, webkit, system: chromium};
const {site, url} = await startTestSite();
const mic = process.env.PEER_NETWORK_VIRTUAL_MIC === '1';

async function participant(profile, browsers, errors) {
  const options = profile === 'system' ? {executablePath: path} : {};
  if (mic && profiles[profile] === chromium) {
    options.args = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
  }
  if (mic && profiles[profile] === firefox) {
    options.firefoxUserPrefs = {
      'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true,
    };
  }
  const browser = await profiles[profile].launch(options);
  browsers.push(browser);
  const page = await browser.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('websocket', () => errors.push('unexpected WebSocket'));
  await page.goto(url);
  if (mic && profiles[profile] === webkit) await page.context().grantPermissions(['microphone']);
  const id = await page.evaluate(async useMic => {
    if (useMic) {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      for (const track of stream.getTracks()) track.stop();
    }
    return window.networkTest.join();
  }, mic);
  return {page, id, version: browser.version()};
}

async function probe(profile) {
  const browsers = [], errors = [];
  const result = {sender: 'chromium', receiver: profile, mic};
  try {
    const a = await participant('chromium', browsers, errors);
    const b = await participant(profile, browsers, errors);
    result.versions = [a.version, b.version];
    const start = performance.now();
    const step = async (node, method, value) => {
      const outcome = await node.page.evaluate(async ({method, value}) => {
        try {
          return {payload: await window.networkTest.room[method](value)};
        } catch (error) {
          return {code: error.code ?? error.name};
        }
      }, {method, value});
      if (outcome.code) {
        result.stage = method;
        result.code = outcome.code;
        if (!['unsupported', 'timeout'].includes(outcome.code)) process.exitCode = 1;
      }
      return outcome.payload;
    };
    const offer = await step(a, 'createInvitation');
    if (!offer) return;
    const answer = await step(b, 'acceptInvitation', offer);
    if (!answer) return;
    await step(a, 'acceptAnswer', answer);
    if (result.code) return;
    const nodes = [a, b];
    result.code = 'no-mutual-presence-within-10s';
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline) {
      const ids = await Promise.all(nodes.map(({page}) => page.evaluate(() => window.networkTest.peers())));
      if (ids[0][0] === b.id && ids[1][0] === a.id) {
        const echoes = await Promise.all(nodes.map(({page, id}, i) =>
          page.evaluate(({source, target}) => window.networkTest.room.request('echo', source, {target}),
            {source: id, target: nodes[1 - i].id})));
        if (!echoes.every((id, i) => id === nodes[i].id)) throw Error('Wrong echo');
        result.code = 'connected';
        break;
      }
      await delay(80);
    }
    result.elapsedMs = Math.round(performance.now() - start);
  } catch (error) {
    errors.push(error.message.split('\n')[0]);
  } finally {
    await Promise.allSettled(browsers.map(b => b.close()));
    if (errors.length) process.exitCode = 1;
    console.log(JSON.stringify({...result, errors}));
  }
}

try {
  for (const name of Object.keys(profiles)) {
    if (name === 'system' && !await access(path).then(() => true, () => false)) {
      console.log(JSON.stringify({receiver: name, code: 'not-installed'}));
      continue;
    }
    await probe(name);
  }
} finally {
  site.close();
}
