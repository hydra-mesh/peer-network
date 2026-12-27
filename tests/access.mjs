// Built demo keyboard and geometry checks. Optional external axe-core installation.
import {chromium, expect} from '@playwright/test'
import {preview} from 'vite'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'

const site = await preview({
  configFile:fileURLToPath(new URL('../demo/vite.config.mjs', import.meta.url)),
  preview:{host:'127.0.0.1', port:0}
})
const browser = await chromium.launch({args:['--disable-features=WebRtcHideLocalIpsWithMdns']})
const errors = []
try {
  const url = 'http://127.0.0.1:' + site.httpServer.address().port
  const [a,b] = await Promise.all([browser.newPage(), browser.newPage()])
  for (const page of [a,b]) {
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(url)
  }
  async function check(page, state) {
    for (const [width,rem] of [[1280,16], [320,16], [768,32], [320,32]]) {
      await page.setViewportSize({width,height:760})
      const bad = await page.evaluate(rem => {
        document.documentElement.style.fontSize = rem+'px'
        document.documentElement.style.letterSpacing = rem === 32 ? '.05em' : ''
        const elements = [...document.querySelectorAll('html,section,form,label,button,li,details')]
        return elements.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.id || el.className || el.tagName,el.clientWidth,el.scrollWidth])
      },rem)
      if (bad.length) errors.push({state,width,rem,bad})
    }
    await page.evaluate(()=>{
      document.documentElement.style.removeProperty('font-size')
      document.documentElement.style.removeProperty('letter-spacing')
    })
    if (process.env.PEER_NETWORK_TOOLS) {
      const load = createRequire(resolve(process.env.PEER_NETWORK_TOOLS,'package.json'))
      await page.addScriptTag({path:load.resolve('axe-core/axe.min.js')})
      const violations = await page.evaluate(async () => (await axe.run(document, {
        runOnly:{type:'tag', values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}
      })).violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))
      if (violations.length) errors.push({state,violations})
    }
    if (errors.length) console.log(JSON.stringify(errors))
  }
  await check(a,'initial')
  await a.keyboard.press('Tab')
  await a.keyboard.press('Tab')
  await expect(a.getByRole('button',{name:'Create invitation'})).toBeFocused()
  await a.keyboard.press('Enter')
  await expect(a.locator('#qr')).toBeVisible()
  await check(a,'invitation')
  await a.locator('#invite-link').press('Enter')
  await expect(a.locator('#invite-link')).toHaveValue(/#hm3=/)
  const incoming = page=>page.getByLabel('Incoming invitation or answer')
  await incoming(b).fill(await a.locator('#invite-link').inputValue())
  await b.keyboard.press('Enter')
  await expect(b.locator('#invite-link')).toHaveValue(/#hm3=/)
  await incoming(a).fill(await b.locator('#invite-link').inputValue())
  await a.keyboard.press('Enter')
  await expect(a.locator('#peers li')).toHaveCount(1, {timeout:15000})
  await expect(b.locator('#peers li')).toHaveCount(1)
  await a.getByPlaceholder('Type a message').fill('x'.repeat(512))
  await a.keyboard.press('Enter')
  await expect(b.locator('#messages li')).toHaveCount(1)
  await a.locator('#file').setInputFiles({name:'x'.repeat(115)+'.txt',mimeType:'text/plain',buffer:Buffer.from('x')})
  await a.getByRole('button',{name:'Send file'}).press('Enter')
  await expect(b.locator('#received')).toBeVisible()
  await b.locator('summary').press('Enter')
  await check(b,'connected')
  await b.getByRole('button',{name:'Leave room'}).press('Enter')
  await expect(a.locator('#peers li')).toHaveCount(0, {timeout:15000})
  await a.getByRole('button',{name:'Leave room'}).press('Enter')
  expect(errors).toEqual([])
  console.log('Keyboard, reflow and pairing passed', {axe:!!process.env.PEER_NETWORK_TOOLS})
} finally {
  await browser.close()
  await site.close()
}
