// Tests control only the child fixtures of this disposable loopback host.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  click,
  see,
  enable,
  action,
  list,
  capture,
} from './check-lab-helpers.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 'p5-live-'))
const service = spawn(
  'python3',
  [
    '-m',
    'astral.local_ui',
    '--port',
    '0',
    '--data-dir',
    temp,
    '--git-lab',
    '--runtime-lab',
    '--ssh-demo',
  ],
  { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
)
let browser, url
const errors = [],
  external = []
const entry = '进程与服务 · Mac / notes'
async function page(mobile) {
  const ctx = await browser.newContext({
    hasTouch: mobile,
    serviceWorkers: 'block',
    viewport: mobile
      ? { width: 390, height: 844 }
      : { width: 1360, height: 860 },
  })
  ctx.setDefaultTimeout(9000)
  await ctx.route('**/*', (r) => {
    if (!r.request().url().startsWith(url)) {
      external.push(r.request().url())
      return r.abort()
    }
    return r.continue()
  })
  const p = await ctx.newPage()
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(
    url + '?view=' + (mobile ? 'mobile' : 'desktop') + '&project=p2#projects',
  )
  await click(p, entry)
  await see(p, '暂无操作记录')
  return p
}
const phase = (p, s) =>
  p.locator('.runtime-panel [data-phase="' + s + '"]').waitFor()
const active = (p, kind, running) =>
  p
    .locator(
      '.runtime-panel [data-kind="' +
        kind +
        '"][data-running="' +
        running +
        '"]',
    )
    .waitFor()
async function shot(p, name) {
  await capture(p, name)
  assert.ok(
    await p.evaluate(() =>
      [
        ...document.querySelectorAll(
          '.runtime-panel,.runtime-targets,.runtime-panel .sheet,.workspace-tools',
        ),
      ].every((e) => e.scrollWidth <= e.clientWidth + 1),
    ),
    name,
  )
}
try {
  const [log] = await Promise.race([
    once(service.stdout, 'data'),
    once(service, 'exit'),
  ])
  url = String(log).match(/http:\/\/127\.0\.0\.1:\d+\//)[0]
  const state = async () => (await fetch(url + 'api/state')).json()
  const { chat } = await state()
  const path = url + 'api/runtime/' + chat + '/'
  const snapshot = async (space = 'mac_notes') =>
    (await fetch(path + space)).json()
  assert.equal((await fetch(url + 'api/runtime/other/mac_notes')).status, 403)
  assert.equal(
    (
      await fetch(url + 'api/action', {
        method: 'POST',
        headers: {
          origin: url.slice(0, -1),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'runtime_preview' }),
      })
    ).status,
    403,
  )
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  const d = await page(false),
    m = await page(true)
  await shot(d, 'runtime-empty')
  await enable(d)
  await action(d, '预览启动笔记索引', undefined, false)
  assert.equal((await snapshot()).requests.length, 0)
  await action(d, '预览启动笔记索引')
  await phase(d, 'pending')
  await phase(m, 'pending')
  // Two unrelated proposals must not retarget an open approval card.
  const cardTitle = (p) => p.locator('.runtime-panel .file-main h3')
  await click(d, '预览启动样本巡检')
  await cardTitle(d).filter({ hasText: '启动样本巡检' }).waitFor()
  await see(m, '操作记录 · 2')
  assert.equal(await cardTitle(m).innerText(), '启动笔记索引')
  await click(d, '拒绝操作')
  await phase(d, 'rejected')
  await d
    .locator('.runtime-panel .file-history button')
    .filter({ hasText: '启动笔记索引' })
    .click()
  await phase(d, 'pending')
  assert.ok(
    !(await list(d)).some((t) => ['批准一次', '拒绝操作'].includes(t.name)),
  )
  await click(m, '批准一次')
  await phase(d, 'approved')
  assert.ok(
    !(await list(d)).some((t) => ['确认启动', '撤销审批'].includes(t.name)),
  )
  assert.equal((await state()).workspaceRuntime.mac_notes.active, 0)
  await shot(d, 'runtime-approve')
  await d.route(
    '**/api/action',
    async (r) => {
      assert.equal(r.request().postDataJSON().action, 'runtime_apply')
      const response = await r.fetch()
      assert.equal(response.status(), 200)
      await r.abort('failed')
    },
    { times: 1 },
  )
  await click(d, '确认启动')
  await phase(d, 'done')
  await phase(m, 'done')
  const start = (await snapshot()).requests.find((r) => r.kind === 'service')
  assert.equal(start.after.count, 3)
  assert.equal(start.after.instance, start.id)
  await action(d, '回查状态')
  assert.ok(
    (await d.evaluate(() => window.astralAgent.read())).includes('服务正常'),
  )
  await shot(m, 'runtime-service')
  await d.context().setOffline(true)
  await see(d, '连接中断，等待回查原操作')
  assert.equal(await d.locator('[data-kind]').count(), 0)
  await d.context().setOffline(false)
  await phase(d, 'done')
  await d.reload()
  await phase(d, 'done')
  assert.equal((await snapshot()).targets[1].instance, start.id)
  await click(m, '预览停止笔记索引')
  await phase(m, 'pending')
  await click(m, '批准一次')
  await phase(m, 'approved')
  await click(m, '撤销审批')
  await phase(m, 'cancelled')
  await active(d, 'service', true)
  await click(d, '预览启动样本巡检')
  await phase(d, 'pending')
  await click(d, '批准一次')
  await phase(d, 'approved')
  await click(d, '确认启动')
  await phase(d, 'done')
  await active(m, 'process', true)
  await shot(d, 'runtime-active')
  await click(m, '返回工作区')
  await see(m, '运行中 2 · 待处理 0')
  await shot(m, 'runtime-board')
  await click(m, '进程与服务 · Windows / notes')
  await see(m, '暂无操作记录')
  await active(m, 'service', false)
  await click(m, '返回工作区')
  await click(m, entry)
  await click(d, '预览结束样本巡检')
  await phase(d, 'pending')
  await click(d, '批准一次')
  await phase(d, 'approved')
  await m.setViewportSize({ width: 320, height: 740 })
  await click(m, '预览结束样本巡检')
  await phase(m, 'pending')
  await click(m, '批准一次')
  await phase(m, 'approved')
  await shot(m, 'runtime-narrow')
  await click(m, '确认结束进程')
  await phase(m, 'done')
  await phase(d, 'conflict')
  await active(d, 'process', false)
  await shot(d, 'runtime-conflict')
  await click(m, '预览停止笔记索引')
  await phase(m, 'pending')
  await click(m, '批准一次')
  await phase(m, 'approved')
  await click(d, '文件')
  await click(d, '撤销访问')
  await click(d, '确认撤销访问')
  await see(m, '工作区未授权')
  assert.equal((await snapshot()).requests.length, 0)
  assert.equal(await m.locator('.runtime-panel [data-kind]').count(), 0)
  await click(d, '重新授权')
  await click(d, '确认恢复读取')
  await phase(m, 'cancelled')
  await active(m, 'service', true)
  await m.setViewportSize({ width: 390, height: 844 })
  await click(m, '预览停止笔记索引')
  await phase(m, 'pending')
  await click(m, '批准一次')
  await phase(m, 'approved')
  await click(m, '确认停止服务')
  await phase(m, 'done')
  await active(m, 'service', false)
  await shot(m, 'runtime-stopped')
  const view = await snapshot()
  assert.equal(view.requests.filter((r) => r.state === 'rejected').length, 1)
  assert.equal(view.targets[1].exit, 0)
  assert.equal(view.targets[0].exit, 0)
  assert.equal(view.targets[1].instance, start.id)
  assert.equal(view.requests.filter((r) => r.state === 'done').length, 4)
  assert.equal(view.requests.filter((r) => r.state === 'conflict').length, 1)
  assert.equal(view.requests.filter((r) => r.state === 'cancelled').length, 2)
  assert.deepEqual((await state()).workspaceRuntime.mac_notes, {
    pending: 0,
    active: 0,
  })
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      browser: browser.version(),
      viewports: ['1360x860', '390x844', '320x740'],
      scope: 'loopback only, private child handles',
      pageAgent: {
        proposal: true,
        readback: true,
        approvalAndExecutionHidden: true,
      },
      approvalStayedOnOriginal: true,
      lostStartResponse: true,
      offlineAndReloadSameInstance: true,
      otherWorkspaceIdle: true,
      operations: view.requests.map((r) => [r.mode, r.kind, r.state]).reverse(),
      exitCodes: view.targets.map((t) => t.exit),
      activeAfterStop: 0,
      pageErrors: errors.length,
      externalPageRequests: external.length,
    }),
  )
} finally {
  await browser?.close()
  if (service.exitCode === null && !service.signalCode) {
    const done = once(service, 'exit')
    service.kill()
    await done
  }
  rmSync(temp, { recursive: true, force: true })
}
