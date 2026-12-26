import {deepEqual, equal, rejects} from 'node:assert/strict'
import {setImmediate, setTimeout as delay} from 'node:timers/promises'
import test from 'node:test'
import {RTCPeerConnection} from 'werift'
import {joinRoom} from '../../dist/index.js'
import {Transfers} from '../../dist/transfer.js'
import {startRelay} from '../relay.mjs'

const target = 'returning-peer'
const emptyFile = {name: 'empty', size: 0, read: () => { throw new Error('Empty file read') }}

// Use a loopback request action so disconnect timing depends only on the application's I/O.
function loopback() {
  let receive
  const commands = []
  const transfers = new Transfers({
    onReceive() {},
    onRequest(handler) { receive = handler },
    request(data, {metadata, signal}) {
      commands.push(metadata.op)
      return receive(data, {peerId: target, metadata, signal})
    }
  }, new AbortController().signal)
  return {transfers, commands}
}

test('departure releases a blocked reader and late bytes never reach the replacement peer', async () => {
  const {transfers, commands} = loopback()
  const reading = Promise.withResolvers()
  const bytes = Promise.withResolvers()
  const outcomes = []
  transfers.onTransfer(() => ({
    write() { outcomes.push('write') },
    close() { outcomes.push('close') },
    abort(error) { outcomes.push(error.code) }
  }))
  const first = transfers.send({
    name: 'stalled', size: 1,
    read() {
      reading.resolve()
      return bytes.promise
    }
  }, {target}).catch(error => error.code)
  await reading.promise
  transfers.disconnect(target)
  const retry = transfers.send(emptyFile, {target}).catch(error => error.code)
  equal(await retry, undefined)
  // Rejection must not depend on the caller eventually resolving its reader.
  equal(await first, 'transfer-interrupted')
  bytes.resolve(new Uint8Array([42]))
  await setImmediate()
  deepEqual(commands, ['begin', 'begin', 'end'])
  deepEqual(outcomes, ['transfer-interrupted', 'close'])
})

test('disconnect cannot abort a verified sink while its close is publishing', async () => {
  const {transfers} = loopback()
  const publishing = Promise.withResolvers()
  const completed = Promise.withResolvers()
  const events = []
  transfers.onTransfer(() => ({
    write() {},
    async close() {
      publishing.resolve()
      await completed.promise
      events.push('published')
    },
    abort() { events.push('aborted') }
  }))
  const result = transfers.send(emptyFile, {target}).catch(error => error.code)
  await publishing.promise
  transfers.disconnect(target)
  completed.resolve()
  await result
  await setImmediate()
  deepEqual(events, ['published'])
})

test('failure to publish still aborts the staged sink exactly once', async () => {
  const {transfers} = loopback()
  const events = []
  transfers.onTransfer(() => ({
    write() {},
    async close() { throw new Error('Storage unavailable') },
    abort(error) { events.push(error.code) }
  }))
  await rejects(transfers.send(emptyFile, {target}), {code: 'transfer-interrupted'})
  deepEqual(events, ['transfer-interrupted'])
})

test('cancelling discovery releases the room ID and relay subscriptions', {timeout: 10_000}, async t => {
  const {relay, url} = await startRelay()
  t.after(() => relay.close())
  const config = {
    roomId: crypto.randomUUID(), secret: 'a'.repeat(32),
    signallingUrls: [url], iceServers: [], rtcPolyfill: RTCPeerConnection
  }
  const controller = new AbortController()
  // Interrupt a real join after signalling starts, not just a pre-aborted call.
  relay.wss.once('connection', socket => socket.once('message', () => controller.abort()))
  await rejects(joinRoom({...config, signal: controller.signal, waitForPeerMs: 5000}), {code: 'aborted'})
  const room = await joinRoom(config)
  // Check retention directly. Silence alone cannot distinguish a dormant callback from removal.
  room.onMessage(() => {})
  equal(room.messages.listeners.size, 1)
  const leaving = room.leave()
  equal(room.leave(), leaving)
  await leaving
  deepEqual(room.peers, [])
  equal(room.messages.listeners.size, 0)
  room.onMessage(() => {})
  equal(room.messages.listeners.size, 0)
  await rejects(room.send('late', null), {code: 'closed'})

  // Relay-side unsubscribe/close processing can lag the local leave promise.
  const deadline = Date.now() + 2000
  while (relay.getSubscriberCount() && Date.now() < deadline) await delay(20)
  equal(relay.getSubscriberCount(), 0)
})

test('late acceptance after disconnect releases the old sink without affecting a new transfer', async () => {
  const {transfers} = loopback()
  const offer = Promise.withResolvers()
  const events = []
  const unsubscribe = transfers.onTransfer(() => offer.promise)
  const pending = transfers.send(emptyFile, {target})
  transfers.disconnect(target)
  await rejects(pending, {code: 'transfer-interrupted'})
  unsubscribe()
  transfers.onTransfer(() => ({write() {}, close() { events.push('new') }}))
  await transfers.send(emptyFile, {target})
  offer.resolve({
    write() {},
    close() { events.push('old') },
    abort(error) { events.push(error.code) }
  })
  await setImmediate()
  deepEqual(events, ['new', 'transfer-interrupted'])
})
