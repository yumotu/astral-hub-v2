// S08, S09 and S15. Run against a throwaway owner database. Only page requests to this host are allowed.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  statSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 't08-files-'))
const dir = join(temp, 'db')

const button = (page, name) => page.getByRole('button', { name, exact: true })
const click = (page, name) => button(page, name).click()
const see = (p, text) =>
  p.getByText(text).filter({ visible: true }).first().waitFor()
const capture = async (p, name) => {
  assert.ok(
    await p.evaluate(() =>
      [
        document.documentElement,
        ...document.querySelectorAll(
          '.file-frame,.file-diff,.file-panel,.file-main,.worktabs,.file-editor,.file-grid',
        ),
      ].every((el) => el.scrollWidth <= el.clientWidth + 1),
    ),
    name + ' overflow',
  )
  if (process.env.ASTRAL_SHOTS)
    await p.screenshot({
      path: join(process.env.ASTRAL_SHOTS, name + '.png'),
      animations: 'disabled',
    })
}
let browser, service, url
async function start(port = 0) {
  service = spawn(
    'python3',
    [
      '-m',
      'astral.local_ui',
      '--data-dir',
      dir,
      '--port',
      String(port),
      '--file-lab',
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
const state = async () => (await fetch(url + 'api/state')).json()
const errors = [],
  external = [],
  calls = []
const list = (p) => p.evaluate(() => window.astralAgent.list())
const invoke = (p, request) =>
  p.evaluate((req) => window.astralAgent.invoke(req), request)
const enable = async (p) => {
  await click(p, '页面 Agent')
  await click(p, '仅授权当前窗口')
  await click(p, '返回页面')
}
const action = async (p, label, value, allow = true) => {
  const available = await list(p)
  const t = available.find(
    (item) =>
      item.name === label || (label instanceof RegExp && label.test(item.name)),
  )
  assert.ok(
    t,
    'missing ' + label + ' in ' + available.map((t) => t.name).join('|'),
  )
  const req = { op: crypto.randomUUID(), target: t.target, value }
  const result = invoke(p, req)
  await see(p, '允许本次 Agent 操作？')
  assert.ok(!(await list(p)).some((t) => t.name === '允许本次操作'))
  await click(p, allow ? '允许本次操作' : '拒绝操作')
  assert.equal((await result).status, allow ? 'dispatched' : 'cancelled')
  if (allow) calls.push(t.action)
  assert.equal((await invoke(p, req)).status, 'duplicate')
}
try {
  await start()
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  const ctx = await browser.newContext({
    hasTouch: true,
    serviceWorkers: 'block',
  })
  ctx.setDefaultTimeout(7000)
  ctx.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)))
  await ctx.route('**/*', (r) => {
    if (!r.request().url().startsWith(url)) {
      external.push(r.request().url())
      return r.abort()
    }
    return r.continue()
  })
  const page = async (mobile, hash) => {
    const p = await ctx.newPage()
    await p.setViewportSize(
      mobile ? { width: 390, height: 844 } : { width: 1360, height: 860 },
    )
    await p.goto(
      url + '?layout=office&view=' + (mobile ? 'mobile' : 'desktop') + hash,
    )
    await see(p, '已连接')
    return p
  }
  const initial = await state()
  const rootDir = join(dir, 'files-' + initial.chat)
  const mac = join(rootDir, 'mac_notes', '访谈纪要.md')
  const win = join(rootDir, 'windows_notes', '访谈纪要.md')
  const note = join(rootDir, 'mac_review', '提纲.md')
  const read = (file) => readFileSync(file, 'utf-8')
  const identity = (file) => statSync(file).ino
  const before = read(mac),
    windows = read(win)
  const after =
    before.replace('桌面复核成果', '桌面复核差异并批准一次') +
    '- 手机回查回执\n'
  const api = async (space = 'mac_notes') =>
    (await fetch(url + 'api/files/' + initial.chat + '/' + space)).json()
  const post = (cmd) =>
    fetch(url + 'api/action', {
      method: 'POST',
      headers: {
        Origin: new URL(url).origin,
        'X-Astral-Chat': initial.chat,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
    })
  const record = (p, idx = 0) => p.locator('.file-history button').nth(idx)
  const pick = async (p, name = '访谈纪要.md') =>
    p
      .locator('.file-catalog section')
      .first()
      .getByRole('button', { name: new RegExp(name) })
      .click()
  const space = (p, v) => p.getByLabel('文件工作区').selectOption(v)
  const phase = (p, v) =>
    p.locator('.file-review [data-phase="' + v + '"]').waitFor()
  const reset = async (p, content) => {
    await pick(p)
    await click(p, '编辑文件')
    await p.getByLabel('文件内容').fill(content)
    await click(p, '预览差异')
    await phase(p, 'pending')
  }
  const d = await page(false, '#projects')
  const m = await page(true, '#files')
  await click(d, '阅读研究')
  await button(d, '查看文件').first().click()
  await pick(d)
  await pick(m)
  await see(d, '桌面复核成果')
  await capture(d, 'files-desktop')
  await enable(d)
  await action(d, '编辑文件')
  await see(d, '尚无差异')
  assert.ok(await button(d, '预览差异').isDisabled())
  await action(d, '文件内容', after)
  await action(d, '预览差异')
  await phase(d, 'pending')
  await capture(d, 'diff-desktop')
  assert.equal(await d.locator('[data-line="+"]').count(), 2)
  assert.equal(await d.locator('[data-line="-"]').count(), 1)
  assert.equal(read(mac), before)
  assert.ok(!(await list(d)).some((t) => t.name === '批准一次'))
  const req = (await api()).requests[0]
  const apply = {
    op: crypto.randomUUID(),
    action: 'file_apply',
    request: req.id,
    proof: req.proof,
    space: 'mac_notes',
  }
  assert.equal((await post(apply)).status, 409)
  assert.equal((await post({ ...apply, action: 'service_start' })).status, 400)
  assert.equal(
    (await post({ ...apply, action: 'file_approve', space: 'windows_notes' }))
      .status,
    403,
  )
  await record(m).click()
  await phase(m, 'pending')
  await capture(m, 'approve-phone')
  await click(m, '批准一次')
  await phase(m, 'approved')
  await phase(d, 'approved')
  assert.ok(!(await list(d)).some((t) => t.name === '确认执行'))
  assert.equal(read(mac), before)
  const captured = []
  await d.route(
    '**/api/action',
    async (r) => {
      captured.push(r.request().postDataJSON())
      const response = await r.fetch()
      assert.equal(response.status(), 200)
      await r.abort('failed')
    },
    { times: 1 },
  )
  await click(d, '确认执行')
  await phase(d, 'done')
  await phase(m, 'done')
  await see(d, '写入 1 次')
  assert.equal(captured.length, 1)
  assert.equal(read(mac), after)
  const inode = identity(mac)
  await capture(m, 'receipt-phone')
  assert.equal((await post(captured[0])).status, 200)
  assert.equal((await post(apply)).status, 409)
  assert.equal(identity(mac), inode)
  assert.equal(read(win), windows)
  console.log('cross-device approval, dropped reply and replay passed')
  const port = Number(new URL(url).port)
  await stop()
  await see(d, '未连接')
  await d.locator('.file-review').waitFor({ state: 'hidden' })
  await start(port)
  await see(d, '已连接')
  await phase(d, 'done')
  assert.equal((await api()).requests[0].id, req.id)
  assert.equal(identity(mac), inode)
  await click(m, '预览恢复')
  await phase(m, 'pending')
  await see(m, '恢复来源')
  assert.equal(read(mac), after)
  await click(m, '拒绝修改')
  await phase(m, 'rejected')
  await see(m, '写入 0 次')
  assert.equal(read(mac), after)
  console.log('restart and separate restore approval passed')
  await reset(d, '在桌面提交的旧版本')
  await click(d, '批准一次')
  await phase(d, 'approved')
  const old = (await api()).requests[0]
  await reset(m, '来自手机的新版本')
  await click(m, '批准一次')
  await click(m, '确认执行')
  await phase(m, 'done')
  await phase(d, 'conflict')
  await capture(d, 'conflict-desktop')
  assert.equal(
    (await post({ ...apply, request: old.id, proof: old.proof })).status,
    409,
  )
  assert.equal(read(mac), '来自手机的新版本')
  await reset(m, '撤权后不得执行')
  await click(m, '批准一次')
  await phase(m, 'approved')
  const revoked = (await api()).requests[0]
  await click(d, '撤销访问')
  await click(d, '确认撤销访问')
  for (const p of [m, d]) {
    await see(p, '当前工作区未授权')
    assert.ok(
      !(await p.locator('body').innerText()).includes('来自手机的新版本'),
    )
  }
  assert.deepEqual((await api()).requests, [])
  assert.deepEqual(await list(d), [])
  assert.equal(
    (await post({ ...apply, request: revoked.id, proof: revoked.proof }))
      .status,
    403,
  )
  await click(d, '重新授权')
  await click(d, '确认恢复读取')
  await see(m, '已撤销')
  assert.equal(
    (await post({ ...apply, request: revoked.id, proof: revoked.proof }))
      .status,
    409,
  )
  assert.equal(read(mac), '来自手机的新版本')
  console.log('concurrent edits and permission changes passed')
  await space(m, 'windows_notes')
  await pick(m)
  await see(m, '设备记录 · Windows')
  assert.equal(read(win), windows)
  await space(m, 'mac_review')
  await see(m, '这里还没有文件')
  await m.setViewportSize({ width: 320, height: 740 })
  await capture(m, 'empty-narrow')
  await click(m, '新建文件')
  const name = m.getByLabel('文件名')
  await name.fill('../文件.txt')
  assert.ok(await button(m, '预览差异').isDisabled())
  await name.fill('提纲.md')
  await m.getByLabel('文件内容').fill('合成提纲')
  await click(m, '预览差异')
  await phase(m, 'pending')
  await see(m, '无末尾换行')
  await capture(m, 'diff-narrow')
  await click(m, '批准一次')
  await click(m, '撤销审批')
  await phase(m, 'cancelled')
  assert.equal(existsSync(note), false)
  await click(m, '新建文件')
  await name.fill('提纲.md')
  await m.getByLabel('文件内容').fill('待复核\n')
  await click(m, '预览差异')
  await click(m, '批准一次')
  await click(m, '确认执行')
  await phase(m, 'done')
  assert.equal(read(note), '待复核\n')
  await click(m, '返回文件')
  await click(m, '移除文件')
  await click(m, '预览差异')
  await click(m, '批准一次')
  await click(m, '确认执行')
  await phase(m, 'done')
  assert.equal(existsSync(note), false)
  await click(m, '预览恢复')
  await phase(m, 'pending')
  assert.equal(existsSync(note), false)
  await click(m, '批准一次')
  await click(m, '确认执行')
  await phase(m, 'done')
  assert.equal(read(note), '待复核\n')
  const notes = (await api()).requests,
    review = (await api('mac_review')).requests
  assert.equal(notes.find((r) => r.id === old.id).state, 'conflict')
  assert.equal((await state()).fileSpaces[0].active, 0)
  assert.equal(notes.filter((r) => r.writes === 1).length, 2)
  assert.equal(review.filter((r) => r.writes === 1).length, 3)
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      browser: browser.version(),
      viewports: ['1360x860', '390x844', '320x740'],
      agentActions: calls,
      firstReview: {
        added: 2,
        removed: 1,
        unapproved: 409,
        wrongDevice: 403,
        unsupportedService: 400,
        actualWrites: notes.find((r) => r.id === req.id).writes,
        replyLost: true,
        duplicateSameReceipt: true,
        unchangedAfterReplayAndRestart: true,
      },
      conflictingWrite: 409,
      revoked: 403,
      oldGrantAfterRestore: 409,
      otherDeviceUnchanged: read(win) === windows,
      macNotes: notes.map((r) => [r.mode, r.state, r.writes]),
      emptyWorkspace: review.map((r) => [r.mode, r.state, r.writes]),
      externalRequests: external.length,
      pageErrors: errors.length,
    }),
  )
} finally {
  await browser?.close()
  await stop()
  rmSync(temp, { recursive: true, force: true })
}
