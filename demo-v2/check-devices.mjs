import { chromium } from 'playwright-core'
import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'astral-p3-check-'))
let child, browser, url
const errors = []
async function start() {
  child = spawn(
    'python3',
    ['-m', 'astral.relay_ui', '--port', '0', '--data-dir', directory],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const output = createInterface({ input: child.stdout })
  const line = await Promise.race([once(output, 'line'), once(child, 'exit')])
  assert.match(line[0], /^http:\/\/127\.0\.0\.1:\d+\/$/)
  url = line[0]
}
async function stop() {
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit')
    child.kill('SIGINT')
    assert.equal((await exited)[0], 0)
  }
}
const see = (p, t) => p.getByText(t, { exact: false }).first().waitFor()
const button = (p, t) => p.getByRole('button', { name: t, exact: true })
const click = (p, t) => button(p, t).click()
const shot = async (p, n) => {
  assert.equal(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
  )
  if (process.env.PREVIEW_DIR)
    await p.screenshot({ path: join(process.env.PREVIEW_DIR, n + '.png') })
}
async function open(device, phone, existing) {
  const context =
    existing ||
    (await browser.newContext({
      viewport: phone
        ? { width: 390, height: 844 }
        : { width: 1360, height: 860 },
      isMobile: phone,
      hasTouch: phone,
    }))
  const page = await context.newPage()
  page.setDefaultTimeout(7000)
  page.on('pageerror', (err) => errors.push(String(err)))
  await page.route('**/*', (route) => {
    if (route.request().url().startsWith(url)) return route.continue()
    errors.push('unexpected origin')
    return route.abort()
  })
  await page.goto(
    url + '?device=' + device + '&view=' + (phone ? 'android' : 'desktop'),
  )
  await see(page, '设备在线')
  return page
}
const read = async (d, role = 'android', binding = '') => {
  const res = await fetch(url + 'api/' + role + '/' + d, {
    headers: { 'X-P3-Link': binding },
  })
  assert.ok(res.ok)
  return res.json()
}
async function send(page, t) {
  await page.getByLabel('续写消息').fill(t)
  await click(page, '发送消息')
}

async function pendingOutsideWindow(page, d) {
  // Simulate an accepted approval request whose POST response is lost.
  // Keep polls offline until 13 further operations have displaced its receipt.
  const endpoint = url + 'api/android/' + d
  const polls = endpoint + '?*'
  const offline = (r) => r.abort('failed')
  const post = async (body) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Origin: new URL(url).origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
  }
  let body
  await page.route(
    endpoint,
    async (r) => {
      body = r.request().postDataJSON()
      await page.route(polls, offline)
      const response = await r.fetch()
      assert.ok(response.ok())
      await r.abort('failed')
    },
    { times: 1 },
  )
  await click(page, '请求保存摘要')
  await see(page, '未收到回执')
  await see(page, '中转未连接')
  await post({ ...body, action: 'reject' })
  for (let i = 0; i < 13; i++) {
    const op = 'offline-' + i
    await post({ ...body, op })
    await post({ ...body, action: 'reject', op })
  }
  const state = await read(d, 'desktop')
  assert.equal(state.jobs.length, 12)
  assert.ok(!state.jobs.some((job) => job.id === body.op))
  await page.unroute(polls, offline)
  await see(page, '已拒绝')
  assert.equal(await button(page, '查询回执').count(), 0)
  assert.ok(await button(page, '请求保存摘要').isEnabled())
}

