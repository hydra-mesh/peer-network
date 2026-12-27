import {chromium, expect} from '@playwright/test'
import {startTestSite} from '../tests/test-site.mjs'
import assert from 'node:assert/strict'

// Both peers run the same transient bundle. Keep the receiver's full window for compatibility.
const plugin = {
  name: 'pressure-experiments',
  transform(code, id) {
    if (!id.endsWith('/dist/transfer.js')) return
    const replace = (before, after) => {
      assert.equal(code.split(before).length, 2, before)
      code = code.replace(before, after)
    }
    replace('const pipelineThresholdMs = 90;', '')
    replace('const roundTrip =', `
      const pipelineThresholdMs = globalThis.early ? 35 : 90;
      globalThis.parts = 0;
      const roundTrip =`)
    replace('metadata.part = true;', '{ metadata.part = true; globalThis.parts++ }')
    replace('pending.length >= windowParts', 'pending.length >= (globalThis.narrow ? 8 : windowParts)')
    return code
  }
}
const {site, url} = await startTestSite([plugin])
const browsers = []
const pages = []
const latency = Number(process.env.LATENCY ?? 25)
const loss = Number(process.env.LOSS ?? 1)
const rounds = Number(process.env.ROUNDS ?? 2)
const cases = (process.env.CASES ?? 'base,early,both,narrow').split(',')
assert.ok(cases.every(c => ['base','early','both','narrow'].includes(c)))
assert.ok(loss >= 0 && loss <= 10 && latency >= 0 && latency <= 300)
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10)
try {
  for (let i=0;i<2;i++) {
    const browser = await chromium.launch({args:['--disable-features=WebRtcHideLocalIpsWithMdns','--autoplay-policy=no-user-gesture-required']})
    browsers.push(browser)
    const page = await browser.newPage()
    pages.push(page)
    await page.goto(url)
  }
  const session = await pages[0].context().newCDPSession(pages[0])
  await session.send('Network.enable')
  await session.send('Network.emulateNetworkConditionsByRule', {
    matchedNetworkConditions:[{urlPattern:'', packetLoss:loss, latency, downloadThroughput:-1, uploadThroughput:-1}]
  })
  for (let round=0; round<rounds; round++,cases.reverse()) {
    for (const name of cases) {
      try {
        const ids = await Promise.all(pages.map(page => page.evaluate(() => networkTest.join())))
        const invite = await pages[0].evaluate(() => networkTest.room.createInvitation())
        const answer = await pages[1].evaluate(v => networkTest.room.acceptInvitation(v), invite)
        await pages[0].evaluate(v => networkTest.room.acceptAnswer(v), answer)
        await Promise.all(pages.map(page => page.waitForFunction(() => networkTest.peers().length === 1)))
        await Promise.all(pages.map((page,i) => page.evaluate(id=>networkTest.sendTrack(id), ids[1-i])))
        await Promise.all(pages.map(page=>expect.poll(()=>page.evaluate(async()=> (await networkTest.inboundAudio()).received),{timeout:15000}).toBeGreaterThan(2)))
        const results = await Promise.all(pages.map((page,i)=>page.evaluate(async ({name,target})=>{
          globalThis.early = ['early','both'].includes(name)
          globalThis.narrow = ['narrow','both'].includes(name)
          const t = networkTest
          const initial = await t.inboundAudio()
          const workerUrl = URL.createObjectURL(new Blob([`
            const bytes = new Uint8Array(new WebAssembly.Memory({initial:512}).buffer)
            setInterval(()=>{ for(let k=0;k<bytes.length;k+=64) bytes[k]++ },12)
          `],{type:'text/javascript'}))
          const worker = new Worker(workerUrl)
          const timer = setInterval(()=>{
            const until = performance.now()+55
            while (performance.now()<until) Math.sqrt(performance.now())
          },250)
          try {
            const start = performance.now()
            const times = []
            async function echo() {
              for (let k=0;k<36;k++) {
                const before = performance.now()
                if (await t.room.request('echo',k,{target,timeoutMs:5000}) !== k) throw Error('Wrong reply')
                times.push(performance.now()-before)
                await new Promise(resolve=>setTimeout(resolve,20))
              }
            }
            const [file] = await Promise.all([t.sendFile(target,1024**2).then(()=>performance.now()-start), echo(), t.sendFrames(48)])
            const stats = await t.room.stats(target)
            const packets = (await t.inboundAudio()).received - initial.received
            return {packets,file:Math.round(file),rpc:Math.round(times.toSorted((a,b)=>a-b)[34]),parts:globalThis.parts,queued:stats.queuedBytes}
          } finally {
            clearInterval(timer)
            worker.terminate()
            URL.revokeObjectURL(workerUrl)
          }
        },{name,target:ids[1-i]})))
        for (const [i,page] of pages.entries()) {
          await page.waitForFunction(()=>networkTest.received.length && [...networkTest.audio.values()][0]?.length >= 48)
          const status = await page.evaluate(()=>{
            const frames = [...networkTest.audio.values()][0]
            const gaps = frames.slice(1).map((v,i)=>v.arrived-frames[i].arrived).sort((a,b)=>a-b)
            return {gap:Math.round(gaps[44]),count:frames.length,errors:networkTest.errors,files:networkTest.received.length}
          })
          assert.deepEqual(status.errors,[])
          assert.equal(status.files,1)
          assert.equal(status.count,48)
          assert.equal(results[i].queued,0)
          assert.ok(results[i].packets > 0)
          assert.ok(Number.isInteger(results[i].parts))
          results[i].gap = status.gap
        }
        console.log(JSON.stringify({version:browsers[0].version(),name,round,loss,latency,results}))
      } catch(error) {
        process.exitCode = 1
        console.log(JSON.stringify({name,round,loss,latency,error:error.message.slice(0,200)}))
      } finally {
        await Promise.all(pages.map(page=>page.evaluate(()=>networkTest.leave())))
        await Promise.all(pages.map(page=>page.waitForFunction(()=>Object.values(networkTest.resources()).every(n=>!n))))
      }
    }
  }
} finally {
  await Promise.all(browsers.map(b=>b.close()))
  site.close()
}
