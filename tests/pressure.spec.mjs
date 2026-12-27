import {expect, test} from '@playwright/test'
import {connect, echo, open, pair, peersOf, poll, setupBrowsers} from './browser-fixture.mjs'

setupBrowsers()

test('a failed audio offer retires one edge and a new pair can publish again', async () => {
  const nodes = await Promise.all([open(),open()])
  const {ids} = await connect(nodes)
  const index = Number(ids[0] > ids[1])
  const [a,b] = [nodes[index],nodes[1-index]]
  const target = ids[1-index]
  await a.page.evaluate(async target => {
    const pc = networkTest.room.transport.getPeers()[target].connection
    pc.createOffer = async () => { throw Error('audio device failed') }
    await networkTest.sendTrack(target)
  },target)
  await poll(()=>Promise.all(nodes.map(peersOf))).toEqual([[],[]])
  expect(await a.page.evaluate(()=>networkTest.errors.map(e=>e.code))).toEqual(['disconnected'])
  await pair(a,b)
  await poll(()=>peersOf(a)).toEqual([target])
  expect(await echo(a,target,'back')).toBe('back')
  expect(await a.page.evaluate(id=>networkTest.sendTrack(id,true),target))
    .toEqual({duplicate:'busy',attached:1})
  await poll(()=>b.page.evaluate(()=>networkTest.receivers.filter(t=>t.readyState==='live').length)).toBe(1)
  await Promise.all(nodes.map(node=>node.page.evaluate(()=>networkTest.leave())))
})

test('RPC spike, overload staircase and recovery have no lost or duplicated operations', async () => {
  test.skip(process.env.PEER_NETWORK_STRESS !== '1')
  test.setTimeout(180000)
  const [a,b] = await Promise.all([open(),open()])
  const {ids:[,target]} = await connect([a,b])
  await b.page.evaluate(()=>{
    window.executed = []
    networkTest.room.handleRequest('load',async ({data})=>{
      executed.push(data)
      await new Promise(resolve=>setTimeout(resolve,20))
      return data
    })
  })
  const results = await a.page.evaluate(async target=>{
    let serial = 0
    const rows = [], delivered = []
    for (const [phase,concurrency,batches] of [
      ['warm',4,4],['load',4,20],['spike',400,1],['return',4,10],
      ...[8,16,32,64,128,256,512,1024].map(n=>['step',n,3]),['recovery',4,20]
    ]) {
      const room = networkTest.room, latencies = []
      const start = performance.now()
      let busy = 0, rejected = 0, peak = 0, firstHealthyMs
      for (let b=0;b<batches;b++) {
        const batch = Array.from({length:concurrency},async ()=>{
          const data = serial++
          const at = performance.now()
          try {
            const result = await room.request('load',data,{target,timeoutMs:5000})
            if (result !== data) throw Error('Wrong echo')
            delivered.push(result)
            latencies.push(performance.now()-at)
          } catch(e) {
            if (e.code === 'busy') busy++
            else if (e.code === 'rejected') rejected++
            else throw e
          }
        })
        peak = Math.max(peak,room.bytesQueued)
        await Promise.all(batch)
        if (room.bytesQueued || room.actionsQueued) throw Error('Queue did not drain')
        firstHealthyMs ??= performance.now()-start
      }
      const elapsed = performance.now()-start
      latencies.sort((x,y)=>x-y)
      rows.push({phase,concurrency,batches,ok:latencies.length,busy,rejected,peak,
        p95:latencies[Math.ceil(latencies.length*.95)-1],perSecond:1000*latencies.length/elapsed,firstHealthyMs})
    }
    return {rows,delivered}
  },target)
  console.log('PRESSURE',JSON.stringify(results.rows))
  for (const row of results.rows) {
    expect(row.ok+row.busy+row.rejected).toBe(row.concurrency*row.batches)
    expect(row.busy).toBe(Math.max(0,row.concurrency-64)*row.batches)
    expect(row.ok).toBeGreaterThan(0)
    if (row.concurrency<=16) expect(row.rejected).toBe(0)
    expect(row.peak).toBeLessThanOrEqual(2*1024**2)
  }
  const executed = await b.page.evaluate(()=>executed)
  expect([...executed].sort((a,b)=>a-b)).toEqual(results.delivered.sort((a,b)=>a-b))
  expect(new Set(executed).size).toBe(executed.length)
  expect(await echo(a,target,'healthy')).toBe('healthy')
  await Promise.all([a,b].map(n=>n.page.evaluate(()=>networkTest.leave())))
  await poll(()=>Promise.all([a,b].map(n=>n.page.evaluate(()=>networkTest.resources()))))
    .toEqual([{connections:0,channels:0},{connections:0,channels:0}])
})
