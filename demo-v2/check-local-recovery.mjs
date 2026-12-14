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
  const p = await browser.newPage({ viewport: { width: 390, height: 844 } })
  p.setDefaultTimeout(6000)
  const input = p.getByRole('textbox')
  const click = (name) => p.getByRole('button', { name, exact: true }).click()
  const lost = async (route) => {
    await route.fetch()
    await route.abort()
  }
  const action = '**/api/action'
  const state = async () =>
    await (await p.request.get(new URL('/api/state', url).href)).json()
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
  await p.goto(url.href + '?view=desktop')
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
  console.log('PASS · 丢回执、后续编辑、原操作重试、进程停启与单次执行')
} finally {
  await browser?.close()
  await stop()
  await rm(dir, { recursive: true, force: true })
}
