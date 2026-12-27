import {chromium, expect} from '@playwright/test'

// Run explicitly against a published demo. This opens a short-lived local connection with synthetic data.
const url = process.env.PEER_NETWORK_DEMO_URL ?? 'https://hydra-mesh.github.io/peer-network/'
const browser = await chromium.launch({args: ['--disable-features=WebRtcHideLocalIpsWithMdns']})
try {
  const first = await browser.newContext({permissions: ['clipboard-read', 'clipboard-write']})
  const second = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true})
  const a = await first.newPage()
  const b = await second.newPage()
  await a.goto(url)
  await a.locator('#create').click()
  await expect(a.locator('#invite-link')).toHaveValue(/#hm3=/)
  await b.goto(await a.locator('#invite-link').inputValue())
  await b.locator('#join').click()
  await expect(b.locator('#invite-link')).toHaveValue(/#hm3=/)
  await a.locator('#incoming').fill(await b.locator('#invite-link').inputValue())
  await a.locator('#finish').click()
  await expect(a.locator('#peers li')).toHaveCount(1, {timeout: 15000})
  await expect(b.locator('#peers li')).toHaveCount(1)
  await a.locator('#message').fill('peer network smoke test')
  await a.locator('#send').click()
  await expect(b.locator('#messages')).toContainText('peer network smoke test')
  await a.locator('#leave').click()
  await b.locator('#leave').click()
  console.log('Verified local pairing through the published demo.')
} finally {
  await browser.close()
}
