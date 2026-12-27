// Short same-host PCM benchmark. No microphone or speaker needed.
import assert from 'node:assert/strict'
import {chromium} from 'playwright'
import {startTestSite} from '../tests/test-site.mjs'
import {layoutPlugin} from './layout.mjs'

const options = {
  loss: Number(process.env.LOSS ?? 1),
  latency: Number(process.env.LATENCY ?? 25),
  kib: Number(process.env.KIB ?? 512),
  rounds: Number(process.env.ROUNDS ?? 2),
}
assert.ok(options.loss >= 0 && options.loss <= 10 && options.latency >= 0 && options.latency <= 200)
assert.ok(Number.isInteger(options.kib) && options.kib >= 1 && options.kib <= 4096)
assert.ok(Number.isInteger(options.rounds) && options.rounds >= 1 && options.rounds <= 5)
const cases = ['shared', 'priority', 'bounded', 'fresh', 'combined', 'file', 'pcm']
const chosen = process.env.CASES?.split(',') ?? cases
assert.ok(chosen.every(c => cases.includes(c)))
const browsers = []
const errors = []
const launch = async () => {
  const b = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
  browsers.push(b)
  return b
}
const cpu = async session => (await session.send('SystemInfo.getProcessInfo')).processInfo
const diff = (from, to) => Math.round(to.reduce((sum, p) =>
  sum + p.cpuTime - (from.find(v => v.id === p.id)?.cpuTime ?? 0), 0) * 1000)
const stats = values => {
  const sorted = values.toSorted((a, b) => a - b)
  return [.5, .95, .99].map(q => sorted.length ? +sorted[Math.ceil(q * sorted.length) - 1].toFixed(2) : null)
}

// This function runs on the transmitting page. Capture uses a fixed synthetic clock.
// Each queued frame carries its originally scheduled time even if dispatch stalls.
async function send({name, phase, count, size, target}) {
  const t = networkTest
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const now = () => performance.timeOrigin + performance.now()
  const origin = now()
  const policy = phase === 'mixed' ? name : 'shared'
  const pcm = []
  const rpc = []
  const dropped = []
  let highWater = 0
  let next = 0
  let fileMs
  const mixed = phase === 'mixed'
  const transfer = mixed ? t.sendFile(target, size).then(() => { fileMs = now() - origin }) : null
  const burst = async () => {
    const start = now()
    for (let i = 0; i < 4; i++) {
      const value = rpc.length
      rpc.push(t.room.request('echo', value, {target, timeoutMs: 12000}).then(answer => {
        if (answer !== value) throw Error('Wrong echo')
        return now() - start
      }))
      // A caller draining a burst in small steps yields between submissions.
      await pause(3)
    }
  }
  const pump = async () => {
    while (next < count) {
      const due = origin + next * 20
      if (due > now()) {
        await pause(Math.max(1, due - now()))
        continue
      }
      if (mixed && next <= 20 && now() >= origin + 400) await pause(130)
      const pending = []
      const start = next
      const end = Math.min(count, 1 + Math.floor((now() - origin) / 20))
      for (; next < end; next++) {
        if (['bounded','combined'].includes(policy) && pending.length === 3) dropped.push(pending.shift())
        pending.push(next)
      }
      highWater = Math.max(highWater, pending.length)
      const bursts = mixed ? [0,20,40].filter(i => i >= start && i < next) : []
      const first = ['priority','combined'].includes(policy)
      if (!first) for (const _ of bursts) await burst()
      for (const index of pending) {
        const timestamp = origin + index * 20
        const submitted = now()
        if (['fresh','combined'].includes(policy) && submitted - timestamp > 60) {
          dropped.push(index)
          continue
        }
        await t.room.sendAudioFrame({
          data: new Uint8Array(640).fill(index), sampleRate: 16000, channels: 1, timestamp,
        }, {target})
        pcm.push({index, timestamp, submitted})
      }
      if (first) for (const _ of bursts) await burst()
    }
    return Promise.all(rpc)
  }
  const [, rtts] = await Promise.all([transfer, pump()])
  return {origin, pcm, rtts, dropped, highWater, fileMs}
}

function evaluate(sent, records, count) {
  assert.equal(records.length, sent.pcm.length)
  assert.deepEqual([...sent.dropped, ...sent.pcm.map(v => v.index)].sort((a,b) => a-b),
    Array.from({length: count}, (_, i) => i))
  const ages = [], delivery = [], gaps = [], jitter = []
  for (const [i, record] of records.entries()) {
    const source = sent.pcm[i]
    assert.equal(record.timestamp, source.timestamp)
    assert.equal(record.index, source.index)
    assert.equal(record.sampleRate, 16000)
    assert.equal(record.channels, 1)
    assert.equal(record.bytes, 640)
    ages.push(record.epoch - record.timestamp)
    delivery.push(record.epoch - source.submitted)
    if (i) {
      const gap = record.epoch - records[i-1].epoch
      gaps.push(gap)
      jitter.push(Math.abs(gap - (record.timestamp - records[i-1].timestamp)))
    }
  }
  const buffers = [40,100,200].map(ms => {
    const playable = new Set(sent.pcm.filter((_,i) => ages[i] <= ms).map(v => v.index))
    let streak = 0, longest = 0
    for (let i=0; i<count; i++) {
      streak = playable.has(i) ? 0 : streak + 1
      longest = Math.max(longest, streak)
    }
    return {ms, late: ages.filter(v=>v>ms).length, missed: count-playable.size, longestMs: longest*20}
  })
  return {offered:count, submitted:records.length, dropped:sent.dropped.length, highWater:sent.highWater,
    ageMs:stats(ages), deliveryMs:stats(delivery), gapMs:stats(gaps), jitterMs:stats(jitter), buffers}
}

