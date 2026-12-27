import {chromium} from '@playwright/test'
import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {createInterface} from 'node:readline'

const index = JSON.parse(readFileSync('package.json')).exports['.'].import.slice(1)
const imports = {'@hydra-mesh/peer-network': index, '@noble/hashes/': '/node_modules/@noble/hashes/'}
const server = createServer((req, res) => {
  if (req.url === '/') {
    res.setHeader('content-type', 'text/html')
    res.end('<!doctype html><script type="importmap">' + JSON.stringify({imports}) + '</script>')
  } else if (/^\/(dist|node_modules\/@noble\/hashes)\/[\w.-]+\.js$/.test(req.url)) {
    res.setHeader('content-type', 'text/javascript')
    res.end(readFileSync('.' + req.url))
  } else {
    res.writeHead(404)
    res.end()
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = 'http://127.0.0.1:' + server.address().port + '/'
const browser = await chromium.launch({
  executablePath: '/browser/chrome-headless-shell',
  args: ['--disable-background-networking', '--disable-features=WebRtcHideLocalIpsWithMdns'],
})
const unexpected = []
const emit = (data) => console.log(JSON.stringify(data))
try {
  const page = await browser.newPage()
  page.on('pageerror', (err) => unexpected.push(err.name))
  page.on('websocket', () => unexpected.push('WebSocket'))
  await page.route('**/*', (route) => {
    if (route.request().url().startsWith(url)) return route.continue()
    unexpected.push('non-loopback request')
    return route.abort()
  })
  async function load() {
    await page.goto(url)
    await page.evaluate(async () => {
      const {connect} = await import('@hydra-mesh/peer-network')
      const conns = [],
        messages = [],
        errors = [],
        timeline = []
      const room = connect({
        rtc: class extends RTCPeerConnection {
          constructor(options) {
            if (options.iceServers.length !== 0) throw Error('external ICE servers')
            super(options)
            conns.push(this)
          }
        },
      })
      room.onPeer(({type}) => timeline.push(type))
      room.onMessage(({data}) => messages.push(data))
      room.onError(({code}) => errors.push(code))
      room.handleRequest('echo', ({data}) => data)
      window.action = async ({op, input}) => {
        if (op === 'offer') return room.createInvitation()
        if (op === 'answer') return room.acceptInvitation(input)
        if (op === 'finish') return room.acceptAnswer(input)
        if (op === 'probe') {
          try {
            await room.createInvitation()
            room.cancelPairing()
            return 'candidate'
          } catch (e) {
            return e.code
          }
        }
        if (op === 'send') {
          await room.send('test', input)
          return room.request('echo', input, {target: room.peers[0].peerId, timeoutMs: 5000})
        }
        if (op === 'leave') return room.leave()
        if (op === 'state') {
          const routes = []
          for (const pc of conns.filter((p) => p.connectionState === 'connected')) {
            const stats = await pc.getStats()
            const transport = [...stats.values()].find((x) => x.type === 'transport')
            const pair = stats.get(transport?.selectedCandidatePairId)
            const candidate = stats.get(pair?.localCandidateId)
            routes.push({address: candidate?.address, kind: candidate?.candidateType})
          }
          return {
            links: room.peers.length,
            routes,
            messages,
            errors,
            timeline,
            advertised: conns
              .filter((p) => p.signalingState !== 'closed')
              .map((p) =>
                Array.from(
                  (p.localDescription?.sdp ?? '').matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+)/gim),
                  (m) => m[1],
                ),
              ),
            open: conns.filter((p) => p.signalingState !== 'closed').length,
          }
        }
        throw Error('unknown command')
      }
    })
  }
  await load()
  emit({version: browser.version()})
  for await (const line of createInterface({input: process.stdin})) {
    try {
      const message = JSON.parse(line)
      const value =
        message.op === 'reload' ? await load() : await page.evaluate((m) => window.action(m), message)
      if (unexpected.length) throw Error(unexpected.join(', '))
      emit({value})
    } catch (e) {
      emit({error: e.message.slice(0, 200)})
    }
  }
} finally {
  await browser.close()
  server.close()
}
