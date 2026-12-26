import {equal} from 'node:assert/strict'
import {randomBytes, randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtemp, mkdir, readFile, writeFile, rm} from 'node:fs/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {chromium} from 'playwright'
import {build, preview} from 'vite'
import {startRelay} from './relay.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const scratch = await mkdtemp(fileURLToPath(new URL('../../.peer-network-consumers-', import.meta.url)))
const sha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: repo, encoding: 'utf8'}).trim()
const dependency = process.env.PEER_NETWORK_GIT_SPEC ?? `git+${pathToFileURL(repo).href}#${sha}`
const archive = process.env.PEER_NETWORK_ARCHIVE ?? join(scratch, JSON.parse(execFileSync('npm', [
  'pack', '--json', '--ignore-scripts', '--pack-destination', scratch
], {cwd: repo}))[0].filename)
const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
const {relay, url} = await startRelay()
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
  const source = extension === 'js' ? example :
    example.replace('connect(options)', 'connect(options: Parameters<typeof joinRoom>[0])')
  await writeFile(join(directory, `main.${extension}`), source)
  await writeFile(join(directory, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Consumer</title>
<script type="module">
import {connect} from './main.${extension}'
window.consumer = connect
</script>`)
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {cwd: directory, stdio: 'inherit'})
  if (extension === 'ts') {
    execFileSync(process.execPath, [
      join(repo, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
      '--skipLibCheck', '--module', 'NodeNext', '--target', 'ES2022', 'main.ts'
    ], {cwd: directory, stdio: 'inherit'})
  }
  await build({root: directory, configFile: false, logLevel: 'error'})
  const site = await preview({
    root: directory, configFile: false, logLevel: 'error', preview: {host: '127.0.0.1', port: 0}
  })
  servers.push(site)
  const {port} = site.httpServer.address()
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.waitForFunction(() => window.consumer && window.isSecureContext)
  return page
}

try {
  const pages = [await consumer('js'), await consumer('ts')]
  const options = {roomId: randomUUID(), secret: randomBytes(24).toString('base64url'), signallingUrls: [url], iceServers: []}
  await Promise.all(pages.map(page => page.evaluate(async options => {
    window.room = await window.consumer(options)
  }, options)))
  for (const page of pages) await page.waitForFunction(() => window.room.peers.length === 1)
  equal(await pages[0].evaluate(() => {
    const {room} = window
    return room.request('echo', 'hello', {target: room.peers[0].peerId, timeoutMs: 2000})
  }), 'hello')
  await Promise.all(pages.map(page => page.evaluate(() => window.room.leave())))
  console.log(`Fresh JS Git and TS tarball consumers built and exchanged WebRTC RPC (Chromium ${browser.version()}).`)
} finally {
  await browser.close()
  await relay.close()
  await Promise.all(servers.map(server => server.close()))
  await rm(scratch, {recursive: true, force: true})
}
