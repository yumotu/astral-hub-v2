// Requires build:local. Each test run owns a fresh directory and a loopback port.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir = await mkdtemp(join(tmpdir(), 'astral-local-'))
let child, browser
async function start(port, paused = false) {
  child = spawn(
    'python3',
    [
      '-m',
      'astral.local_ui',
      '--data-dir',
      dir,
      '--port',
      String(port),
      ...(paused ? ['--pause-executor'] : []),
    ],
    {
      cwd: new URL('../', import.meta.url),
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  const line = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => {
      throw Error('host stopped')
    }),
  ])
  return new URL(String(line[0]).trim().split(' ').pop())
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return
  const done = once(child, 'exit')
  child.kill()
  await done
}
const button = (p, name) => p.getByRole('button', { name, exact: true })
const click = (p, name) => button(p, name).click()
const see = (p, text) =>
  p.getByText(text).filter({ visible: true }).first().waitFor()
async function shot(p, file) {
  if (process.env.PREVIEW_DIR)
    await p.screenshot({ path: join(process.env.PREVIEW_DIR, file + '.png') })
  assert.ok(
    await p.evaluate(() =>
      [...document.querySelectorAll('.scroll, .sheet, .reading')].every(
        (el) => el.scrollWidth <= el.clientWidth + 1,
      ),
    ),
  )
}
try {
  const url = await start(0, true)
  browser = await chromium.launch({ channel: 'chrome' })
  const ctx = await browser.newContext()
  ctx.setDefaultTimeout(9500)
  const errors = []
  ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)))
  ctx.on('request', (req) => {
    if (
      req.url().startsWith('http') &&
      new URL(req.url()).origin !== url.origin
    )
      errors.push(req.url())
  })
  const phone = await ctx.newPage()
  const desktop = await ctx.newPage()
  await phone.setViewportSize({ width: 390, height: 844 })
  await desktop.setViewportSize({ width: 1360, height: 860 })
  await phone.goto(url.href + '?view=mobile')
  await desktop.goto(url.href + '?view=desktop')
  const state = async () =>
    (await ctx.request.get(url.href + 'api/state')).json()
  await see(desktop, '暂无任务')
  await click(desktop, '专家')
  await see(desktop, '尚未记录')
  await click(desktop, '添加偏好')
  const note = '先核对桌面操作'
  await desktop.getByLabel('偏好内容').fill(note)
  assert.ok(await button(desktop, '保存偏好').isDisabled())
  await desktop.getByLabel('允许留存').check()
  await desktop.getByLabel('交给本专家').check()
  await click(desktop, '保存偏好')
  await see(desktop, '生效中')
  await shot(desktop, 'experts')
  await desktop.getByText('导出模板与创建副本').click()
  const editor = desktop.getByLabel('模板 JSON')
  const template = JSON.parse(await editor.inputValue())
  assert.deepEqual(Object.keys(template).sort(), [
    'capability',
    'instruction',
    'version',
  ])
  await editor.fill(JSON.stringify({ ...template, memory: note }))
  await see(desktop, '模板无效')
  await click(desktop, '恢复当前模板')
  await desktop.getByLabel('指令').selectOption('cited')
  await click(desktop, '导入为新专家')
  await see(desktop, '资料研究员 · e2')
  await see(desktop, '尚未记录')
  const text = phone.getByLabel('PA 消息')
  async function prepare(task, expert, project) {
    await text.fill(task)
    await click(phone, '委派专家')
    await phone.getByLabel('执行专家').selectOption(expert)
    await phone.getByLabel('项目范围').selectOption(project)
  }
  async function send() {
    await click(phone, '确认委派')
    await button(phone, '确认委派').waitFor({ state: 'hidden' })
  }
  await prepare('原始对照', 'e1', 'p1')
  await phone.getByLabel(/使用项目偏好/).check()
  await see(phone, '本地执行器不可用')
  await shot(phone, 'scope')
  await send()
  const queued = (await state()).tasks[0]
  assert.equal(queued.calls, 0)
  await stop()
  await start(url.port)
  await click(desktop, '工作台')
  await see(desktop, note)
  assert.match(
    await desktop.locator('article summary').first().innerText(),
    /来源 B/,
  )
  assert.equal((await state()).tasks[0].run_id, queued.run_id)
  await desktop.locator('article summary').filter({ hasText: '来源 A' }).click()
  await see(desktop, '手机访谈')
  await desktop.locator('article summary').filter({ hasText: '来源 B' }).click()
  await see(desktop, '桌面观察')
  await shot(desktop, 'expert-result')
  await click(desktop, '回到对话')
  await see(desktop, '原始对照')
  await prepare('另一个项目', 'e1', 'p2')
  await see(phone, '本次不使用项目偏好')
  await send()
  await prepare('另一个身份', 'e2', 'p1')
  await see(phone, '本次不使用项目偏好')
  await send()
  await text.fill('保留草稿')
  await click(phone, '导航')
  await click(phone, '专家')
  await see(phone, note)
  await shot(phone, 'phone-expert')
  await click(phone, '查看获准任务')
  const dialog = phone.getByRole('dialog')
  await see(dialog, '原始对照')
  assert.equal(await dialog.locator('.local-row').count(), 1)
  await click(phone, '关闭')
  await phone.getByLabel('执行专家').selectOption('e2')
  await click(phone, '查看获准任务')
  await see(dialog, '〔A〕')
  assert.equal(await dialog.locator('.local-row').count(), 1)
  assert.ok(!(await dialog.innerText()).includes(note))
  await click(phone, '关闭')
  await click(phone, '导航')
  await click(phone, '个人助手')
  assert.equal(await text.inputValue(), '保留草稿')
  await prepare('旧版本确认', 'e1', 'p1')
  await phone.getByLabel(/使用项目偏好/).check()
  await click(desktop, '专家')
  await desktop.getByLabel('执行专家').selectOption('e1')
  // The phone must drop a stale preference even if polling has not completed.
  let release, captured
  const stale = new Promise((resolve) => {
    captured = resolve
  })
  const hold = new Promise((resolve) => {
    release = resolve
  })
  await phone.route('**/api/state', async (route) => {
    const old = await route.fetch()
    captured()
    await hold
    await route.fulfill({ response: old }).catch(() => {})
  })
  await Promise.race([
    stale,
    new Promise((_, reject) =>
      setTimeout(() => reject(Error('old snapshot was not captured')), 3000),
    ),
  ])
  await click(desktop, '更正偏好')
  await desktop.getByLabel('偏好内容').fill('先看手机')
  await click(desktop, '保存偏好')
  await see(phone, '偏好已变更')
  assert.ok(await button(phone, '确认委派').isDisabled())
  release()
  await phone.unroute('**/api/state')
  await phone.getByText('偏好已变更', { exact: false }).waitFor()
  assert.ok(!(await phone.locator('body').innerText()).includes(note))
  await click(phone, '退回草稿')
  await click(desktop, '撤销偏好')
  await click(desktop, '确认撤销')
  await see(desktop, '已撤销')
  await click(desktop, '删除偏好')
  await click(desktop, '确认删除')
  await see(desktop, '已删除')
  await stop()
  await start(url.port)
  const final = await state()
  assert.deepEqual(
    final.tasks.map((t) => [t.project, t.expert, t.calls, t.state]),
    [
      ['p1', 'e1', 1, 'completed'],
      ['p2', 'e1', 1, 'completed'],
      ['p1', 'e2', 1, 'completed'],
    ],
  )
  for (const value of [note, '先看手机']) {
    assert.ok(!JSON.stringify(final).includes(value))
    assert.ok(
      !(await desktop.evaluate(() => JSON.stringify(localStorage))).includes(
        value,
      ),
    )
  }
  assert.deepEqual(errors, [])
  console.log(
    'PASS · 模板隔离、两窗修订、双项目、来源回查、草稿和失效清理、暂停恢复',
    browser.version(),
  )
} finally {
  await browser?.close()
  await stop()
  await rm(dir, { recursive: true, force: true })
}
