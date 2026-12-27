// Optional Linux browser matrix. Each participant uses its own browser process.
// No ICE address rewriting or external discovery. See docs/platform.md.
import {chromium, firefox, webkit} from 'playwright'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {startTestSite} from './test-site.mjs'

const engines = {chromium, firefox, webkit}
const {site, url} = await startTestSite([{
  name: 'capture-probes',
  transform(code, id) {
    if (!id.endsWith('/tests/browser-harness.js')) return
    return code + `
      import {scanQR} from '@hydra-mesh/peer-network/qr'
      import {listenAudio} from '@hydra-mesh/peer-network/acoustic'
      window.probes = {scanQR, listenAudio}
    `
  }
}])

async function launch(name) {
  if (name === 'esr') {
    // Official Firefox builds use BiDi. Playwright's Firefox needs its own patches.
    const load = createRequire(resolve(process.env.PEER_NETWORK_TOOLS || '.', 'package.json'))
    const puppeteer = load('puppeteer-core')
    assert.ok(process.env.FIREFOX_ESR)
    return puppeteer.launch({browser:'firefox', executablePath:process.env.FIREFOX_ESR,
      extraPrefsFirefox:{'media.peerconnection.ice.obfuscate_host_addresses': false}})
  }
  if (name === 'stable' || name === 'beta') {
    const executablePath = process.env['CHROME_'+name.toUpperCase()]
    assert.ok(executablePath)
    return chromium.launch({executablePath, args:['--disable-features=WebRtcHideLocalIpsWithMdns']})
  }
  assert.ok(Object.hasOwn(engines, name))
  return engines[name].launch({
    chromium:{args:['--disable-features=WebRtcHideLocalIpsWithMdns']},
    firefox:{firefoxUserPrefs:{'media.peerconnection.ice.obfuscate_host_addresses':false}}
  }[name])
}

// Exercise missing browser APIs and denied access, then restore each descriptor.
async function captureFailures() {
  const {scanQR, listenAudio} = window.probes
  const missing = ['Worker','MediaRecorder','OfflineAudioContext'].filter(k=>typeof window[k] === 'undefined')
  const camera = document.createElement('video')
  const result = []
  async function check(object, key, value, action) {
    const original = Object.getOwnPropertyDescriptor(object, key)
    try {
      Object.defineProperty(object, key, {configurable:true, value})
      await action()
      result.push('unexpected-success')
    } catch (e) {
      result.push(e.code ?? e.name)
    } finally {
      if (original) Object.defineProperty(object, key, original)
      else delete object[key]
    }
  }
  for (const key of ['Worker','MediaRecorder','OfflineAudioContext']) {
    await check(window, key, undefined, () => listenAudio())
  }
  for (const action of [() => scanQR(camera), () => listenAudio()]) {
    await check(navigator, 'mediaDevices', undefined, action)
    await check(navigator, 'mediaDevices', {
      getUserMedia: async () => { throw new DOMException('Denied', 'NotAllowedError') }
    }, action)
  }
  return {result, missing, attached:!!camera.srcObject}
}

async function probe(names) {
  const browsers = [], pages = [], errors = [], versions = []
  const all = fn => Promise.all(pages.map(fn))
  try {
    for (const name of names) {
      const browser = await launch(name)
      browsers.push(browser)
      versions.push(await browser.version())
      const page = await browser.newPage()
      pages.push(page)
      page.on('pageerror', e => errors.push(e.message))
      if (name !== 'esr') page.on('websocket', () => errors.push('Unexpected WebSocket'))
      if (name === 'webkit') await page.context().grantPermissions(['microphone'])
      await page.goto(url)
      await page.waitForFunction(() => window.isSecureContext && !!window.probes)
      if (name === 'webkit') await page.evaluate(async () => {
        const stream = await navigator.mediaDevices.getUserMedia({audio:true})
        stream.getTracks().forEach(track => track.stop())
      })
      const failures = await page.evaluate(captureFailures)
      if (failures.missing.length) console.log({name,missing:failures.missing})
      assert.equal(failures.attached,false)
      assert.deepEqual(failures.result, ['unsupported','unsupported','unsupported',
        'unsupported','rejected','unsupported',failures.missing.length ? 'unsupported' : 'rejected'], name+' capture checks')
    }
    const ids = await all(page => page.evaluate(() => networkTest.join()))
    for (const next of pages.slice(1)) {
      const offer = await pages[0].evaluate(() => networkTest.room.createInvitation())
      const answer = await next.evaluate(value => networkTest.room.acceptInvitation(value), offer)
      await pages[0].evaluate(value => networkTest.room.acceptAnswer(value), answer)
    }
    for (const [i, page] of pages.entries()) {
      await page.evaluate(count => { window.expectedPeers = count }, ids.length-1)
      await page.waitForFunction(() => networkTest.peers().length === window.expectedPeers)
      assert.deepEqual(await page.evaluate(() => networkTest.peers()), ids.filter(id=>id!==ids[i]).sort())
    }
    await all((page,i) => page.evaluate(async ({i, ids}) => {
      const t = networkTest, target = ids[(i+1)%ids.length]
      await t.room.send('hello', i)
      for (const peer of t.peers()) {
        if (await t.room.request('echo',i,{target:peer}) !== i) throw Error('Wrong echo')
      }
      await t.sendFile(target,262145)
      await t.sendFrames(3)
    }, {i,ids}))
    for (const [i, page] of pages.entries()) {
      await page.waitForFunction(() => networkTest.messages.length >= window.expectedPeers && networkTest.audio.size >= window.expectedPeers && [...networkTest.audio.values()].every(list=>list.length >= 3))
      const state = await page.evaluate(() => ({
        sources:networkTest.messages.map(m=>m.peerId).sort(),
        files:networkTest.received.map(file=>file.size),
        audio:[...networkTest.audio.values()].map(list=>list.length),
        errors:networkTest.errors
      }))
      assert.deepEqual(state, {sources:ids.filter(id=>id!==ids[i]).sort(),
        files:[262145], audio:Array(ids.length-1).fill(3), errors:[]})
    }
    await all(page=>page.evaluate(()=>networkTest.leave()))
    await all(page=>page.waitForFunction(()=>Object.values(networkTest.resources()).every(n=>!n)))
    assert.deepEqual(errors,[])
    console.log(JSON.stringify({names,versions,ok:true}))
  } catch (e) {
    console.error(JSON.stringify({names,versions,ok:false,errors}),e)
    process.exitCode = 1
  } finally {
    await Promise.allSettled(browsers.map(b=>b.close()))
  }
}

try {
  const groups = process.argv.slice(2)
  for (const group of groups.length ? groups : ['chromium,chromium','firefox,firefox','webkit,webkit','chromium,firefox,webkit']) {
    const names = group.split(',')
    assert.ok(names.length >= 2 && names.length <= 4)
    await probe(names)
  }
} finally {
  site.close()
}
