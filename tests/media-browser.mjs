// Bundle a fresh consumer through the public package exports. Replace physical devices only.
import {chromium} from 'playwright'
import {build, preview} from 'vite'
import {mkdtemp, mkdir, writeFile, rm, symlink} from 'node:fs/promises'
import {resolve, join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'

const root = await mkdtemp(join(tmpdir(), 'peer-media-'))
const browsers = []
let site
try {
  const org = join(root, 'node_modules', '@hydra-mesh')
  await mkdir(org, {recursive: true})
  await symlink(resolve('.'), join(org, 'peer-network'), 'dir')
  await writeFile(join(root, 'index.html'), `<!DOCTYPE html>
  <video muted playsinline></video>
  <script type="module">
    import {connect} from '@hydra-mesh/peer-network'
    import {encodeQR, decodeQR, scanQR} from '@hydra-mesh/peer-network/qr'
    import {encodeAudio, decodeAudio, playAudio, listenAudio} from '@hydra-mesh/peer-network/acoustic'
    Object.assign(window, {connect, encodeQR, decodeQR, scanQR, encodeAudio, decodeAudio, playAudio, listenAudio})
  </script>`)
  await build({root, configFile: false, logLevel: 'error'})
  site = await preview({root, configFile: false, logLevel: 'error', preview: {host: '127.0.0.1', port: 0}})
  const url = 'http://127.0.0.1:' + site.httpServer.address().port
  const errors = []
  async function endpoint() {
    const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
    browsers.push(browser)
    const page = await browser.newPage()
    page.setDefaultTimeout(10_000)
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
      window.preview = document.querySelector('video')
      window.camera = async src => {
        const image = new Image()
        image.src = src
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = image.width
        const context = canvas.getContext('2d')
        context.drawImage(image, 0, 0)
        const stream = canvas.captureStream(10)
        navigator.mediaDevices.getUserMedia = async () => stream
        const draw = setInterval(() => context.drawImage(image, 0, 0), 100)
        try { return await scanQR(preview, {timeoutMs: 4000}) }
        finally {
          clearInterval(draw)
          if (stream.active || preview.srcObject) throw Error('Camera leak')
        }
      }
      window.microphone = async samples => {
        const ac = new AudioContext({sampleRate: 48000})
        await ac.resume()
        const dest = ac.createMediaStreamDestination()
        const src = ac.createBufferSource()
        src.buffer = ac.createBuffer(1, samples.length, 48000)
        src.buffer.getChannelData(0).set(samples)
        src.connect(dest)
        navigator.mediaDevices.getUserMedia = async () => {
          src.start(ac.currentTime + .3)
          return dest.stream
        }
        try { return await listenAudio({recordMs: 2800, timeoutMs: 8000}) }
        finally {
          const leaked = dest.stream.active
          await ac.close()
          if (leaked) throw Error('Microphone leak')
        }
      }
    })
    return page
  }
  const a = await endpoint(), b = await endpoint()
  for (const mode of ['camera', 'microphone']) {
    for (const p of [a, b]) await p.evaluate(() => {
      window.room = connect()
      window.messages = []
      room.onMessage(m => messages.push(m.data))
    })
    for (const [sender, receiver] of [[a, b], [b, a]]) {
      const encoded = await sender.evaluate(async mode => {
        const packet = window.answer ?? await room.createInvitation()
        delete window.answer
        return mode === 'camera' ? encodeQR(packet) : Array.from(encodeAudio(packet))
      }, mode)
      await receiver.evaluate(async ({mode, encoded, offer}) => {
        const packet = await window[mode](encoded)
        if (offer) window.answer = await room.acceptInvitation(packet)
        else await room.acceptAnswer(packet)
      }, {mode, encoded, offer: sender === a})
    }
    for (const p of [a, b]) await p.waitForFunction(() => room.peers.length === 1)
    for (const p of [a, b]) await p.evaluate(() => room.send('proof', 'received'))
    for (const p of [a, b]) await p.waitForFunction(() => messages.join() === 'received')
    for (const p of [a, b]) await p.evaluate(() => room.leave())
    console.log(mode, 'paired, exchanged messages both ways and released devices')
  }
  await a.evaluate(async () => {
    const expect = async (operation, code) => {
      try { await operation() } catch (e) { if (e.code === code) return; throw e }
      throw Error('Missing ' + code)
    }
    const test = '#hm3=' + 'A'.repeat(136)
    const image = await encodeQR(test)
    for (let i = 0; i < 3; i++) {
      if (await camera(image) !== test) throw Error('Repeated scan returned different data')
    }
    const controller = new AbortController()
    let grantCamera
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => grantCamera = resolve)
    const pending = scanQR(preview, {signal: controller.signal})
    await expect(() => scanQR(preview), 'busy')
    controller.abort()
    await expect(() => pending, 'aborted')
    grantCamera({getTracks: () => []})
    await expect(() => playAudio(test, {timeoutMs: 50}), 'timeout')
    for (const start of [options => scanQR(preview, options), listenAudio]) {
      navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError') }
      await expect(() => start(), 'rejected')
      for (const code of ['aborted', 'timeout']) {
        const c = new AbortController()
        let grant, stopped = 0
        navigator.mediaDevices.getUserMedia = () => new Promise(resolve => grant = resolve)
        const result = start({signal: c.signal, timeoutMs: 60})
        if (code === 'aborted') c.abort()
        await expect(() => result, code)
        grant({getTracks: () => [{stop: () => stopped++}]})
        await new Promise(resolve => setTimeout(resolve, 10))
        if (stopped !== 1) throw Error('Late permission leaked a track')
      }
    }
  })
  assert.deepEqual(errors, [])
  console.log('Permission denial, cancellation, timeout and late grants OK')
} finally {
  for (const b of browsers) await b.close()
  if (site) await site.close()
  await rm(root, {force: true, recursive: true})
}
