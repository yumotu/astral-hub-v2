import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const portProbe = createServer().listen(0, '127.0.0.1')
await once(portProbe, 'listening')
const port = String(portProbe.address().port)
await new Promise((resolve) => portProbe.close(resolve))
const url = 'http://127.0.0.1:' + port
const dir = mkdtempSync(join(tmpdir(), 'astral-qa-'))
let service, browser
async function start(directory = dir) {
  service = spawn(
    'python3',
    ['-m', 'astral.local_ui', '--port', port, '--data-dir', directory],
    { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] },
  )
  for (let i = 0; i < 80 && service.exitCode === null; i++) {
    try {
      const res = await fetch(url)
      await res.body?.cancel()
      if (res.ok) return
    } catch {}
    await sleep(100)
  }
  throw Error('local server failed to start')
}
async function stop() {
  if (!service || service.exitCode !== null || service.signalCode) return
  const exited = once(service, 'exit')
  service.kill('SIGTERM')
  await exited
}
const errors = []
const see = (page, text) =>
  page.getByText(text, { exact: false }).first().waitFor()
const click = (page, name) =>
  page.getByRole('button', { name, exact: true }).first().click()
const shot = async (page, name) => {
  if (process.env.PREVIEW_DIR)
    await page.screenshot({
      path: join(process.env.PREVIEW_DIR, name + '.png'),
    })
}
async function open(ctx, width, height, path = '/') {
  const page = await ctx.newPage()
  page.setDefaultTimeout(6000)
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width, height })
  await page.goto(url + path)
  return page
}
try {
  await start()
  browser = await chromium.launch({ channel: 'chrome' })
  const ctx = await browser.newContext()
  ctx.on('request', (req) => {
    if (/^https?:/.test(req.url()) && new URL(req.url()).origin !== url)
      errors.push(req.url())
  })
  const phone = await open(ctx, 390, 844)
  const desktop = await open(ctx, 1360, 860)
  await click(desktop, '任务与成果')
  const state = async () => (await ctx.request.get(url + '/api/state')).json()
  const initial = await state()
  assert.equal(initial.messages.length, 0)
  assert.equal(initial.tasks.length, 0)
  await see(phone, '已连接')
  const editor = phone.getByLabel('PA 消息')
  await editor.fill('持久化消息')
  await click(phone, '发送')
  await see(phone, '消息已保存')
  await editor.fill('交互调研汇总')
  await click(phone, '委派专家')
  await phone.getByRole('checkbox').check()
  await shot(phone, 'mobile')
  await click(phone, '确认委派')
  await see(phone, '查看任务')
  await see(desktop, '批准')
  const before = await state()
  assert.equal(before.tasks.length, 1)
  assert.equal(before.tasks[0].calls, 1)
  await shot(desktop, 'approval')
  await stop()
  await see(phone, '未连接')
  await start()
  await see(phone, '已连接')
  const restored = await state()
  assert.deepEqual(restored.tasks, before.tasks)
  assert.deepEqual(restored.messages, before.messages)
  console.log('restart preserved pending task and messages')
  await click(desktop, '批准')
  await click(desktop, '确认批准')
  await see(desktop, '预览分享')
  const task = (await state()).tasks[0]
  assert.equal(task.calls, 1)
  assert.equal(task.writes, 1)
  assert.deepEqual(task.sources, ['A', 'B'])
  await shot(desktop, 'result')
  await click(desktop, '预览分享')
  await click(desktop, '确认分享')
  const [recipient] = await Promise.all([
    ctx.waitForEvent('page', { timeout: 6000 }),
    desktop.getByRole('link', { name: '打开 B 的分享页' }).click(),
  ])
  recipient.setDefaultTimeout(6000)
  await see(recipient, task.artifact.body)
  await shot(recipient, 'shared')
  await click(desktop, '撤销分享')
  await click(desktop, '确认撤销')
  await see(recipient, '分享不可用')
  await recipient.reload()
  await see(recipient, '分享不可用')
  assert.ok(
    !(await recipient.locator('body').innerText()).includes(task.artifact.body),
  )
  console.log('approval, sources, sharing and revocation OK')
  for (const [action, confirm] of [
    ['拒绝', '确认拒绝'],
    ['取消任务', '确认取消'],
  ]) {
    await editor.fill('测试' + action)
    await click(phone, '委派专家')
    await phone.getByRole('checkbox').check()
    await click(phone, '确认委派')
    await see(desktop, '等待审批')
    await click(desktop, action)
    await click(desktop, confirm)
    await desktop
      .locator('article')
      .getByText('已取消', { exact: true })
      .waitFor()
    const latest = (await state()).tasks.at(-1)
    assert.equal(latest.state, 'cancelled')
    assert.equal(latest.writes, 0)
  }
  console.log('reject and cancel OK')
  await phone.route(
    '**/api/action',
    async (route) => {
      const res = await route.fetch()
      assert.equal(res.status(), 200)
      await route.abort('connectionreset')
    },
    { times: 1 },
  )
  await editor.fill('回执丢失后核对')
  await click(phone, '发送')
  await phone
    .locator('.bubble')
    .filter({ hasText: '回执丢失后核对' })
    .first()
    .waitFor()
  await phone.waitForFunction(
    () => document.querySelector('textarea').value === '',
  )
  assert.equal(await editor.inputValue(), '')
  await shot(phone, 'dropped')
  assert.equal(
    (await state()).messages.filter((m) => m.text === '回执丢失后核对').length,
    1,
  )
  await phone.route(
    '**/api/action',
    async (route) => {
      const res = await route.fetch()
      assert.equal(res.status(), 200)
      await sleep(250)
      await route.abort('connectionreset')
    },
    { times: 1 },
  )
  await editor.fill('新委派回执丢失')
  await click(phone, '委派专家')
  await click(phone, '确认委派')
  await editor.fill('继续编辑的草稿')
  await phone.locator('.bubble').filter({ hasText: '新委派回执丢失' }).waitFor()
  await phone
    .getByRole('button', { name: '确认委派' })
    .waitFor({ state: 'hidden' })
  assert.equal(await editor.inputValue(), '继续编辑的草稿')
  await phone.reload()
  await see(phone, '已连接')
  assert.equal(await editor.inputValue(), '继续编辑的草稿')
  assert.equal((await state()).tasks.length, 4)
  console.log('lost responses reconciled; newer draft survived refresh')
  for (const page of ctx.pages())
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    )
  // Keep the browser origin fixed while switching between two local instances.
  await phone.route('**/api/action', (route) => route.abort(), { times: 1 })
  await editor.fill('仅在原库重试')
  await click(phone, '发送')
  await see(phone, '未收到回执')
  for (const page of ctx.pages()) await page.close()
  await stop()
  await start(join(dir, 'other-instance'))
  const empty = await open(ctx, 390, 844)
  await see(empty, '已连接')
  assert.notEqual((await state()).chat, initial.chat)
  assert.equal(await empty.getByText('按原操作重试').count(), 0)
  assert.equal((await state()).messages.length, 0)
  await empty.close()
  await stop()
  await start()
  const original = await open(ctx, 1360, 860, '/?view=desktop#chat')
  await see(original, '按原操作重试')
  assert.equal((await state()).chat, initial.chat)
  const matching = async () =>
    (await state()).messages.filter((m) => m.text === '仅在原库重试')
  assert.equal((await matching()).length, 0)
  await click(original, '按原操作重试')
  await original.locator('.bubble').filter({ hasText: '仅在原库重试' }).waitFor()
  assert.equal((await matching()).length, 1)
  console.log('pending operations isolated across data directories on same port')
  assert.deepEqual(errors, [])
  console.log('local integration OK', browser.version())
} finally {
  await browser?.close()
  await stop()
  rmSync(dir, { recursive: true, force: true })
}
