// Short, same-host load profile. stdout is JSON so raw runs can be kept and compared.
import {chromium, expect} from '@playwright/test'
import {startTestSite} from '../tests/test-site.mjs'
import assert from 'node:assert/strict'
import {readFile,readdir} from 'node:fs/promises'
import {performance} from 'node:perf_hooks'

import {layoutPlugin} from './layout.mjs'
const layout = process.env.LAYOUT || 'shared'
const continuous = process.env.CONTINUOUS === '1'
const minutes = Number(process.env.STAGE_MINUTES ?? 0)
if (minutes !== 0) {
  assert.equal(process.env.PEER_NETWORK_ENDURANCE, '1', 'A staged run requires explicit endurance opt-in')
  assert.ok([15,60,240,720,1440,4320].includes(minutes), 'Unknown endurance stage')
  assert.equal(layout, 'shared')
}
const lab = await startTestSite(layout === 'shared' ? undefined : [layoutPlugin(layout)])
const browsers = [], pages = [], sessions = [], errors = [], result = []
const start = performance.now()
const percentile = (values, p) => values.toSorted((a,b) => a-b)[Math.ceil(values.length*p)-1]
// Process totals are snapshots. A process that exits between samples is excluded from CPU deltas.
async function processes(session) {
  const {processInfo} = await session.send('SystemInfo.getProcessInfo')
  const rows = await Promise.all(processInfo.map(async ({id,cpuTime}) => {
    const row = {id,cpuTime}
    if (process.platform === 'linux') {
      try {
        const path = '/proc/'+id
        row.rssKiB = Number((await readFile(path+'/status','utf8')).match(/VmRSS:\s+(\d+)/)?.[1])
        row.fds = (await readdir(path+'/fd')).length
      } catch { /* Optional OS metrics may be restricted or the process may have exited. */ }
    }
    return row
  }))
  return rows
}
function processSummary(start,end) {
  const sum = key => end.every(p=>Number.isFinite(p[key])) ? end.reduce((n,p)=>n+p[key],0) : null
  const baseline = new Map(start.map(p=>[p.id,p.cpuTime]))
  const cpuMs = end.reduce((n,p)=>n+(p.cpuTime-(baseline.get(p.id) ?? 0))*1000,0)
  return {cpuMs,processes:end.length,rssKiB:sum('rssKiB'),fds:sum('fds')}
}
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
  const monitors = await Promise.all(browsers.map(b=>b.newBrowserCDPSession()))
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
  const stages = ['warmup','idle','bulk','contention','bulk','idle']
  let started = performance.now(), ids
  let finished = false
  const profiles = process.env.SHORT ? ['idle','bulk'] : stages
  for (let pass = 0; !finished; pass++) {
    const profile = minutes ? (pass ? stages[1+(pass-1)%5] : 'warmup') : profiles[pass]
    const addedDelay = minutes && pass % 5 === 3 ? 25 : 0
    if (minutes) {
      await sessions[0].send('Network.enable')
      await sessions[0].send('Network.emulateNetworkConditionsByRule', {
        matchedNetworkConditions: [{urlPattern:'', packetLoss:loss, latency:latency+addedDelay, downloadThroughput:-1, uploadThroughput:-1}]
      })
    }
    if (!continuous || pass === 0) {
      ids = await Promise.all(pages.map(p => p.evaluate(() => networkTest.join())))
      const invitation = await pages[0].evaluate(() => networkTest.room.createInvitation())
      const answer = await pages[1].evaluate(v => networkTest.room.acceptInvitation(v), invitation)
      await pages[0].evaluate(v => networkTest.room.acceptAnswer(v), answer)
      await Promise.all(pages.map(p => p.waitForFunction(() => networkTest.peers().length === 1)))
    }
    const initial = await Promise.all(monitors.map(processes))
    const before = await Promise.all(sessions.map(snapshot))
    if (!continuous || pass === 0) {
      // Simultaneous media negotiation in both directions.
      await Promise.all(pages.map((p,i) => p.evaluate(id => networkTest.sendTrack(id), ids[1-i])))
    }
    const initialPackets = await Promise.all(pages.map(async p => {
      // Playwright waitForFunction can accept the Promise itself as truthy.
      const packets = () => p.evaluate(async () => (await networkTest.inboundAudio()).received)
      await expect.poll(packets, {timeout: 15000}).toBeGreaterThan(2)
      return packets()
    }))
    if (continuous && pass === 0) {
      await Promise.all(pages.map(page => page.evaluate(() => networkTest.monitorSession())))
      started = performance.now()
    }
    const duration = await Promise.all(pages.map((p,i) => p.evaluate(async ({target,profile,mib}) => {
      const t = networkTest, times = [], tasks = []
      const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().map(e => e.duration)))
      observer.observe({entryTypes:['longtask']})
      const lag = []
      let last = performance.now()
      const probe = setInterval(()=>{
        const now = performance.now()
        lag.push(Math.max(0,now-last-20))
        last = now
      },20)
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
        const {queuedBytes} = await t.room.stats(target)
        if (queuedBytes !== 0) throw Error('Application queue did not drain')
        return {fileMs,times,tasks,lag,queuedBytes}
      } finally {
        clearInterval(probe)
        clearInterval(timer)
        worker?.terminate()
        if (url) URL.revokeObjectURL(url)
        observer.disconnect()
      }
    },{target:ids[1-i],profile,mib})))
    const final = await Promise.all(monitors.map(processes))
    for (const [i,page] of pages.entries()) {
      await page.waitForFunction(() => [...networkTest.audio.values()][0]?.length >= 48)
      const received = await page.evaluate(async () => {
        const records = [...networkTest.audio.values()][0]
        const drift = records.map(r=>r.arrived-r.timestamp)
        const floor = Math.min(...drift)
        return {excess:drift.map(d=>d-floor), gaps:records.slice(1).map((v,i)=>v.arrived-records[i].arrived), files:networkTest.received.length,
          rtp:await networkTest.inboundAudio(), errors:networkTest.errors}
      })
      const {times,fileMs,tasks,lag} = duration[i]
      assert.ok(received.rtp.received > initialPackets[i], 'Inbound RTP stopped')
      assert.equal(received.files, fileMs === null ? 0 : 1)
      assert.equal(received.gaps.length,47)
      assert.deepEqual(received.errors,[])
      const {TaskDuration,JSHeapUsedSize} = await snapshot(sessions[i])
      result.push({profile,endpoint:i,fileMs,queuedBytes:duration[i].queuedBytes,rpcMs:[.5,.95,.99].map(p=>percentile(times,p)),
        lateFrames:[40,100,200].map(limit=>received.excess.filter(d=>d>limit).length),
        frameGapMs:[.5,.95,.99].map(p=>percentile(received.gaps,p)),rtp:received.rtp,
        system:processSummary(initial[i],final[i]),heapBytes:JSHeapUsedSize,
        lagMs:[.5,.95,.99].map(p=>percentile(lag,p)),mainThreadMs:(TaskDuration-before[i].TaskDuration)*1000,longTasks:tasks.length})
    }
    finished = minutes ? performance.now()-started >= minutes*60000 : pass+1 >= profiles.length
    if (continuous) {
      for (const [i,page] of pages.entries()) {
        const monitor = await page.evaluate(done => {
          const t = networkTest
          const failures = t.checkSession(done)
          t.audio.clear()
          t.received.length = 0
          return {failures, ...t.resources()}
        },finished)
        assert.deepEqual(monitor.failures,[])
        const sample = result[result.length-2+i]
        sample.session = {...monitor, ...await snapshot(sessions[i])}
        // Separate pending browser garbage from retained objects on the live link.
        if (pass % 25 === 0 || finished) {
          await sessions[i].send('HeapProfiler.collectGarbage')
          sample.liveAfterGc = await snapshot(sessions[i])
        }
      }
    }
    if (!continuous || finished) {
      await Promise.all(pages.map(p=>p.evaluate(()=>networkTest.leave())))
      for (const [i,page] of pages.entries()) {
        await page.waitForFunction(()=>Object.values(networkTest.resources()).every(n=>!n))
        assert.equal(await page.evaluate(()=>networkTest.receivers.filter(t=>t.readyState==='live').length),0)
        const gcStart = performance.now()
        await sessions[i].send('HeapProfiler.collectGarbage')
        result[result.length-2+i].forcedGcMs = performance.now()-gcStart
        result[result.length-2+i].closedSystem = processSummary(final[i],await processes(monitors[i]))
        result[result.length-2+i].afterClose = await snapshot(sessions[i])
      }
    }
    if (minutes) {
      assert.deepEqual(errors,[])
      console.log(JSON.stringify({version:browsers[0].version(),startupMs,pass,loss,latency:latency+addedDelay,mib,continuous,finished,
        elapsedMs:performance.now()-started,result:result.splice(0)}))
    }
  }
  assert.deepEqual(errors,[])
  if (!minutes) console.log(JSON.stringify({layout,version:browsers[0].version(),startupMs,loss,latency,mib,result}, null, 2))
} finally {
  await Promise.all(browsers.map(b=>b.close()))
  lab.site.close()
}
