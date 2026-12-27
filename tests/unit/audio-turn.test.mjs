import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {AudioSession} from '../../dist/rtc-audio.js'

const stream = {getAudioTracks: () => [{}]}
for (const coordinator of [true,false]) {
  test('stalled audio turn terminates once and ignores late work, coordinator=' + coordinator, async t => {
    t.mock.timers.enable({apis:['setTimeout']})
    const offer = Promise.withResolvers()
    const errors = [], sent = [], applied = []
    const pc = {addTrack(){return {}},createOffer:()=>offer.promise,
      async setLocalDescription(value){applied.push(value)}}
    const audio = new AudioSession(pc, coordinator, msg=>sent.push(msg.op), ()=>{}, e=>errors.push(e.code))
    audio.add(stream)
    await flush()
    t.mock.timers.tick(9999)
    assert.deepEqual(errors,[])
    t.mock.timers.tick(1)
    assert.deepEqual(errors,['timeout'])
    assert.equal(pc.ontrack,null)
    offer.resolve({type:'offer',sdp:'late'})
    await flush()
    assert.deepEqual(applied,[])
    assert.deepEqual(sent,coordinator?[]:['request'])
    t.mock.timers.tick(20000)
    assert.deepEqual(errors,['timeout'])
    audio.close()
  })
}

test('rejected WebRTC negotiation reports once without leaving a stale timer', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const errors = []
  const pc = {addTrack(){return {}}, async createOffer(){throw Error('device lost')}}
  const audio = new AudioSession(pc,true,()=>{},()=>{},e=>errors.push(e.code))
  audio.add(stream)
  await flush()
  t.mock.timers.tick(20000)
  assert.deepEqual(errors,['disconnected'])
  assert.equal(pc.ontrack,null)
})
