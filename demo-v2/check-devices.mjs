import { chromium } from 'playwright-core'
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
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
async function open(device, phone) {
  const page = await browser.newPage({
    viewport: phone
      ? { width: 390, height: 844 }
      : { width: 1360, height: 860 },
    isMobile: phone,
    hasTouch: phone,
  })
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
const read = async (d, role = 'android') => {
  const res = await fetch(url + 'api/' + role + '/' + d)
  assert.ok(res.ok)
  return res.json()
}
async function send(page, t) {
  await page.getByLabel('续写消息').fill(t)
  await click(page, '发送消息')
}
async function exercise(d) {
  let mobile = await open(d, true)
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
  await send(mobile, d + ' 手机合成消息')
  await see(mobile, '等待设备执行')
  await mobile.close()
  await see(desktop, d + ' 手机合成消息')
  await send(desktop, d + ' 原端返回')
  await see(desktop, '等待设备执行')
  await desktop.close()
  mobile = await open(d, true)
  await see(mobile, d + ' 原端返回')
  assert.equal((await read(d)).messages.length, 3)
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
  // Drop a request before admission. A lookup must fence it before another submission.
  const route = '**/api/android/' + d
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
  assert.equal((await read(d)).messages.length, 4)
  await click(desktop, '降为只读')
  await see(mobile, '仅可读取')
  await click(mobile, '交接预览')
  await click(mobile, '确认创建副本')
  await see(mobile, '交接副本 ·')
  await shot(mobile, d + '-readonly')
  const state = await read(d)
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
  }
  assert.notEqual(records[0].thread, records[1].thread)
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        scope: 'loopback profiles, synthetic workers',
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
