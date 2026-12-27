import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {chromium, expect, test} from '@playwright/test'
import {preview} from 'vite'


test('built demo joins from a fragment, sends data and exports redacted results', async () => {

  const site = await preview({
    configFile: fileURLToPath(new URL('../demo/vite.config.mjs', import.meta.url)),
    preview: {host: '127.0.0.1', port: 0}
  })
  const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
  try {
    const {port} = site.httpServer.address()
    const base = `http://127.0.0.1:${port}/`
    const first = await browser.newContext({permissions: ['clipboard-read', 'clipboard-write']})
    const second = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true})
    const a = await first.newPage()
    const b = await second.newPage()
    const sockets = []
    for (const page of [a, b]) page.on('websocket', socket => sockets.push(socket.url()))
    await a.goto(base)
    async function pair() {
      await a.locator('#create').click()
      await expect(a.locator('#invite-link')).toHaveValue(/#hm3=/)
      await expect(a.locator('#qr')).toBeVisible()
      await a.locator('#invite').click()
      const invitation = await a.evaluate(() => navigator.clipboard.readText())
      expect(new URL(invitation).search).toBe('')
      await b.goto(invitation)
      await expect(b.locator('#incoming')).toHaveValue(/#hm3=/)
      expect(new URL(b.url()).hash).toBe('')
      await expect(b.locator('#invite-link')).toHaveValue('')
      await b.locator('#join').click()
      await expect(b.locator('#invite-link')).toHaveValue(/#hm3=/)
      await a.locator('#incoming').fill(await b.locator('#invite-link').inputValue())
      await a.locator('#finish').click()
    }
    await pair()
    await expect(a.locator('#peers li')).toHaveCount(1, {timeout: 30_000})
    await expect(b.locator('#peers li')).toHaveCount(1)
    expect(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

    await a.locator('#message').fill('hello from a separate browser context')
    await a.locator('#send').click()
    await expect(b.locator('#messages')).toContainText('hello from a separate browser context')
    const data = Buffer.from('synthetic file payload')
    await a.locator('#file').setInputFiles({name: 'sample.bin', mimeType: 'application/octet-stream', buffer: data})
    await a.locator('#send-file').click()
    await expect(b.locator('#receive-status')).toContainText('File verified')
    const [download] = await Promise.all([b.waitForEvent('download'), b.locator('#save-file').click()])
    expect(await readFile(await download.path())).toEqual(data)

    await a.locator('#mixed-test').click()
    await expect(a.locator('#bench-status')).toContainText('verified at', {timeout: 30_000})
    const [exported] = await Promise.all([a.waitForEvent('download'), a.locator('#export').click()])
    const report = await readFile(await exported.path(), 'utf8')
    expect(JSON.parse(report)).toMatchObject({secureContext: true, pairing: 'local'})
    expect(sockets).toEqual([])
    expect(report).not.toContain('#hm3=')
    expect(report).not.toContain('sample.bin')
    await b.locator('#tone').click()
    await expect(a.locator('#audio-list audio')).toHaveCount(1, {timeout: 15_000})
    await a.locator('#leave').click()
    await expect(b.locator('#peers li')).toHaveCount(0, {timeout: 15_000})
    await expect(b.locator('#stop-audio')).toBeDisabled()
    await pair()
    await expect(b.locator('#peers li')).toHaveCount(1, {timeout: 15000})
    await expect(b.locator('#tone')).toBeEnabled({timeout: 30_000})
    await b.locator('#tone').click()
    await expect(a.locator('#audio-list audio')).toHaveCount(1, {timeout: 15_000})
    for (let cycle=0; cycle<3; cycle++) {
      if (cycle) await b.locator('#tone').click()
      const player = a.locator('#audio-list audio')
      await expect(player).toHaveCount(1, {timeout: 15_000})
      const previous = await player.elementHandle()
      await b.locator('#stop-audio').click()
      await expect(player).toHaveCount(0, {timeout: 15_000})
      expect(await previous.evaluate(el => el.srcObject === null && el.paused)).toBe(true)
      await previous.dispose()
      await expect(a.locator('#peers li')).toHaveCount(1)
    }
  } finally {
    await browser.close()
    await site.close()

  }
})

test('clipboard denial, refresh, malformed links and cancelled attempts recover', async () => {
  const site = await preview({
    configFile: fileURLToPath(new URL('../demo/vite.config.mjs', import.meta.url)),
    preview: {host: '127.0.0.1', port: 0}
  })
  const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
  try {
    const base = 'http://127.0.0.1:' + site.httpServer.address().port + '/'
    const a = await browser.newPage()
    const b = await browser.newPage()
    await a.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: async () => {
        throw new DOMException('Denied', 'NotAllowedError')
      }}})
    })
    await a.goto(base)
    await a.locator('#create').click()
    await a.locator('#invite').click()
    await expect(a.locator('#room-status')).toContainText('manually')
    const invite = await a.locator('#invite-link').inputValue()
    await b.goto(invite)
    await expect(b.locator('#incoming')).toHaveValue(/#hm3=/)
    await b.reload()
    await expect(b.locator('#incoming')).toHaveValue('')
    await b.locator('#incoming').fill(encodeURIComponent(encodeURIComponent(invite)))
    await b.locator('#join').click()
    await expect(b.locator('#room-status')).toHaveAttribute('data-error', 'true')
    await b.locator('#incoming').fill(invite)
    await b.locator('#join').click()
    await expect(b.locator('#invite-link')).toHaveValue(/#hm3=/)
    const answer = await b.locator('#invite-link').inputValue()
    await a.locator('#cancel-pair').click()
    await expect(a.locator('#invite-fallback')).toBeHidden()
    await a.locator('#incoming').fill(answer)
    await a.locator('#finish').click()
    await expect(a.locator('#room-status')).toContainText('No matching')
    await a.locator('#create').click()
    await expect(a.locator('#invite-link')).toHaveValue(/#hm3=/)
    expect(await a.locator('#invite-link').inputValue()).not.toBe(invite)
  } finally {
    await browser.close()
    await site.close()
  }
})