async function manualRecovery() {
  // Prepare an isolated lost-receipt case with the service stopped. There
  // is deliberately no browser API to manufacture an unknown outcome.
  execFileSync(
    'python3',
    [
      '-c',
      `
import sys, time
from astral.relay import HOST, Relay
clock = [time.time() - 3]
r = Relay(sys.argv[1], lambda: clock[0])
r.tick("mac")
v = r.sync("mac", HOST)
r.action("mac", HOST, dict(action="send", op="no-receipt", workspace=v["workspace"],
    thread=v["thread"], after=v["messages"][-1]["id"], text="未确认的合成操作"))
clock[0] += 2
assert r.claim("mac") == "no-receipt"
def fail(_):
    raise ConnectionError
try:
    r.execute("mac", "no-receipt", fail)
except ConnectionError:
    pass
assert r.sync("mac", HOST)["jobs"][-1]["state"] == "unknown"
`,
      directory,
    ],
    { cwd: root },
  )
  await start()
  const desktop = await open('mac', false)
  await click(desktop, '核对原操作')
  await click(desktop, '继续等待')
  assert.equal((await read('mac', 'desktop')).current, 'no-receipt')
  await click(desktop, '核对原操作')
  await click(desktop, '确认未执行')
  await see(desktop, '原端人工确认未执行')
  assert.equal(await desktop.locator('article').count(), 4)
  await send(desktop, '核对后新操作')
  await see(desktop, '核对后新操作')
  const state = await read('mac', 'desktop')
  assert.equal(state.messages.length, 5)
  assert.equal(state.jobs.at(-2).state, 'audited_absent')
  assert.equal(state.jobs.at(-1).state, 'done')
  await desktop.close()
}
async function exercise(d) {
  let mobile = await open(d, true)
  const controller = mobile.context()
  let desktop = await open(d, false)
  const native = (await read(d, 'desktop')).thread
  await shot(mobile, d + '-empty')
  await click(mobile, '发起配对')
  await see(desktop, '核对配对码')
  assert.equal(
    await mobile.locator('h3 b').innerText(),
    await desktop.locator('h3 b').innerText(),
  )
  await desktop.getByRole('checkbox').check()
  await click(desktop, '确认配对')
  await see(mobile, '原会话 ·')
  const binding = (await read(d, 'desktop')).grant.id
  const paired = () => read(d, 'android', binding)
  assert.equal((await read(d)).available, false)
  await send(mobile, d + ' 手机合成消息')
  await see(mobile, '等待设备执行')
  await mobile.close()
  await see(desktop, d + ' 手机合成消息')
  await send(desktop, d + ' 原端返回')
  await see(desktop, '等待设备执行')
  await desktop.close()
  mobile = await open(d, true, controller)
  await see(mobile, d + ' 原端返回')
  assert.equal((await paired()).messages.length, 3)
  desktop = await open(d, false)
  await click(mobile, '请求保存摘要')
  await see(desktop, '等待手机审批')
  await shot(mobile, d + '-approval')
  await shot(desktop, d + '-desktop')
  await click(mobile, '拒绝')
  await see(desktop, '已拒绝')
  await click(mobile, '请求保存摘要')
  await click(mobile, '仅批准一次')
  await see(mobile, '合成记录 1 条')
  await see(desktop, '合成记录 1 条')
  await click(desktop, '模拟断电')
  await see(mobile, '设备离线')
  assert.ok(await button(mobile, '发送消息').isDisabled())
  await click(desktop, '模拟开机')
  await see(mobile, '设备在线')
  await pendingOutsideWindow(mobile, d)
  // Drop a request before admission. A lookup must fence it before another submission.
  const route = '**/api/android/' + d
  // A definite denial releases the input. A timeout must retain the identifier.
  await mobile.route(
    route,
    (r) =>
      r.fulfill({
        status: 403,
        json: { error: '合成拒绝' },
      }),
    { times: 1 },
  )
  await send(mobile, '明确拒绝')
  await see(mobile, '合成拒绝')
  assert.equal(await button(mobile, '查询回执').count(), 0)
  await mobile.route(
    route,
    (r) =>
      r.fulfill({
        status: 408,
        json: { error: '合成超时' },
      }),
    { times: 1 },
  )
  await send(mobile, '响应超时')
  await click(mobile, '查询回执')
  await see(mobile, '原请求未受理')
  await mobile.route(route, (r) => r.abort('failed'), { times: 1 })
  await send(mobile, '未送达')
  await click(mobile, '查询回执')
  await see(mobile, '原请求未受理')
  // Drop the HTTP response only. Resolve via the original operation without replay.
  await mobile.route(
    route,
    async (r) => {
      const answer = await r.fetch()
      assert.ok(answer.ok())
      await r.abort('failed')
    },
    { times: 1 },
  )
  await send(mobile, '已送达但丢失响应')
  await see(desktop, '已送达但丢失响应')
  const writable = await paired()
  assert.equal(writable.messages.length, 4)
  await click(desktop, '降为只读')
  await see(mobile, '仅可读取')
  // Recheck after pageshow with the same pairing but an older, writable snapshot.
  const oldWritable = mobile.waitForResponse(
    (r) => r.headers()['x-p3-writable'] === 'true',
  )
  await mobile.route(
    '**/api/android/' + d + '?*',
    (r) => r.fulfill({ json: writable, headers: { 'x-p3-writable': 'true' } }),
    { times: 1 },
  )
  await mobile.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  await oldWritable
  await mobile.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  assert.equal(await button(mobile, '发送消息').count(), 0)
  await see(mobile, '仅可读取')
  await click(mobile, '交接预览')
  await click(mobile, '确认创建副本')
  await see(mobile, '交接副本 ·')
  await shot(mobile, d + '-readonly')
  const state = await paired()
  assert.equal(state.thread, native)
  assert.equal(state.messages.length, 4)
  assert.equal(state.copies[0].source, native)
  assert.notEqual(state.copies[0].id, native)
  assert.equal(state.notes, 1)
  assert.equal(state.saved[0].reply, state.messages[0].reply)
  assert.ok(state.ack > 0 && state.ack <= state.seq)
  await click(desktop, '解除配对')
  await click(desktop, '确认解除')
  await see(mobile, '发起配对')
  assert.equal(await mobile.locator('article').count(), 0)
  assert.equal((await read(d)).thread, undefined)
  // Reinject a real but now obsolete pre-revocation snapshot.
  const oldPage = mobile.waitForResponse(
    (r) => r.headers()['x-p3-old'] === 'true',
  )
  await mobile.route(
    '**/api/android/' + d + '?*',
    (r) => r.fulfill({ json: state, headers: { 'x-p3-old': 'true' } }),
    { times: 1 },
  )
  await oldPage
  await mobile.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  assert.equal(await mobile.locator('article').count(), 0)
  assert.ok(await button(mobile, '发起配对').isVisible())
  const other = await open(d, true)
  await click(other, '发起配对')
  await see(desktop, '核对配对码')
  await click(desktop, '仅允许读取')
  await see(other, '仅可读取')
  assert.equal(await other.locator('.copy').count(), 0)
  assert.equal((await paired()).available, false)
  for (const event of ['pageshow', 'visibilitychange']) {
    const poll = mobile.waitForResponse((r) =>
      r.url().includes('/api/android/' + d + '?'),
    )
    await mobile.evaluate(
      (name) =>
        (name === 'pageshow' ? window : document).dispatchEvent(
          new Event(name),
        ),
      event,
    )
    const denied = await (await poll).json()
    assert.equal(denied.grant, null)
    assert.equal(denied.messages, undefined)
    await see(mobile, '发起配对')
    assert.equal(await mobile.locator('article').count(), 0)
  }
  await click(desktop, '解除配对')
  await click(desktop, '确认解除')
  await see(other, '发起配对')
  await other.close()
  await desktop.close()
  await mobile.close()
  return {
    device: d,
    thread: native,
    messages: state.messages.length,
    notes: state.notes,
    copy: state.copies[0].id,
    lastSeq: state.seq,
    lastSeen: state.seen,
    ack: state.ack,
    revoked: true,
    staleRejected: true,
    rePairIsolated: true,
    pageShowReadOnly: true,
    deniedAndTimeoutSeparated: true,
    recoveredOutsideWindow: true,
  }
}

try {
  await start()
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  const records = []
  for (const d of ['mac', 'win']) records.push(await exercise(d))
  await stop()
  await start()
  for (const r of records) {
    const view = await read(r.device, 'desktop')
    assert.equal(view.thread, r.thread)
    assert.equal(view.grant, null)
    assert.equal(view.messages.length, r.messages)
    assert.equal(view.notes, 1)
    assert.equal(view.copies[0].id, r.copy)
  }
  assert.notEqual(records[0].thread, records[1].thread)
  await stop()
  await manualRecovery()
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        scope: 'loopback profiles, synthetic workers',
        desktopAudit: 'wait, confirm absent, new operation once',
        records,
      },
      null,
      2,
    ),
  )
} finally {
  await browser?.close()
  await stop()
  rmSync(directory, { recursive: true, force: true })
}
