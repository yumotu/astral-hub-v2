import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import test from 'node:test'

const url = new URL('../docs/demo-v2.html', import.meta.url).href
const heading = (page, name) =>
  page.getByRole('heading', { name, exact: true }).first().waitFor()

for (const race of [false, true]) {
  test(race ? 'S07 delayed second-window write' : 'S07 renderer crash', async (t) => {
    const browser = await chromium.launch({ channel: 'chrome' })
    t.after(() => browser.close())
    const ctx = await browser.newContext({ offline: true })
    ctx.setDefaultTimeout(4000)
    const errors = []
    ctx.on('page', p => p.on('pageerror', e => errors.push(e.message)))
    const owner = await ctx.newPage()
    await owner.goto(url)
    await owner.selectOption('select', 'S07')
    for (const name of ['预览分享', '确认分享'])
      await owner.locator('.phone').getByRole('button', { name }).click()
    const href = url + await owner.locator('a[href^="#share="]').first().getAttribute('href')
    await owner.close()
    const now = Date.now()
    await ctx.clock.install({ time: now })
    const open = async () => {
      const page = await ctx.newPage()
      await page.goto(href)
      await heading(page, '研究摘要')
      return page
    }
    const first = await open()
    await ctx.clock.setSystemTime(now - 300000)
    if (race) {
      const second = await open()
      await ctx.clock.fastForward(120000)
      // Hold a longer checkpoint until after the first window saves a shorter one.
      await second.evaluate(() => {
        const write = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) {
          if (key.includes('.remaining.')) {
            window.delayed ??= () => write.call(this, key, value)
            return
          }
          write.call(this, key, value)
        }
        window.dispatchEvent(new Event('pagehide'))
      })
      await ctx.clock.fastForward(330000)
      await first.evaluate(() => window.dispatchEvent(new Event('pagehide')))
      await first.close()
      await second.evaluate(() => {
        if (!window.delayed) throw Error('No delayed checkpoint')
        window.delayed()
      })
      await second.close()
    } else {
      await ctx.clock.fastForward(450000)
      await heading(first, '研究摘要')
      const session = await ctx.newCDPSession(first)
      const crashed = first.waitForEvent('crash')
      void session.send('Page.crash').catch(() => {})
      await crashed
      await first.close()
    }
    const restored = await open()
    await ctx.clock.fastForward(145000)
    await heading(restored, '研究摘要')
    await ctx.clock.fastForward(7000)
    await heading(restored, '分享不可用')
    await restored.waitForFunction(() =>
      !Object.keys(localStorage).some(k => k.includes('.remaining.')),
    )
    await restored.reload()
    await heading(restored, '分享不可用')
    assert.equal(await restored.locator('.viewer p').count(), 0)
    assert.deepEqual(errors, [])
  })
}
