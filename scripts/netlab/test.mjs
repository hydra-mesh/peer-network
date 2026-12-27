import {chromium} from '@playwright/test'
import {spawn, execFileSync} from 'node:child_process'
import {dirname} from 'node:path'
import {createInterface} from 'node:readline'
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'

const chrome = chromium
  .executablePath()
  .replace(
    /chromium-(\d+)\/chrome-linux64\/chrome$/,
    'chromium_headless_shell-$1/chrome-headless-shell-linux64/chrome-headless-shell',
  )
assert.ok(
  chrome.endsWith('chrome-headless-shell') && existsSync(chrome),
  'Install Playwright Chromium with its headless shell',
)
assert.ok(existsSync('dist/mesh.js'), 'Build the package first')
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8', timeout: 150000}).trim()
const prefix = 'peer-lab-' + randomUUID().slice(0, 8)
const lan = prefix + '-one',
  other = prefix + '-two',
  ordinary = prefix + '-bridge',
  names = [],
  networks = []
const report = (step, fields) => console.log(JSON.stringify({step, ...fields}))
async function client(n) {
  const name = prefix + '-' + n
  names.push(name)
  const mounts = ['scripts/netlab', 'package.json', 'dist', 'node_modules'].flatMap((f) => [
    '-v',
    process.cwd() + '/' + f + ':/app/' + f + ':ro',
  ])
  const c = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--name',
      name,
      '--network',
      lan,
      '--shm-size=256m',
      '--cap-add=NET_ADMIN',
      '-i',
      ...mounts,
      '-v',
      dirname(chrome) + ':/browser:ro',
      '-v',
      '/usr/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu:ro',
      '-v',
      '/usr/bin/ip:/ip:ro',
      '-w',
      '/app',
      'node:22-bookworm',
      'node',
      'scripts/netlab/client.mjs',
    ],
    {stdio: ['pipe', 'pipe', 'inherit']},
  )
  const lines = createInterface({input: c.stdout})[Symbol.asyncIterator]()
  async function read(timeout = 18000) {
    let timer
    try {
      const line = await Promise.race([
        lines.next(),
        new Promise((_, fail) => (timer = setTimeout(() => fail(Error('no response from ' + n)), timeout))),
      ])
      if (line.done) throw Error('container ended')
      const data = JSON.parse(line.value)
      if (data.error) throw Error(data.error)
      return data
    } finally {
      clearTimeout(timer)
    }
  }
  report('boot ' + n, await read(360000))
  return async (op, input) => {
    c.stdin.write(JSON.stringify({op, input}) + '\n')
    return (await read()).value
  }
}

function routes() {
  return names.map((name) => docker('exec', name, '/ip', '-4', 'route'))
}

function addGateway(network) {
  const gateway = docker('network', 'inspect', '-f', '{{(index .IPAM.Config 0).Gateway}}', network)
  assert.equal(docker('network', 'inspect', '-f', '{{.Internal}}', network), 'true')
  for (const name of names) docker('exec', name, '/ip', '-4', 'route', 'replace', 'default', 'via', gateway)
  const route = routes()
  assert.ok(route.every((r) => r.startsWith('default via ' + gateway)))
  report('internal gateway', {route})
}

try {
  for (const name of [lan, other, ordinary]) {
    docker('network', 'create', ...(name === ordinary ? [] : ['--internal']), name)
    networks.push(name)
  }
  const [a, b] = await Promise.all([client('a'), client('b')])
  const both = async (op, input) => Promise.all([a(op, input), b(op, input)])
  async function record(step, goal, timeout = 25000) {
    let snapshot
    const t = Date.now()
    do {
      await wait(250)
      snapshot = await both('state')
    } while (!goal(snapshot) && Date.now() - t < timeout)
    report(step, {ms: Date.now() - t, snapshot})
    assert.ok(goal(snapshot), step)
    return snapshot
  }
  async function verify(label) {
    await a('finish', await b('answer', await a('offer')))
    await record(label + ' connected', (r) =>
      r.every(
        (p) =>
          p.links === 1 &&
          p.routes.length === 1 &&
          p.routes[0].address &&
          ['host', 'prflx'].includes(p.routes[0].kind),
      ),
    )
    assert.deepEqual(await both('send', label), [label, label])
    const snapshot = await record(label + ' exchanged', (r) =>
      r.every((p) => p.messages.includes(label) && !p.errors.length),
    )
    const addresses = snapshot.map((p) => p.routes[0].address)
    const expected = routes().map((r) => r.match(/\bsrc ([0-9.]+)/)?.[1])
    assert.deepEqual(addresses, expected)
    return addresses
  }
  async function recover(label) {
    try {
      return await verify(label)
    } catch (error) {
      if (error.code !== 'ERR_ASSERTION' || error.message !== label + ' connected') throw error
      const state = await both('state')
      if (!state.every((p) => !p.links && p.errors.every(code => code === 'disconnected'))) throw error
      report('fresh handshake stalled, reloading both pages', {label})
      await both('leave')
      await both('reload')
      return verify(label + ' after reload')
    }
  }
  async function change(previous, next) {
    if (next === ordinary) {
      for (const name of names) docker('exec', name, '/ip', '-4', 'route', 'del', 'default')
    }
    for (const name of names) docker('network', 'connect', next, name)
    for (const name of names) docker('network', 'disconnect', previous, name)
    if (next !== ordinary) addGateway(next)
    await record('lost', (r) => r.every((p) => !p.links && !p.open), 20000)
  }
  const route = routes()
  assert.ok(route.every((r) => !r.includes('default')))
  const results = await both('probe')
  report('no default route', {route, results})
  assert.ok(results.every((s) => ['unsupported', 'candidate'].includes(s)))
  await both('leave')
  addGateway(lan)
  await both('reload')
  const first = await verify('internal one')
  await change(lan, other)
  const second = await recover('internal two')
  assert.ok(first.every((ip, i) => ip !== second[i]))
  await change(other, ordinary)
  const third = await recover('ordinary bridge')
  assert.ok(second.every((ip, i) => ip !== third[i]))
  await both('leave')
  await record('closed', (r) => r.every((p) => !p.links && !p.open))
} finally {
  for (const name of names)
    try {
      docker('stop', '-t', '1', name)
    } catch {}
  for (const name of networks)
    try {
      docker('network', 'rm', name)
    } catch {}
}
