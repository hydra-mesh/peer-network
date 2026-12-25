import {chromium, expect} from '@playwright/test'

// Run explicitly against a published demo. This opens a short-lived public room with synthetic data.
const url = process.env.PEER_NETWORK_DEMO_URL ?? 'https://hydra-mesh.github.io/peer-network/'
const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
try {
  const first = await browser.newContext({permissions: ['clipboard-read', 'clipboard-write']})
  const second = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true})
  const a = await first.newPage()
  const b = await second.newPage()
  const opened = new Set()
  for (const page of [a, b]) {
    page.on('websocket', socket => {
      const relay = new URL(socket.url()).hostname
      socket.on('framereceived', () => opened.add(relay))
    })
  }
  const response = await a.goto(url)
  if (!response?.ok()) throw new Error(`Demo returned HTTP ${response?.status()}`)
  if (!await a.evaluate(() => isSecureContext)) throw new Error('Demo is not a secure context')
  await a.locator('#create').click()
  await expect(a.locator('#room-state')).toHaveText('In room')
  await a.locator('#invite').click()
  await expect.poll(() => a.evaluate(() => navigator.clipboard.readText())).toContain('#room=')
  await b.goto(await a.evaluate(() => navigator.clipboard.readText()))
  await b.locator('#join').click()
  try {
    await expect(a.locator('#peers li')).toHaveCount(1, {timeout: 45_000})
    await expect(b.locator('#peers li')).toHaveCount(1)
  } catch {
    throw new Error(`Default public room did not connect (received frames from ${opened.size} relay hosts)`)
  }
  await a.locator('#message').fill('peer network smoke test')
  await a.locator('#send').click()
  await expect(b.locator('#messages')).toContainText('peer network smoke test')
  await a.locator('#leave').click()
  await b.locator('#leave').click()
  console.log(`Verified HTTPS demo and public Nostr room, using two Chromium contexts and ${opened.size} responsive relay hosts.`)
} finally {
  await browser.close()
}
