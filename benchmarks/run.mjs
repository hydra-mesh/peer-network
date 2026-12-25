import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdir, writeFile} from 'node:fs/promises'
import {createServer as createHttpServer} from 'node:net'
import {cpus, platform, release, arch} from 'node:os'
import {fileURLToPath} from 'node:url'
import {gzipSync} from 'node:zlib'
import {createWsRelayServer} from '@trystero-p2p/ws-relay/server'
import {PeerServer} from 'peer'
import {chromium} from 'playwright'
import {build, createServer} from 'vite'

const output = process.env.BENCH_OUTPUT ?? 'results/transport.json'
const sampleCount = readInteger('BENCH_SAMPLES', 64, 500)
const sizeMiB = readInteger('BENCH_MIB', 100, 1024)
const rounds = readInteger('BENCH_ROUNDS', 3, 10)
const watchMs = sizeMiB > 100 ? 120000 : 60000
const root = fileURLToPath(new URL('.', import.meta.url))
const passwordRoute = 'peer-network-transport-bench'
const methods = {
  trystero: {},
  library: {},
  peerjs: {},
  'raw-64k': {chunk: 65536},
  'raw-16k': {chunk: 16384},
  'pooled-4.6k': {chunk: 4600, high: 8 * 1024 ** 2},
  'pooled-4.6k-reuse': {chunk: 4600, high: 8 * 1024 ** 2, reuse: true},
  'pooled-4.6k-stripe4': {chunk: 4600, high: 8 * 1024 ** 2, stripes: 4},
  'raw-64k-split': {chunk: 65536, split: true}
}
const chosen = (process.env.BENCH_METHODS ?? Object.keys(methods).join(',')).split(',')
for (const name of chosen) if (!methods[name]) throw new Error(`Unknown BENCH_METHODS entry ${name}`)

function readInteger(key, fallback, max) {
  const value = Number(process.env[key] ?? fallback)
  if (!Number.isInteger(value) || value <= 0 || value > max) throw new Error(`Invalid ${key} (maximum ${max})`)
  return value
}

function bounded(work, label, timeout = watchMs) {
  let timer
  return Promise.race([
    work,
    new Promise((_, reject) => {timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeout)})
  ]).finally(() => clearTimeout(timer))
}

