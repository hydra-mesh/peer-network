import {wire} from '../tests/unit/simulated-peer.mjs'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {connect} from '../dist/index.js'
const {RTC} = wire()
const a = connect({rtc: RTC}), b = connect({rtc: RTC})
let received = 0
b.handleRequest('echo', ({data})=>data)
b.onAudioFrame(()=>received++)
b.onMessage(()=>received++)
await a.acceptAnswer(await b.acceptInvitation(await a.createInvitation()))
await flush()
const target = b.peerId
const frame = {data:new Uint8Array(640),sampleRate:16000,channels:1,timestamp:0}
for (const n of [500,5000]) {
  received = 0
  global.gc?.()
  const t = performance.now(), cpu=process.cpuUsage()
  for(let i=0;i<n;i++){
    await a.sendAudioFrame(frame,{target})
    await a.send('chat',i,{target})
    assert.equal(await a.request('echo',i,{target}),i)
    if(i%100===0)await flush()
  }
  await flush()
  assert.equal(received,n*2)
  const elapsed = process.cpuUsage(cpu)
  console.log(JSON.stringify({n,ms:Math.round(performance.now()-t),cpu:(elapsed.user+elapsed.system)/1000,heap:process.memoryUsage().heapUsed}))
}
await a.leave()
await b.leave()
