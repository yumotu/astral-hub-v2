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
async function start(port) {
  child = spawn(
    'python3',
    ['-m', 'astral.local_ui', '--data-dir', dir, '--port', String(port)],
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
try {
  const url = await start(0)
  browser = await chromium.launch({ channel: 'chrome' })
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  })
  context.setDefaultTimeout(6000)
  const p = await context.newPage()
  p.setDefaultTimeout(6000)
  const input = p.getByRole('textbox')
  const click = (name) => p.getByRole('button', { name, exact: true }).click()
  const lost = async (route) => {
    await route.fetch()
    await route.abort()
  }
  const action = '**/api/action'
  const state = async () =>
    await (await context.request.get(new URL('/api/state', url).href)).json()
  await p.goto(url.href + '?view=mobile')
  await input.fill('丢失回执')
  await p.route(action, lost, { times: 1 })
  await click('发送')
  await p.waitForFunction(() => document.querySelector('textarea').value === '')
  assert.equal((await state()).messages.length, 1)
  await input.fill('继续编辑')
  await p.route(
    action,
    async (route) => {
      await input.fill('新草稿')
      await lost(route)
    },
    { times: 1 },
  )
  await click('发送')
  await p.locator('.bubble').filter({ hasText: '继续编辑' }).waitFor()
  assert.equal(await input.inputValue(), '新草稿')
  await input.fill('请 e1 整理两份摘要')
  await click('委派专家')
  await p.route(action, lost, { times: 1 })
  await click('确认委派')
  await p.getByText('查看任务').waitFor()
  await p.getByText('确认委派').waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), '')
  const ops = []
  await p.route(
    action,
    async (route) => {
      ops.push(route.request().postDataJSON().op)
      if (ops.length === 1) await route.abort()
      else await route.continue()
    },
    { times: 2 },
  )
  await input.fill('原操作重试')
  await click('发送')
  await p.getByText(/未收到回执/).waitFor()
  await p.reload()
  await click('按原操作重试')
  await p.locator('.bubble').filter({ hasText: '原操作重试' }).waitFor()
  assert.equal(ops.length, 2)
  assert.equal(ops[0], ops[1])
  assert.equal(await input.inputValue(), '')
  await stop()
  await p.getByText(/上次同步/).waitFor()
  await start(url.port)
  await p.getByText('已连接', { exact: true }).waitFor()
  await p.reload()
  await click('查看任务')
  await p.getByText('已完成', { exact: true }).first().waitFor()
  const s = await state()
  assert.equal(s.tasks.length, 1)
  assert.equal(s.tasks[0].calls, 1)
  assert.equal(s.messages.length, 4)
  await click('关闭')
  await click('委派专家')
  await p.getByRole('checkbox').check()
  await click('确认委派')
  await p.getByText('确认委派').waitFor({ state: 'hidden' })
  assert.equal((await state()).tasks.length, 2)
  await p.goto(url.href + '?view=desktop')
  await click('任务与成果')
  async function retryControl(name) {
    await click(name)
    const requests = []
    await p.route(
      action,
      async (route) => {
        requests.push(route.request().postDataJSON())
        if (requests.length === 1) await route.abort()
        else await route.continue()
      },
      { times: 2 },
    )
    const button = '确认' + (name === '预览分享' ? '分享' : name)
    await click(button)
    await p.getByText(/未收到回执/).waitFor()
    await p.waitForFunction(
      async (start) =>
        (await (await fetch('/api/state')).json()).now > start + 1,
      (await state()).now,
    )
    await click(button)
    await p.getByText(button, { exact: true }).waitFor({ state: 'hidden' })
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0], requests[1])
  }
  await retryControl('批准')
  await retryControl('预览分享')
  assert.equal((await state()).shares.length, 1)
  console.log('PASS · 批准与分享重试沿用原编号和期限')

  const attempts = []
  await context.route(action, async (route) => {
    if (route.request().postDataJSON().action === 'preview')
      return route.continue()
    attempts.push(route.request().postDataJSON())
    if (attempts.length <= 3) return route.abort()
    await route.continue()
  })
  await click('预览分享')
  await click('确认分享')
  await p.getByText(/未收到回执/).waitFor()
  await p.close()
  const open = async () => {
    const page = await context.newPage()
    await page.goto(url.href + '?view=mobile')
    await page.getByRole('textbox').waitFor()
    return page
  }
  const a = await open(),
    b = await open()
  const retry = (page) => page.getByRole('button', { name: '按原操作重试' })
  await Promise.all([retry(a).waitFor(), retry(b).waitFor()])
  assert.equal(attempts.length, 1)
  await b.getByRole('textbox').fill('独立草稿')
  assert.equal(await a.getByRole('textbox').inputValue(), '')
  await Promise.all(
    [a, b].map(async (page, i) => {
      await page.getByRole('textbox').fill('新消息' + i)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await page.getByText(/未收到回执/).waitFor()
      await page.getByRole('textbox').fill('后续草稿' + i)
    }),
  )
  await Promise.all([a, b].map((page) => retry(page).nth(2).waitFor()))
  await stop()
  await a.getByText(/上次同步/).waitFor()
  assert.equal(await retry(a).count(), 3)
  assert(await retry(a).first().isDisabled())
  await start(url.port)
  await Promise.all(
    [a, b].map((page) => page.getByText('已连接', { exact: true }).waitFor()),
  )
  assert.equal(attempts.length, 3)
  const button = (page, cmd) =>
    page
      .locator('.local-alert span')
      .filter({ hasText: cmd.op.slice(0, 8) })
      .getByText('按原操作重试')
  // A different synthetic chat at the same origin must not inherit either queue or draft.
  const other = await context.newPage()
  await other.route('**/api/state', async (route) => {
    const snapshot = await state()
    await route.fulfill({
      json: { ...snapshot, chat: 'different-chat', messages: [], tasks: [] },
    })
  })
  await other.goto(url.href + '?view=mobile')
  await other.getByRole('textbox').waitFor()
  assert.equal(await retry(other).count(), 0)
  assert.equal(await other.getByRole('textbox').inputValue(), '')
  await other.close()
  const original = attempts[0]
  // Both windows explicitly retry the same confirmed share.
  await Promise.all(
    [a, b].map((page) => button(page, original).evaluate((el) => el.click())),
  )
  await Promise.all(
    [a, b].map((page) => button(page, original).waitFor({ state: 'hidden' })),
  )
  assert.equal(attempts.length, 4)
  assert.deepEqual(attempts[3], original)
  assert.equal((await state()).shares.length, 2)
  // A receipt appears while the tab still holds its stale retry button.
  await a.route('**/api/state', (route) => route.abort())
  await button(a, attempts[1]).click()
  await a.getByText(/上次同步/).waitFor()
  assert.equal(attempts.length, 4)
  assert.equal(await retry(a).count(), 2)
  await a.unroute('**/api/state')
  await a.getByText('已连接', { exact: true }).waitFor()
  const accepted = await context.request.post(
    new URL('/api/action', url).href,
    {
      headers: { Origin: url.origin },
      data: attempts[1],
    },
  )
  assert(accepted.ok())
  await button(a, attempts[1]).waitFor({ state: 'hidden' })
  assert.equal(attempts.length, 4)
  await button(a, attempts[2]).click()
  await Promise.all(
    [a, b].map((page) => retry(page).first().waitFor({ state: 'hidden' })),
  )
  assert.equal(attempts.length, 5)
  assert.deepEqual(attempts[4], attempts[2])
  assert.equal((await state()).messages.length, 7)
  assert.equal(await a.getByRole('textbox').inputValue(), '后续草稿0')
  assert.equal(await b.getByRole('textbox').inputValue(), '后续草稿1')
  console.log('PASS · 关窗重开、双窗并发、断线保留、对账和独立草稿')
  console.log('PASS · 丢回执、后续编辑、原操作重试、进程停启与单次执行')
} finally {
  await browser?.close()
  await stop()
  await rm(dir, { recursive: true, force: true })
}