async function availablePort() {
  const socket = createHttpServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const {port} = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

async function buildSize() {
  const results = {}
  for (const [name, id] of Object.entries({trystero: '@trystero-p2p/ws-relay', peerjs: 'peerjs'})) {
    const entry = fileURLToPath(new URL('virtual-bench-size.js', import.meta.url))
    const [buildResult] = await build({
      root, configFile: false, logLevel: 'silent',
      plugins: [{
        name: 'bench-size', resolveId: value => value === entry ? `\0${entry}` : undefined,
        load: value => value === `\0${entry}` ? `export * from '${id}'` : undefined
      }],
      build: {write: false, lib: {entry, formats: ['es']}, minify: 'esbuild'}
    })
    const total = buildResult.output.filter(item => item.type === 'chunk').map(item => item.code).join('\n')
    results[name] = {esBytes: Buffer.byteLength(total), gzipBytes: gzipSync(total).length}
  }
  return results
}

const relayPort = await availablePort()
const peerPort = await availablePort()
const relayOptions = {host: '127.0.0.1', port: relayPort}
let relay = createWsRelayServer(relayOptions)
await relay.ready
const peerServer = spawn(process.execPath, ['-e', `require('peer').PeerServer(${JSON.stringify({host: '127.0.0.1', port: peerPort, path: '/'})}, () => console.log('ready'))`], {
  cwd: root, stdio: ['ignore', 'pipe', 'inherit']
})
await bounded(once(peerServer.stdout, 'data'), 'PeerJS server startup', 10000)
const server = await createServer({root, configFile: false, optimizeDeps: {include: ['@trystero-p2p/ws-relay', 'peerjs', '@trystero-p2p/nostr', '@noble/hashes/sha2.js', '@noble/hashes/utils.js']}, server: {host: '127.0.0.1', port: 0, hmr: false, fs: {allow: [fileURLToPath(new URL('../', import.meta.url))]}}})
await server.listen()
const url = `${server.resolvedUrls.local[0]}`
const browsers = []
const browserServers = []
const report = {
  date: new Date().toISOString(), node: process.version,
  host: {platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, logicalCpus: cpus().length},
  appVersion: passwordRoute, sampleCount, sizeMiB, rounds, browser: null,
  bundleSize: await buildSize(), results: [], mesh: null
}

async function newPeer(browser) {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('pageerror', error => console.error(`Browser error: ${error.message}`))
  await page.goto(url)
  await page.waitForFunction(() => window.bench)
  return page
}

function setup(page, method, cfg) {
  return page.evaluate(([method, cfg]) => window.bench.setup(method, cfg), [method, cfg])
}

function waitReady(page, expected = 1) {
  return page.waitForFunction(expected => window.bench.ready(expected), expected, {timeout: 20000})
}

async function setupPair(left, right, method, id) {
  const t0 = performance.now()
  if (method === 'trystero' || method === 'library') {
    const cfg = {room: id, relay: `ws://127.0.0.1:${relayPort}`}
    await Promise.all([setup(left, method, cfg), setup(right, method, cfg)])
  } else if (method === 'peerjs') {
    await setup(right, method, {port: peerPort, id: `${id}-receiving`})
    await setup(left, method, {port: peerPort, id: `${id}-sending`, from: true, remote: `${id}-receiving`})
  } else {
    const config = methods[method]
    for (let stripe = 0; stripe < (config.stripes ?? 1); stripe++) {
      await Promise.all([left, right].map(page => page.evaluate(([stripe, split]) => window.bench.createRawPeer(stripe, split), [stripe, config.split])))
    }
    await Promise.all([setup(left, 'raw', config), setup(right, 'raw', config)])
    await Promise.all(Array.from({length: config.stripes ?? 1}, async (_, stripe) => {
      const offer = await left.evaluate(stripe => window.bench.createDescription(stripe), stripe)
      await right.evaluate(([stripe, offer]) => window.bench.setRemote(stripe, offer), [stripe, offer])
      const answer = await right.evaluate(stripe => window.bench.createDescription(stripe, true), stripe)
      await left.evaluate(([stripe, answer]) => window.bench.setRemote(stripe, answer), [stripe, answer])
    }))
  }
  await Promise.all([waitReady(left), waitReady(right)])
  return performance.now() - t0
}

async function evaluatePair(method, round) {
  const left = await newPeer(browsers[0])
  const right = await newPeer(browsers[1])
  try {
    const connectedMs = await setupPair(left, right, method, randomUUID())
    const counters = await Promise.all([left, right].map(page => page.context().newCDPSession(page)))
    await Promise.all(counters.map(session => session.send('Performance.enable')))
    const perf = async () => Promise.all(counters.map(async session => {
      const {metrics} = await session.send('Performance.getMetrics')
      return Object.fromEntries(metrics.filter(metric => ['JSHeapUsedSize', 'TaskDuration'].includes(metric.name))
        .map(metric => [metric.name, metric.value]))
    }))
    const before = await perf()
    await Promise.all([left, right].map(page => page.evaluate(() => window.bench.stats())))
    const echo = await bounded(left.evaluate(n => window.bench.measureEcho(n), sampleCount), 'echo')
    const bytes = await bounded(left.evaluate(([n, deadline]) => window.bench.bulk(n, undefined, deadline), [sizeMiB, watchMs - 2000]), 'bulk')
    const mixed = await bounded(left.evaluate(([n, deadline]) => window.bench.measureMixed(n, undefined, deadline), [sizeMiB, watchMs - 2000]), 'mixed')
    const [sender, receiver] = await Promise.all([left, right].map(page => page.evaluate(() => window.bench.stats())))
    const after = await perf()
    const verifiedFile = method === 'library'
      ? await bounded(left.evaluate(([n, deadline]) => window.bench.file(n, deadline), [sizeMiB, watchMs - 2000]), 'verified file')
      : null
    return {method, round, connectedMs, echo, bulk: bytes, mixed, sender, receiver, before, after, verifiedFile}
  } finally {
    await Promise.all([left, right].map(async page => {
      await Promise.allSettled([bounded(page.evaluate(() => window.bench.close()), 'close', 2000)])
      await page.context().close()
    }))
  }
}

async function mesh() {
  const relayUrl = `ws://127.0.0.1:${relayPort}`
  const cfg = {room: randomUUID(), relay: relayUrl}
  const pages = await Promise.all(browsers.map(newPeer))
  const start = performance.now()
  await Promise.all(pages.map(page => setup(page, 'trystero', cfg)))
  await Promise.any(pages.map(page => page.waitForFunction(() => window.bench.peers().length >= 1)))
  const firstConnectedMs = performance.now() - start
  await Promise.all(pages.map(page => waitReady(page, 2)))
  const meshConnectedMs = performance.now() - start
  const ids = await Promise.all(pages.map(page => page.evaluate(() => window.bench.self())))
  await pages[1].evaluate(id => window.bench.pipeline(undefined, id, 0), ids[2])
  await pages[2].evaluate(id => window.bench.pipeline(undefined, id, 0), ids[0])
  const chained40KiB = await bounded(pages[0].evaluate(([id, n]) => window.bench.pipeline(id, undefined, n), [ids[1], sampleCount]), 'three-hop pipeline')
  const concurrentPcm = Promise.all(pages.map((page, index) => page.evaluate(id => window.bench.audio(id, 4), ids[(index + 1) % pages.length])))
  const mixed = await bounded(pages[0].evaluate(([n, id, deadline]) => window.bench.measureMixed(n, id, deadline), [sizeMiB, ids[1], watchMs - 2000]), 'mesh mixed')
  const threePcmSources = await concurrentPcm
  const closingTime = performance.now()
  // Terminates the actual browser child process for creator loss without a room leave message.
  browserServers[0].process().kill('SIGKILL')
  await Promise.all(pages.slice(1).map(page => waitReady(page, 1)))
  const detectCreatorDepartureMs = performance.now() - closingTime
  await relay.close()
  const relayDownEcho = await pages[1].evaluate(id => window.bench.pipeline(id, undefined, 0).then(() => window.bench.measureEcho(4)), ids[2])
  relay = createWsRelayServer(relayOptions)
  await relay.ready
  const replacement = await newPeer(browsers[1])
  const restarting = performance.now()
  await setup(replacement, 'trystero', cfg)
  await Promise.all([...pages.slice(1), replacement].map(page => waitReady(page, 2)))
  const joinAfterRelayRestartMs = performance.now() - restarting
  return {firstConnectedMs, meshConnectedMs, chained40KiB, threePcmSources, mixed, detectCreatorDepartureMs, relayDownEcho, joinAfterRelayRestartMs}
}

async function save() {
  await mkdir(new URL('.', new URL(output, `file://${process.cwd()}/`)), {recursive: true})
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`)
}

try {
  for (let n = 0; n < 3; n++) {
    const browserServer = await chromium.launchServer({
      executablePath: process.env.BENCH_CHROMIUM || undefined,
      args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling']
    })
    browserServers.push(browserServer)
    browsers.push(await chromium.connect(browserServer.wsEndpoint()))
  }
  report.browser = browsers[0].version()
  for (let round = 0; round < rounds; round++) {
    const shift = round % chosen.length
    for (const method of [...chosen.slice(shift), ...chosen.slice(0, shift)]) {
      try {
        const result = await evaluatePair(method, round)
        report.results.push(result)
        console.log(`${method} round ${round + 1}: 40 KiB RTT p50 ${result.echo.sequential[40].p50.toFixed(2)} ms, bulk ${result.bulk.usefulMiBps.toFixed(1)} MiB/s, mixed control p95 ${result.mixed.controlRttMs.p95?.toFixed(2)} ms`)
      } catch (error) {
        process.exitCode = 1
        report.results.push({method, round, error: String(error)})
        console.error(`${method} round ${round + 1}: ${error}`)
      }
      await save()
    }
  }
  if (chosen.includes('trystero') && process.env.BENCH_MESH !== '0') {
    report.mesh = await mesh()
    console.log(`3-process Trystero mesh ready in ${report.mesh.meshConnectedMs.toFixed(1)} ms`)
    await save()
  }
} finally {
  await Promise.allSettled(browsers.map(browser => browser.close()))
  await Promise.allSettled(browserServers.map(server => server.close()))
  await server.close()
  await relay.close()
  peerServer.kill()
}