async function run(pair, monitors, name, round) {
  const layout = ['file','pcm'].includes(name) ? name : 'shared'
  const site = await startTestSite(layout === 'shared' ? undefined : [layoutPlugin(layout)])
  const pages = []
  try {
    for (const browser of pair) {
      const page = await browser.newPage()
      pages.push(page)
      page.on('pageerror', e => errors.push(e.message))
      page.on('websocket', () => errors.push('Unexpected WebSocket'))
      await page.goto(site.url)
    }
    const [a,b] = pages
    const [sender,target] = await Promise.all(pages.map(p => p.evaluate(()=>networkTest.join())))
    await b.evaluate(() => {
      networkTest.indices = []
      networkTest.room.onAudioFrame(({data}) => {
        networkTest.indices.push(data.every(v => v === data[0]) ? data[0] : -1)
      })
    })
    const invite = await a.evaluate(()=>networkTest.room.createInvitation())
    const answer = await b.evaluate(value=>networkTest.room.acceptInvitation(value), invite)
    await a.evaluate(value=>networkTest.room.acceptAnswer(value), answer)
    await Promise.all(pages.map(p=>p.waitForFunction(()=>networkTest.peers().length === 1)))
    const cdp = await a.context().newCDPSession(a)
    await cdp.send('Network.enable')
    const result = {name, round, version: pair[0].version(), ...options}
    let offset = 0
    for (const [phase, count] of [['baseline',10],['mixed',60],['recovery',15]]) {
      const mixed = phase === 'mixed'
      await cdp.send('Network.emulateNetworkConditionsByRule', {
        matchedNetworkConditions: [{urlPattern:'', packetLoss:mixed ? options.loss : 0,
          latency:mixed ? options.latency : 0, downloadThroughput:-1, uploadThroughput:-1}],
      })
      const before = await Promise.all(monitors.map(cpu))
      const size = options.kib * 1024
      const sent = await a.evaluate(send, {name, phase, count, size, target})
      const end = offset + sent.pcm.length
      await b.waitForFunction(({sender,end}) => (networkTest.audio.get(sender)?.length ?? 0) >= end, {sender,end})
      const after = await Promise.all(monitors.map(cpu))
      const records = await b.evaluate(({sender,offset}) => (networkTest.audio.get(sender) ?? []).slice(offset)
        .map((r,i)=>({...r,index:networkTest.indices[offset+i],epoch:performance.timeOrigin+r.arrived})), {sender,offset})
      const metrics = evaluate(sent, records, count)
      if (mixed) {
        if (['combined','bounded'].includes(name)) assert.ok(sent.highWater <= 3)
        if (['combined','fresh'].includes(name)) assert.ok(sent.pcm.every(v=>v.submitted-v.timestamp <= 60))
        assert.equal(sent.rtts.length, 12)
        assert.deepEqual(await b.evaluate(()=>networkTest.received.map(x=>x.size)), [size])
        metrics.fileMs = Math.round(sent.fileMs)
        metrics.mibPerSecond = +(size/1024**2*1000/sent.fileMs).toFixed(3)
        metrics.rpcMs = stats(sent.rtts)
      } else {
        assert.equal(metrics.submitted, count)
        assert.equal(await b.evaluate(target=>networkTest.room.request('echo', 42, {target}),sender),42)
      }
      metrics.cpuMs = before.map((row,i)=>diff(row,after[i]))
      result[phase] = metrics
      offset = end
    }
    assert.equal(await b.evaluate(sender=>networkTest.audio.get(sender).length,sender),offset)
    await Promise.all(pages.map(p=>p.evaluate(()=>networkTest.leave())))
    for (const p of pages) {
      await p.waitForFunction(()=>Object.values(networkTest.resources()).every(n=>!n))
      assert.deepEqual(await p.evaluate(()=>networkTest.errors), [])
    }
    assert.deepEqual(errors, [])
    console.log(JSON.stringify(result))
  } finally {
    await Promise.allSettled(pages.map(p=>p.close()))
    site.site.close()
  }
}
try {
  const pair = [await launch(),await launch()]
  const monitors = await Promise.all(pair.map(b=>b.newBrowserCDPSession()))
  for (let round=1; round<=options.rounds; round++) {
    for (const name of round%2 ? chosen : chosen.toReversed()) await run(pair,monitors,name,round)
  }
} finally {
  await Promise.allSettled(browsers.map(b=>b.close()))
}
