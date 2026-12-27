import {equal} from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp, mkdir, readFile, writeFile, rm} from 'node:fs/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {chromium} from 'playwright'
import {build, preview} from 'vite'

const repo = fileURLToPath(new URL('../', import.meta.url))
const scratch = await mkdtemp(fileURLToPath(new URL('../../.peer-network-consumers-', import.meta.url)))
const sha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: repo, encoding: 'utf8'}).trim()
const dependency = process.env.PEER_NETWORK_GIT_SPEC ?? `git+${pathToFileURL(repo).href}#${sha}`
const archive = process.env.PEER_NETWORK_ARCHIVE ?? join(scratch, JSON.parse(execFileSync('npm', [
  'pack', '--json', '--ignore-scripts', '--pack-destination', scratch
], {cwd: repo}))[0].filename)
const browsers = [], unexpected = []
const servers = []

async function consumer(extension) {
  const directory = join(scratch, extension)
  await mkdir(directory)
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    private: true, type: 'module',
    dependencies: {'@hydra-mesh/peer-network': extension === 'js' ? dependency : pathToFileURL(archive).href}
  }))
  const readme = await readFile(join(repo, 'README.md'), 'utf8')
  const example = readme.split('```js\n')[1].split('```')[0]
  const source = example + `
export {encodeQR, decodeQR} from '@hydra-mesh/peer-network/qr'
export {encodeAudio, decodeAudio} from '@hydra-mesh/peer-network/acoustic'
`
  await writeFile(join(directory, `main.${extension}`), source)
  await writeFile(join(directory, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Consumer</title>
<script type="module">
import * as api from './main.${extension}'
window.consumer = api
</script>`)
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {cwd: directory, stdio: 'inherit'})
  if (extension === 'ts') {
    await writeFile(join(directory, 'participant.ts'), await readFile(join(repo, 'examples/participant.ts')))
    execFileSync(process.execPath, [
      join(repo, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
      '--skipLibCheck', '--module', 'NodeNext', '--target', 'ES2022', 'main.ts', 'participant.ts'
    ], {cwd: directory, stdio: 'inherit'})
  }
  await build({root: directory, configFile: false, logLevel: 'error'})
  const site = await preview({
    root: directory, configFile: false, logLevel: 'error', preview: {host: '127.0.0.1', port: 0}
  })
  servers.push(site)
  const {port} = site.httpServer.address()
  const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
  browsers.push(browser)
  const page = await browser.newPage()
  page.on('websocket', () => unexpected.push('WebSocket'))
  page.on('pageerror', e => unexpected.push(e.message))
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === 'http://127.0.0.1:' + port) return route.continue()
    unexpected.push('external request')
    return route.abort()
  })
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.waitForFunction(() => window.consumer && window.isSecureContext)
  return page
}

try {
  const pages = [await consumer('js'), await consumer('ts')]
  for (const mode of ['url', 'qr', 'audio']) {
    await Promise.all(pages.map(page => page.evaluate(() => {
      window.room = window.consumer.start()
      window.received = []
      window.room.onMessage(({data}) => window.received.push(data))
      window.roundtrip = async (value, mode) => {
        const {encodeQR, decodeQR, encodeAudio, decodeAudio} = window.consumer
        if (mode === 'url') return location.origin + '/' + value
        if (mode === 'audio') return decodeAudio(encodeAudio(value))
        const image = new Image()
        image.src = await encodeQR(value)
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = image.width
        canvas.height = image.height
        const ctx = canvas.getContext('2d')
        ctx.drawImage(image, 0, 0)
        return decodeQR(ctx.getImageData(0, 0, image.width, image.height))
      }
    })))
    const invite = await pages[0].evaluate(async mode => roundtrip(await room.createInvitation(), mode), mode)
    const answer = await pages[1].evaluate(async ([value, mode]) => roundtrip(await room.acceptInvitation(value), mode), [invite, mode])
    await pages[0].evaluate(answer => room.acceptAnswer(answer), answer)
    for (const page of pages) await page.waitForFunction(() => window.room.peers.length === 1)
    await Promise.all(pages.map((page, i) => page.evaluate(i => room.send('chat', i), i)))
    for (const [i,page] of pages.entries()) await page.waitForFunction(i =>
      window.received.length === 1 && window.received[0] === 1 - i, i)
    for (const page of pages) equal(await page.evaluate(() =>
      room.request('echo', 'hello', {target: room.peers[0].peerId, timeoutMs: 2000})), 'hello')
    await Promise.all(pages.map(page => page.evaluate(() => window.room.leave())))
    console.log(mode, 'paired and exchanged RPC')
  }
  equal(unexpected.length, 0, unexpected.join(", "))
  console.log(`Fresh JS Git and TS tarball consumers built and exchanged WebRTC RPC (Chromium ${browsers[0].version()}).`)
} finally {
  await Promise.all(browsers.map(browser => browser.close()))
  await Promise.all(servers.map(server => server.close()))
  await rm(scratch, {recursive: true, force: true})
}
