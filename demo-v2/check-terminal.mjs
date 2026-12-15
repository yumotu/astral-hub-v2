// T08 · S08, S09, S21. The host is disposable. No browser requests leave loopback.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  button,
  click,
  see,
  capture,
  list,
  enable,
  action,
} from './check-lab-helpers.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 't08-terminal-'))
const errors = [],
  external = [],
  calls = [],
  sent = []
let browser, service, url, chat
async function start(port = 0) {
  service = spawn(
    'python3',
    [
      '-m',
      'astral.local_ui',
      '--data-dir',
      tmp,
      '--port',
      String(port),
      '--terminal-lab',
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const [line] = await Promise.race([
    once(service.stdout, 'data'),
    once(service, 'exit'),
  ])
  url = String(line).match(/http:\/\/127\.0\.0\.1:\d+\//)[0]
}
async function stop() {
  if (!service || service.exitCode !== null || service.signalCode) return
  const done = once(service, 'exit')
  service.kill()
  await done
}
async function page(view, hash) {
  const ctx = await browser.newContext({
    hasTouch: view === 'mobile',
    serviceWorkers: 'block',
    viewport:
      view === 'mobile'
        ? { width: 390, height: 844 }
        : { width: 1360, height: 860 },
  })
  ctx.setDefaultTimeout(10000)
  await ctx.route('**/*', (r) => {
    if (!r.request().url().startsWith(url)) {
      external.push(r.request().url())
      return r.abort()
    }
    if (r.request().method() === 'POST')
      sent.push(r.request().postDataJSON().action)
    return r.continue()
  })
  const p = await ctx.newPage()
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(url + '?view=' + view + hash)
  await see(p, '已连接')
  return p
}
const state = async () => (await fetch(url + 'api/state')).json()
const path = (space = 'mac_notes', id = '') =>
  url + 'api/terminal/' + chat + '/' + space + (id ? '/' + id : '')
const jobs = async (space, id) =>
  (await (await fetch(path(space, id))).json()).jobs
const lookup = async (id) =>
  (await jobs('mac_notes', id)).find((r) => r.id === id)
const post = (cmd, owner = chat) =>
  fetch(url + 'api/action', {
    method: 'POST',
    headers: {
      Origin: new URL(url).origin,
      'Content-Type': 'application/json',
      ...(owner ? { 'X-Astral-Chat': owner } : {}),
    },
    body: JSON.stringify(cmd),
  })
const phase = (p, name) =>
  p.locator('.terminal-detail [data-phase="' + name + '"]').waitFor()
const select = (p, text, value) =>
  p.getByLabel(text, { exact: true }).selectOption(value)
const latest = (p) => p.locator('.file-history button').first().click()
async function preview(p, recipe, name = '访谈纪要.md') {
  await select(p, '输入文件', name)
  await select(p, '只读命令', recipe)
  await click(p, '预览作业')
  await phase(p, 'pending')
}
async function approve(p) {
  await click(p, '批准一次')
  await phase(p, 'approved')
}
const privateActions = async (p) =>
  assert.ok(
    !(await list(p)).some((t) =>
      ['批准一次', '拒绝作业', '撤销审批', '确认启动', '撤销访问'].includes(
        t.name,
      ),
    ),
  )
try {
  await start()
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  chat = (await state()).chat
  const mac = join(tmp, 'files-' + chat, 'mac_notes', '访谈纪要.md')
  const original = readFileSync(mac, 'utf8')
  const d = await page('desktop', '#projects'),
    m = await page('mobile', '#terminal')
  await click(d, '阅读研究')
  await button(d, '终端作业').first().click()
  await see(d, '暂无作业')
  await see(m, '暂无作业')
  await capture(d, 'term-empty-desktop')
  assert.deepEqual(await list(d), [])
  await enable(d)
  await action(d, '预览作业', undefined, false)
  assert.equal((await jobs()).length, 0)
  calls.push(await action(d, '只读命令', 'outline'))
  calls.push(await action(d, '预览作业'))
  await phase(d, 'pending')
  await privateActions(d)
  const first = (await jobs())[0]
  const startCmd = {
    action: 'term_start',
    request: first.id,
    proof: first.proof,
    space: first.space,
    op: crypto.randomUUID(),
  }
  assert.equal((await post(startCmd)).status, 409)
  assert.equal((await post(startCmd, '')).status, 403)
  assert.equal(
    (await post({ ...startCmd, space: 'windows_notes' })).status,
    403,
  )
  assert.equal((await post({ ...startCmd, command: 'stats' })).status, 400)
  assert.equal((await fetch(path('windows_notes', first.id))).status, 403)
  assert.ok(!(await lookup(first.id)).run)
  await latest(m)
  await phase(m, 'pending')
  await capture(m, 'term-approve-phone')
  await approve(m)
  await phase(d, 'approved')
  await privateActions(d)
  let originalStart
  await d.route(
    '**/api/action',
    async (route) => {
      originalStart = route.request().postDataJSON()
      const response = await route.fetch()
      assert.equal(response.status(), 200)
      await route.abort('failed')
    },
    { times: 1 },
  )
  await click(d, '确认启动')
  await see(d, '正在检查 Markdown 标题')
  await see(m, '正在检查 Markdown 标题')
  assert.equal(originalStart.action, 'term_start')
  const early = await lookup(first.id)
  assert.ok(
    early.run && early.report.started && early.report.exit === undefined,
  )
  await m.context().setOffline(true)
  await see(m, '连接已中断')
  assert.equal(await m.locator('.terminal-output').count(), 0)
  await phase(d, 'unknown')
  await see(d, '尚无退出回执')
  await capture(d, 'term-wait-desktop')
  assert.equal((await lookup(first.id)).report.exit, undefined)
  const port = Number(new URL(url).port)
  await stop()
  await see(d, '连接已中断')
  await start(port)
  await m.context().setOffline(false)
  await phase(d, 'done')
  await phase(m, 'done')
  await see(d, '退出码 0')
  await see(m, '退出码 0')
  const finished = await lookup(first.id)
  assert.equal(finished.run, early.run)
  assert.equal(finished.report.pid, early.report.pid)
  assert.equal(finished.report.exit, 0)
  assert.deepEqual(
    finished.report.lines.slice(0, early.report.lines.length),
    early.report.lines,
  )
  assert.equal((await post(originalStart)).status, 200)
  assert.equal((await post(startCmd)).status, 409)
  assert.equal((await lookup(first.id)).run, early.run)
  assert.equal((await jobs()).length, 1)
  assert.equal(sent.filter((a) => a === 'term_start').length, 0) // original was intercepted on the page
  assert.equal(readFileSync(mac, 'utf8'), original)
  console.log('lost reply, offline phone and in-flight host restart passed')
  await m.reload()
  await phase(m, 'done')
  await see(m, '第 1 行')
  await capture(m, 'term-done-phone')
  await capture(d, 'term-done-desktop')
  if (!(await list(d)).length) await enable(d)
  calls.push(await action(d, '回查输出'))
  await see(d, '已核对原作业')
  assert.ok(
    (await d.evaluate(() => window.astralAgent.read())).includes('退出码 0'),
  )
  await preview(m, 'slow')
  await approve(m)
  await click(m, '确认启动')
  await see(m, '模拟长时间等待')
  await phase(m, 'unknown')
  await capture(m, 'term-wait-phone')
  await phase(m, 'timeout')
  await see(m, '退出码 -9')
  const timeout = await lookup((await jobs())[0].id)
  assert.ok(timeout.report.stopped && timeout.report.exit < 0)
  assert.ok(timeout.report.lines.length > 0)
  await capture(m, 'term-timeout-phone')
  console.log('deadline and retained partial output passed')
  await preview(d, 'outline', '待办.txt')
  await approve(d)
  await click(d, '确认启动')
  await phase(d, 'failed')
  await see(d, 'stderr · 未找到一级标题')
  await see(d, '退出码 2')
  const failure = await lookup((await jobs())[0].id)
  await preview(d, 'stats')
  await approve(d)
  const stale = (await jobs())[0]
  writeFileSync(mac, original + '另一个窗口已修改\n')
  await phase(d, 'conflict')
  assert.equal(
    (await post({ ...startCmd, proof: stale.proof, request: stale.id })).status,
    409,
  )
  await preview(d, 'stats')
  await click(d, '拒绝作业')
  await phase(d, 'rejected')
  await preview(d, 'stats')
  await approve(d)
  await click(d, '确认启动')
  await phase(d, 'done')
  await d.locator('.terminal-output').getByText(/字节/).waitFor()
  const stats = await lookup((await jobs())[0].id)
  assert.ok(stats.report.lines.some(([, line]) => line.includes(stats.sha)))
  assert.deepEqual(await jobs('windows_notes'), [])
  await select(m, '终端工作区', 'mac_review')
  await m.setViewportSize({ width: 320, height: 740 })
  await see(m, '暂无可用文本')
  await capture(m, 'term-empty-narrow')
  await select(m, '终端工作区', 'mac_notes')
  await latest(m)
  await see(m, '退出码 0')
  await m.locator('.terminal-output').getByText(/字节/).waitFor()
  await capture(m, 'term-stats-narrow')
  await enable(m)
  calls.push(await action(m, '回查输出'))
  await see(m, '已核对原作业')
  // The browser lost the start request before host acceptance. Reload must
  // look up its original ID, and a late delivery cannot use a cancelled grant.
  await preview(d, 'stats')
  await approve(d)
  let delayed
  await d.route(
    '**/api/action',
    async (route) => {
      delayed = route.request().postDataJSON()
      await route.abort('failed')
    },
    { times: 1 },
  )
  await click(d, '确认启动')
  await see(d, '未收到回执')
  await d.reload()
  await see(d, '未收到回执')
  await phase(d, 'approved')
  assert.ok(await button(d, '确认启动').isDisabled())
  assert.equal((await lookup(delayed.request)).run, undefined)
  await click(d, '停止等待')
  await click(d, '撤销审批')
  await phase(d, 'cancelled')
  assert.equal((await post(delayed)).status, 409)
  assert.equal((await lookup(delayed.request)).run, undefined)
  await preview(d, 'stats')
  await approve(d)
  const approved = (await jobs())[0]
  await click(d, '文件与权限')
  await click(d, '撤销访问')
  await click(d, '确认撤销访问')
  await see(m, '工作区未授权')
  assert.deepEqual(await list(m), [])
  assert.equal(await m.locator('.terminal-output').count(), 0)
  assert.deepEqual(await jobs(), [])
  await click(d, '重新授权')
  await click(d, '确认恢复读取')
  await see(m, '已撤销')
  assert.equal(
    (await post({ ...startCmd, proof: approved.proof, request: approved.id }))
      .status,
    409,
  )
  assert.equal((await state()).terminal.counts.mac_notes, 0)
  await enable(m)
  calls.push(await action(m, new RegExp(first.id.slice(0, 8))))
  await phase(m, 'done')
  await see(m, '第 1 行')
  await privateActions(m)
  assert.equal((await lookup(first.id)).run, early.run)
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      browser: browser.version(),
      viewports: ['1360x860', '390x844', '320x740'],
      agentActions: calls,
      invalid: {
        unapproved: 409,
        wrongDevice: 403,
        missingOwner: 403,
        extraCommand: 400,
        versionConflict: 409,
        oldApproval: 409,
      },
      recovery: {
        droppedStartReply: true,
        pendingOnReloadBeforeAcceptance: true,
        lateStartAfterCancel: 409,
        phoneOffline: true,
        hostRestartDuringRun: true,
        seenWaiting: true,
        sameRun: true,
        sameProcess: true,
        oldOutputPreserved: true,
        exit: finished.report.exit,
        lines: finished.report.lines.length,
        duplicateReceipt: 200,
        freshStart: 409,
      },
      deadline: {
        exit: timeout.report.exit,
        stopped: timeout.report.stopped,
        retainedLines: timeout.report.lines.length,
      },
      stderrExit: failure.report.exit,
      statsDigestMatched: true,
      states: (await jobs()).map((j) => j.state),
      externalRequests: external.length,
      pageErrors: errors.length,
    }),
  )
} finally {
  await browser?.close()
  await stop()
  rmSync(tmp, { recursive: true, force: true })
}
