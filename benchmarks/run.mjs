// Short, same-host load profile. stdout is JSON so raw runs can be kept and compared.
import {chromium} from 'playwright'
import {startTestSite} from '../tests/test-site.mjs'
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'

const lab = await startTestSite()
const browsers = [], pages = [], sessions = [], errors = [], result = []
const start = performance.now()
const percentile = (values, p) => values.toSorted((a,b) => a-b)[Math.ceil(values.length*p)-1]
async function snapshot(cdp) {
  const values = (await cdp.send('Performance.getMetrics')).metrics
  return Object.fromEntries(values.filter(x => ['JSHeapUsedSize','TaskDuration','Nodes','JSEventListeners'].includes(x.name))
    .map(x => [x.name, x.value]))
}
try {
  for (let i=0;i<2;i++) {
    const browser = await chromium.launch({args:['--disable-features=WebRtcHideLocalIpsWithMdns','--autoplay-policy=no-user-gesture-required']})
    browsers.push(browser)
    const page = await browser.newPage()
    pages.push(page)
    page.on('pageerror', e => errors.push(e.message))
    page.on('websocket', () => errors.push('Unexpected WebSocket'))
    await page.goto(lab.url)
    await page.waitForFunction(() => window.networkTest)
    const cdp = await page.context().newCDPSession(page)
    sessions.push(cdp)
    await cdp.send('Performance.enable')
  }
  const startupMs = Math.round(performance.now()-start)
  const loss = Number(process.env.LOSS ?? 0)
  const latency = Number(process.env.LATENCY ?? 0)
  const mib = Number(process.env.MIB ?? 4)
  assert.ok(Number.isInteger(mib) && mib >= 1 && mib <= 16)
  assert.ok(loss >= 0 && loss <= 10 && latency >= 0 && latency <= 300)
  if (loss || latency) {
    await sessions[0].send('Network.enable')
    await sessions[0].send('Network.emulateNetworkConditionsByRule', {
      matchedNetworkConditions: [{urlPattern:'', packetLoss:loss, latency, downloadThroughput:-1, uploadThroughput:-1}]
    })
  }
  for (const profile of process.env.SHORT ? ['idle','bulk'] : ['warmup','idle','bulk','contention','bulk','idle']) {
    const ids = await Promise.all(pages.map(p => p.evaluate(() => networkTest.join())))
    const invitation = await pages[0].evaluate(() => networkTest.room.createInvitation())
    const answer = await pages[1].evaluate(v => networkTest.room.acceptInvitation(v), invitation)
    await pages[0].evaluate(v => networkTest.room.acceptAnswer(v), answer)
    await Promise.all(pages.map(p => p.waitForFunction(() => networkTest.peers().length === 1)))
    const before = await Promise.all(sessions.map(snapshot))
    // Simultaneous media negotiation in both directions.
    await Promise.all(pages.map((p,i) => p.evaluate(id => networkTest.sendTrack(id), ids[1-i])))
    await Promise.all(pages.map(p => p.waitForFunction(async () => (await networkTest.inboundAudio()).received > 2)))
    const duration = await Promise.all(pages.map((p,i) => p.evaluate(async ({target,profile,mib}) => {
      const t = networkTest, times = [], tasks = []
      const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => e.duration)))
      observer.observe({entryTypes:['longtask']})
      let worker, timer, url
      if (profile === 'contention') {
        url = URL.createObjectURL(new Blob([`
          const heap = new WebAssembly.Memory({initial:512})
          const bytes = new Uint8Array(heap.buffer)
          setInterval(() => { for(let k=0;k<bytes.length;k+=64) bytes[k]++ }, 12)
        `], {type:'text/javascript'}))
        worker = new Worker(url)
        // Bounded main-thread stalls approximate rendering or model callbacks.
        timer = setInterval(() => {
          const until = performance.now()+55
          while (performance.now()<until) Math.sqrt(performance.now())
        }, 250)
      }
      try {
        const start = performance.now()
        const bulk = profile === 'bulk' || profile === 'contention'
        const transfer = bulk ? t.sendFile(target, mib*1024**2).then(() => performance.now()-start) : null
        const echo = async () => {
          for (let i=0;i<36;i++) {
            const sent = performance.now()
            if (await t.room.request('echo',i,{target, timeoutMs:5000}) !== i) throw Error('Wrong response')
            times.push(performance.now()-sent)
            await new Promise(resolve => setTimeout(resolve,20))
          }
        }
        const [fileMs] = await Promise.all([transfer,echo(),t.sendFrames(48)])
        return {fileMs,times,tasks}
      } finally {
        clearInterval(timer)
        worker?.terminate()
        if (url) URL.revokeObjectURL(url)
        observer.disconnect()
      }
    },{target:ids[1-i],profile,mib})))
    for (const [i,page] of pages.entries()) {
      await page.waitForFunction(() => [...networkTest.audio.values()][0]?.length >= 48)
      const received = await page.evaluate(async () => {
        const records = [...networkTest.audio.values()][0]
        return {gaps:records.slice(1).map((v,i)=>v.arrived-records[i].arrived), files:networkTest.received.length,
          rtp:await networkTest.inboundAudio(), errors:networkTest.errors}
      })
      const {times,fileMs,tasks} = duration[i]
      assert.equal(received.files, fileMs === null ? 0 : 1)
      assert.equal(received.gaps.length,47)
      assert.deepEqual(received.errors,[])
      const {TaskDuration} = await snapshot(sessions[i])
      result.push({profile,endpoint:i,fileMs,rpcMs:[.5,.95,.99].map(p=>percentile(times,p)),
        frameGapMs:[.5,.95,.99].map(p=>percentile(received.gaps,p)),rtp:received.rtp,
        mainThreadMs:(TaskDuration-before[i].TaskDuration)*1000,longTasks:tasks.length})
    }
    await Promise.all(pages.map(p=>p.evaluate(()=>networkTest.leave())))
    for (const [i,page] of pages.entries()) {
      await page.waitForFunction(()=>Object.values(networkTest.resources()).every(n=>!n))
      await sessions[i].send('HeapProfiler.collectGarbage')
      result[result.length-2+i].afterClose = await snapshot(sessions[i])
    }
  }
  assert.deepEqual(errors,[])
  console.log(JSON.stringify({version:browsers[0].version(),startupMs,loss,latency,mib,result}, null, 2))
} finally {
  await Promise.all(browsers.map(b=>b.close()))
  lab.site.close()
}
