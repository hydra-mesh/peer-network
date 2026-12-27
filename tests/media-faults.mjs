// Optional production-build checks. Inject failures at browser API boundaries only.
import {chromium} from 'playwright'
import {build, preview} from 'vite'
import {mkdtemp, mkdir, writeFile, rm, symlink} from 'node:fs/promises'
import {resolve, join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'

const root = await mkdtemp(join(tmpdir(), 'peer-media-faults-'))
const browsers = []
let site
try {
  const org = join(root, 'node_modules', '@hydra-mesh')
  await mkdir(org, {recursive: true})
  await symlink(resolve('.'), join(org, 'peer-network'), 'dir')
  await writeFile(join(root, 'index.html'), `<!DOCTYPE html>
  <script type="module">
    import {connect} from '@hydra-mesh/peer-network'
    import {encodeQR, decodeQR} from '@hydra-mesh/peer-network/qr'
    import {encodeAudio, decodeAudio, listenAudio} from '@hydra-mesh/peer-network/acoustic'
    Object.assign(window, {connect, encodeQR, decodeQR, encodeAudio, decodeAudio, listenAudio})
  </script>`)
  await build({root, configFile: false, logLevel: 'error'})
  site = await preview({root, configFile: false, logLevel: 'error', preview: {host: '127.0.0.1', port: 0}})
  const url = 'http://127.0.0.1:' + site.httpServer.address().port
  const errors = []
  async function endpoint() {
    const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
    browsers.push(browser)
    const page = await browser.newPage()
    page.setDefaultTimeout(12000)
    page.on('pageerror', e => errors.push(e.message))
    page.on('websocket', () => errors.push('Unexpected WebSocket'))
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === url) return route.continue()
      errors.push('Unexpected external request')
      return route.abort()
    })
    await page.goto(url)
    await page.waitForFunction(() => window.connect)
    await page.evaluate(() => {
      window.start = () => {
        window.room = connect()
        window.messages = []
        room.onMessage(m => messages.push(m.data))
      }
      window.readQR = async png => {
        const image = new Image()
        image.src = png
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = image.width
        const context = canvas.getContext('2d')
        context.drawImage(image, 0, 0)
        return decodeQR(context.getImageData(0, 0, canvas.width, canvas.height))
      }
      window.fault = async mode => {
        const NativeWorker = Worker
        const NativeRecorder = MediaRecorder
        const getUserMedia = navigator.mediaDevices.getUserMedia
        const ac = new AudioContext({sampleRate: 48000})
        await ac.resume()
        const destination = ac.createMediaStreamDestination()
        const tone = ac.createOscillator()
        tone.connect(destination)
        tone.start()
        const controller = new AbortController()
        const events = []
        let recorder, workerUrl
        try {
          navigator.mediaDevices.getUserMedia = async () => destination.stream
          window.MediaRecorder = class extends NativeRecorder {
            start(...args) {
              recorder = this
              super.start(...args)
              events.push('record')
              if (mode === 'interrupt') setTimeout(() => controller.abort(), 50)
            }
          }
          window.Worker = class extends NativeWorker {
            constructor(...args) {
              events.push('start')
              if (destination.stream.active) events.push('live microphone at decode')
              if (mode === 'startup') throw new DOMException('Worker blocked by browser policy', 'SecurityError')
              if (mode === 'failure') {
                workerUrl = URL.createObjectURL(new Blob(['onmessage = () => { throw Error("Injected decoder failure") }'],
                  {type: 'text/javascript'}))
                args[0] = workerUrl
              }
              super(...args)
            }
            postMessage(...args) {
              events.push('decode')
              if (mode === 'messageerror') {
                queueMicrotask(() => this.dispatchEvent(new MessageEvent('messageerror')))
                return
              }
              if (mode === 'post') throw new DOMException('Data clone failed', 'DataCloneError')
              if (mode === 'malformed') {
                queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data: null})))
                return
              }
              super.postMessage(...args)
              if (mode === 'cancel') controller.abort()
            }
            terminate() {
              events.push('terminate')
              super.terminate()
            }
          }
          try {
            await listenAudio({recordMs: 750, signal: controller.signal, timeoutMs: 7000})
            throw Error('Unexpected successful decode')
          } catch (e) {
            if (e.name !== 'NetworkError') throw e
            return {code: e.code, events, state: recorder.state, tracks: destination.stream.getTracks().map(t => t.readyState)}
          }
        } finally {
          window.Worker = NativeWorker
          window.MediaRecorder = NativeRecorder
          navigator.mediaDevices.getUserMedia = getUserMedia
          if (workerUrl) URL.revokeObjectURL(workerUrl)
          tone.stop()
          await ac.close()
        }
      }
    })
    return page
  }
  const a = await endpoint(), b = await endpoint()
  async function verify(label) {
    for (const p of [a, b]) await p.waitForFunction(() => room.peers.length === 1)
    for (const p of [a, b]) await p.evaluate(text => room.send('proof', text), label)
    for (const p of [a, b]) await p.waitForFunction(text => messages.join() === text, label)
    for (const p of [a, b]) await p.evaluate(() => room.leave())
    console.log(label, 'bidirectional exchange passed')
  }

  for (const p of [a, b]) await p.evaluate(() => start())
  const offer = await a.evaluate(async () => location.href + await room.createInvitation())
  for (const [mode, code] of Object.entries({
    interrupt: 'aborted', startup: 'unsupported', failure: 'unsupported', messageerror: 'unsupported',
    post: 'unsupported', malformed: 'unsupported', cancel: 'aborted'
  })) {
    const result = await b.evaluate(mode => fault(mode), mode)
    console.log(mode, result)
    const events = mode === 'interrupt' ? ['record'] : mode === 'startup' ? ['record', 'start'] :
      ['record', 'start', 'decode', 'terminate']
    assert.deepEqual(result, {code, events, state: 'inactive', tracks: ['ended']})
  }
  // An outstanding invitation is still usable after the failed captures.
  const answer = await b.evaluate(async url => location.href + await room.acceptInvitation(url), offer)
  await a.evaluate(url => room.acceptAnswer(url), answer)
  await verify('URL fallback')

  for (const qrFirst of [true, false]) {
    for (const p of [a, b]) await p.evaluate(() => start())
    const invitation = await a.evaluate(async qr => {
      const offer = await room.createInvitation()
      return qr ? encodeQR(offer) : Array.from(encodeAudio(offer))
    }, qrFirst)
    const reply = await b.evaluate(async ({qrFirst, invitation}) => {
      const fragment = qrFirst ? await readQR(invitation) : decodeAudio(Float32Array.from(invitation))
      const packet = await room.acceptInvitation(fragment)
      return qrFirst ? Array.from(encodeAudio(packet)) : encodeQR(packet)
    }, {qrFirst, invitation})
    await a.evaluate(async ({qrFirst, reply}) => {
      const fragment = qrFirst ? decodeAudio(Float32Array.from(reply)) : await readQR(reply)
      await room.acceptAnswer(fragment)
    }, {qrFirst, reply})
    await verify(qrFirst ? 'QR offer and acoustic answer' : 'Acoustic offer and QR answer')
  }
  assert.deepEqual(errors, [])
} finally {
  for (const browser of browsers) await browser.close()
  if (site) await site.close()
  await rm(root, {force: true, recursive: true})
}
