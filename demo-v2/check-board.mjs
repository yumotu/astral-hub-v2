import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 's13-'))
const service = spawn(
  'python3',
  ['-m', 'astral.local_ui', '--port', '0', '--data-dir', dir],
  { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
)
let browser
const errors = []
const click = (p, name) => p.getByRole('button', { name, exact: true }).click()
const see = (p, t) => p.getByText(t, { exact: false }).first().waitFor()
const add = async (p, text) => {
  await p.getByLabel('对话内容').fill(text)
  await click(p, '记录消息')
  await p.locator('.board-message').getByText(text, { exact: true }).waitFor()
}
try {
  const [line] = await Promise.race([
    once(createInterface({ input: service.stdout }), 'line'),
    once(service, 'exit'),
  ])
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)[0]
  const state = async () =>
    (await (await fetch(url + 'api/state')).json()).board
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  const context = await browser.newContext()
  await context.route('**/*', (r) =>
    r.request().url().startsWith(url) ? r.continue() : r.abort(),
  )
  async function open(view, width, height) {
    const page = await context.newPage()
    page.setDefaultTimeout(6500)
    page.on('pageerror', (e) => errors.push(e.message))
    await page.setViewportSize({ width, height })
    await page.goto(url + '?view=' + view + '#projects')
    await see(page, '未关联目录')
    return page
  }
  const d = await open('desktop', 1360, 860),
    m = await open('mobile', 390, 844)
  await click(d, '分屏浏览')
  await add(d, '无目录工作')
  await see(m, '无目录工作')
  await click(m, '阅读研究')
  assert.equal(await m.locator('.binding').count(), 3)
  assert.equal(await m.locator('.board').getByText('无目录工作').count(), 0)
  await see(d, '收起分屏')
  await see(d, '未关联目录')
  assert.equal(
    await d.locator('.divided').evaluate((n) => getComputedStyle(n).display),
    'grid',
  )
  await click(m, '临时对话')
  await add(m, '临时未转存')
  assert.equal((await state()).length, 1)
  assert.equal(
    await m.evaluate(() =>
      JSON.stringify([localStorage, sessionStorage]).includes('临时未转存'),
    ),
    false,
  )
  await m.reload()
  await see(m, '仅本页可见')
  assert.equal(await m.locator('.board-message').count(), 0)
  await add(m, '待移入')
  await m.getByLabel('转入范围').selectOption('solo')
  await click(m, '预览转存')
  await click(m, '取消')
  assert.equal((await state()).length, 1)
  await click(m, '预览转存')
  await click(m, '确认转存')
  await see(m, '预览移入')
  await click(d, '独立对话')
  await d.locator('.local-row').filter({ hasText: '待移入' }).click()
  await click(m, '预览移入')
  await see(m, '独立对话 → 阅读研究')
  let writes = 0
  await d.route('**/api/action', async (r) => {
    writes++
    const reply = await r.fetch()
    assert.equal(reply.status(), 200)
    await r.abort('failed')
  })
  await add(d, '另一端追加')
  await d.waitForFunction(
    () => document.querySelector('[aria-label="对话内容"]').value === '',
  )
  assert.equal(writes, 1)
  await d.unroute('**/api/action')
  await see(m, '对话已更新')
  assert.ok(await m.getByRole('button', { name: '确认移入' }).isDisabled())
  await click(m, '取消')
  const before = (await state()).find((t) => t.project === 'solo')
  await click(m, '预览移入')
  await click(m, '确认移入')
  await see(m, '3 个工作区')
  await see(d, '对话归属已变化')
  const after = await state()
  assert.equal(after.length, 2)
  assert.deepEqual(
    after.find((t) => t.id === before.id),
    { ...before, project: 'p2', revision: 3 },
  )
  await d.reload()
  await see(d, '收起分屏')
  await see(d, '这里还没有对话')
  await click(d, '阅读研究')
  await d.getByLabel('搜索当前范围').fill('无目录工作')
  await see(d, '未找到匹配内容')
  await d.getByLabel('搜索当前范围').fill('另一端追加')
  await see(d, '待移入')
  for (const p of [m, d])
    assert.ok(
      await p.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('.board').scrollWidth <=
            document.querySelector('.board').clientWidth,
      ),
    )
  assert.deepEqual(errors, [])
  console.log(
    'S13 OK',
    browser.version(),
    after.map((t) => [t.project, t.revision, t.messages.length]),
  )
} finally {
  await browser?.close()
  if (service.exitCode === null) {
    const exit = once(service, 'exit')
    service.kill('SIGTERM')
    await exit
  }
  rmSync(dir, { recursive: true, force: true })
}
