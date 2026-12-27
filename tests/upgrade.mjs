// Alternate upgrades and rollbacks with one participant continuously present.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {chromium, expect} from '@playwright/test'
import {startTestSite} from './test-site.mjs'

const baseline = 'b776176739f167152a83807e9269157127821dfd'
const root = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/')
const loaded = new Set()
// Serve historical dist modules with the same test app and installed dependencies.
const previous = {
  name: 'previous-build',
  enforce: 'pre',
  load(id) {
    if (!id.startsWith(root + 'dist/') || !id.endsWith('.js')) return
    const path = id.slice(root.length)
    loaded.add(path)
    return execFileSync('git', ['show', baseline + ':' + path], {cwd:root, encoding:'utf8'})
  },
}
const sites = {}
const browsers = []
const pages = []
const errors = []

async function replace(i, version) {
  const page = pages[i]
  await page.goto(sites[version].url)
  const id = await page.evaluate(() => networkTest.join())
  assert.ok(!ids.has(id))
  ids.add(id)
  return id
}

async function exchange(a, b, step) {
  const left = await a.evaluate(()=>networkTest.room.peerId)
  const right = await b.evaluate(()=>networkTest.room.peerId)
  const offer = await a.evaluate(()=>networkTest.room.createInvitation())
  const answer = await b.evaluate(value=>networkTest.room.acceptInvitation(value),offer)
  await a.evaluate(value=>networkTest.room.acceptAnswer(value),answer)
  const directions = [[a,right],[b,left]]
  await Promise.all(directions.map(([page,id])=>page.waitForFunction(id=>
    networkTest.peers().length === 1 && networkTest.peers()[0] === id,id)))
  await Promise.all(directions.map(async ([page,target])=>{
    const echo = await page.evaluate(async ({target,step})=>{
      const t = networkTest
      await t.room.send('upgrade',step,{target})
      await t.sendFrames(1)
      await t.sendFile(target,262145,undefined,step+'.bin')
      await t.sendTrack(target)
      return t.room.request('echo',step,{target})
    }, {target,step})
    assert.equal(echo,step)
  }))
  for (const [page,target] of directions) {
    await page.waitForFunction(()=>networkTest.receivers.some(t=>t.readyState === 'live' && !t.muted))
    await expect.poll(()=>page.evaluate(async ()=>(await networkTest.inboundAudio()).received),
      {timeout:15000}).toBeGreaterThan(2)
    const result = await page.evaluate(()=>({
      files:networkTest.received.map(file=>file.name),
      messages:networkTest.messages,
      frames:[...networkTest.audio].map(([id,f])=>[id,f.map(x=>x.bytes)]),
      tracks:networkTest.receivers.length,
      errors:networkTest.errors,
    }))
    assert.deepEqual(result, {files:[step+'.bin'], messages:[{peerId:target,topic:'upgrade',data:step}],
      frames:[[target,[640]]], tracks:1, errors:[]})
  }
}

const ids = new Set()
try {
  sites.old = await startTestSite([previous])
  for (const name of ['index','transport','rtc-audio','mesh','transfer'])
    assert.ok(loaded.has('dist/'+name+'.js'), 'Missing old module '+name)
  sites.current = await startTestSite()
  for (let i=0;i<2;i++) {
    const browser = await chromium.launch({args:['--disable-features=WebRtcHideLocalIpsWithMdns',
      '--autoplay-policy=no-user-gesture-required']})
    browsers.push(browser)
    const page = await browser.newPage()
    pages.push(page)
    page.on('pageerror', e=>errors.push(e.message))
    page.on('websocket', ()=>errors.push('Unexpected WebSocket'))
    await replace(i,'old')
  }
  const versions = ['old','old']
  for (const [step,i,version] of [
    ['baseline',1,'current'],['upgrade',0,'current'],['current',1,'old'],['rollback',0,'old'],['restored',1,null],
  ]) {
    await exchange(...pages,step)
    await pages[i].evaluate(()=>networkTest.leave())
    for (const page of pages) {
      await page.waitForFunction(()=>networkTest.peers().length === 0 &&
        Object.values(networkTest.resources()).every(n=>!n) &&
        networkTest.receivers.every(t=>t.readyState === 'ended'))
      assert.deepEqual(await page.evaluate(()=>networkTest.errors),[])
    }
    assert.deepEqual(errors,[])
    console.log(step, ...versions, 'passed')
    const survivor = pages[1-i]
    if (!version) {
      await survivor.evaluate(()=>networkTest.leave())
      break
    }
    await survivor.evaluate(()=>networkTest.resetRound())
    versions[i] = version
    await replace(i,version)
  }
} finally {
  await Promise.allSettled(browsers.map(b=>b.close()))
  for (const site of Object.values(sites)) site.site.close()
}
