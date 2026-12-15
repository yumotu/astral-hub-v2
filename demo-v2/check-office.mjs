// S19/S20. Run against a throwaway owner database. Only page requests to this host are allowed.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 't07-office-'))
const pkg = (version) => join(root, 'fixtures', 'apps', version + '-v1.json')
const button = (page, name) => page.getByRole('button', { name, exact: true })
const click = (page, name) => button(page, name).click()
const see = (p, text) =>
  p.getByText(text).filter({ visible: true }).first().waitFor()
const tile = (page, name) =>
  page
    .locator('section[data-tile]')
    .and(page.getByRole('region', { name, exact: true }))
const order = (p) =>
  p
    .locator('[data-tile]')
    .evaluateAll((nodes) => nodes.map((n) => n.dataset.tile))
const capture = async (p, name) => {
  assert.ok(
    await p.evaluate(() =>
      [
        document.documentElement,
        ...document.querySelectorAll(
          '.app-library,.app-pick,.app-card,.app-entry,.app-manage,.tile-head,.tile-grid,.app-projection,.tile-canvas,.office-content,.office-sheet,.office-line',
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
    ['-m', 'astral.local_ui', '--data-dir', dir, '--port', String(port)],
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
const catalog = async () => (await state()).tileCatalog
const errors = [],
  external = []
const content = async (app) => {
  const all = Object.values((await catalog()).modules)
  return all.find((t) => t.extension?.app === app)?.extension.office
}
const events = async () =>
  (await content('calendar')).books.find((b) => b.id === 'work').items
const mail = async () => (await content('mail')).items
const sent = []
const dialog = (p) => p.getByRole('dialog')
const close = (p) => click(dialog(p), '关闭详情')
const inbox = (p) => tile(p, '收件箱')
const unread = (p) => tile(p, '未读摘要')
const today = (p) => tile(p, '今日安排')
const later = (p) => tile(p, '近期事项')
const subject = '阅读访谈的三个发现',
  draft = '周五确认提纲，先保留在草稿中。'
try {
  await start()
  const { chat, now } = await state()
  const iso = new Date((now + 28800) * 1000).toISOString().slice(0, 10)
  const post = async (cmd) =>
    fetch(url + 'api/action', {
      method: 'POST',
      headers: {
        Origin: new URL(url).origin,
        'X-Astral-Chat': chat,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
    })
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  const ctx = await browser.newContext({
    hasTouch: true,
    timezoneId: 'America/Los_Angeles',
    serviceWorkers: 'block',
  })
  let lastEvent
  await ctx.route('**/*', async (r) => {
    const req = r.request()
    if (!req.url().startsWith(url)) {
      external.push(req.url())
      return r.abort()
    }
    if (req.method() === 'POST') {
      const cmd = req.postDataJSON()
      sent.push(cmd.action)
      if (cmd.action === 'app_event_save') lastEvent = cmd
    }
    return r.continue()
  })
  async function view(mode, width, height) {
    const p = await ctx.newPage()
    p.setDefaultTimeout(6200)
    p.on('pageerror', (e) => errors.push(e.message))
    await p.setViewportSize({ width, height })
    await p.goto(url + '?view=' + mode + '#work')
    await button(p, '编辑布局').waitFor()
    return p
  }
  const d = await view('desktop', 1360, 860)
  const m = await view('mobile', 390, 844)
  const defaultOrder = await order(d)
  async function install(p, app) {
    await click(p, '添加模块')
    const chooser = p.waitForEvent('filechooser')
    await click(p, '从本地安装')
    await (await chooser).setFiles(pkg(app))
    await click(p, '确认安装')
    await see(p, '安装完成')
    await click(p, '取消')
    assert.deepEqual(
      (await catalog()).apps.find((a) => a.id === app).grants,
      [],
    )
  }
  async function admin(p, name, commands) {
    await click(p, '添加模块')
    const toggle = button(p, '管理' + name)
    await toggle.waitFor()
    if ((await toggle.getAttribute('aria-expanded')) !== 'true')
      await toggle.click()
    for (const action of commands) {
      await click(p, action)
      await click(p, '确认' + action)
      await p
        .locator('.app-library [role=status]')
        .filter({ hasText: /已授权|已撤销|已停用|已启用/ })
        .waitFor()
    }
    await click(p, '取消')
  }
  const grantMail = ['授权邮箱读取', '授权已读标记', '授权回复草稿']
  await install(d, 'mail')
  assert.equal((await catalog()).apps.length, 1)
  assert.equal(await content('mail'), null)
  await install(m, 'calendar')
  assert.equal(await content('calendar'), null)
  for (const p of [d, m]) {
    for (const name of ['收件箱', '未读摘要', '今日安排', '近期事项']) {
      await click(p, '添加模块')
      await p
        .getByLabel('添加位置')
        .selectOption(String((await order(p)).length - defaultOrder.length))
      await click(p, '添加' + name)
    }
    await click(p, '保存布局')
    await see(inbox(p), '未授权')
    await see(today(p), '未授权')
    assert.equal((await order(p)).length, 8)
  }
  await admin(d, '邮件管理', grantMail)
  await admin(m, '日程管理', [
    '授权工作日历读取',
    '授权工作日历编辑',
    '授权个人日历读取',
  ])
  for (const p of [d, m]) {
    await see(inbox(p), '收件箱为空')
    await see(unread(p), '收件箱为空')
    await see(today(p), '日历为空')
  }
  await capture(d, 'empty')
  await click(inbox(m), '模拟来信')
  for (const p of [d, m]) {
    await see(inbox(p), subject)
    await see(unread(p), subject)
    assert.equal(await unread(p).locator('.mail-number b').innerText(), '1')
  }
  await unread(m).getByText(subject).click()
  await see(dialog(m), '访谈提纲')
  await click(dialog(m), '标为已读')
  await see(dialog(m), '已标为已读')
  await dialog(m).getByLabel('回复草稿').fill(draft)
  await click(dialog(m), '保存草稿')
  await see(dialog(m), '回复草稿已保存')
  await capture(m, 'draft')
  await close(m)
  await see(unread(d), '邮件已全部读完')
  await see(inbox(d), '草稿')
  await inbox(d).getByText(subject).click()
  assert.equal(await dialog(d).getByLabel('回复草稿').inputValue(), draft)
  const [saved] = await mail()
  assert.equal(saved.unread, false)
  assert.equal(saved.draft, draft)
  assert.equal(saved.version, 3)
  // Hold a pre-revocation snapshot until both views have received the revocation.
  let release, taken, delivered
  const held = new Promise((resolve) => {
    release = resolve
  })
  const captured = new Promise((resolve) => {
    taken = resolve
  })
  const returned = new Promise((resolve) => {
    delivered = resolve
  })
  await d.route(
    '**/api/state',
    async (route) => {
      const old = await route.fetch()
      assert.ok((await old.text()).includes('subject'))
      taken()
      await held
      await route.fulfill({ response: old })
      delivered()
    },
    { times: 1 },
  )
  await captured
  await admin(m, '邮件管理', ['撤销邮箱读取'])
  await see(inbox(d), '未授权')
  await dialog(d).waitFor({ state: 'detached' })
  release()
  await returned
  await d.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  for (const p of [m, d]) {
    await see(unread(p), '未授权')
    assert.equal(await p.locator('.mail-number').count(), 0)
    const text = await p.locator('body').textContent()
    for (const value of [subject, draft, saved.body])
      assert.ok(!text.includes(value))
  }
  assert.equal(await content('mail'), null)
  await admin(m, '邮件管理', grantMail)
  await see(inbox(d), subject)
  await today(m).getByLabel('选择日历').selectOption('personal')
  await see(today(m), '日历为空')
  assert.equal(await later(m).getByLabel('选择日历').inputValue(), 'personal')
  assert.equal(await button(today(m), '新增').count(), 0)
  await today(m).getByLabel('选择日历').selectOption('work')
  async function compose(p, title, time) {
    await click(today(p), '新增')
    await dialog(p).getByLabel('事项名称').fill(title)
    await dialog(p)
      .getByLabel('开始时间')
      .fill(iso + 'T' + time)
  }
  await compose(d, '资料组会', '10:00')
  await click(dialog(d), '预览冲突')
  assert.equal((await events()).length, 0)
  await click(dialog(d), '确认新增')
  await see(today(m), '资料组会')
  await compose(m, '访谈复盘', '10:15')
  await click(dialog(m), '预览冲突')
  await see(dialog(m), '时段冲突')
  assert.equal(await button(dialog(m), '确认新增').count(), 0)
  await capture(m, 'conflict')
  await click(dialog(m), '取消预览')
  await close(m)
  assert.equal((await events()).length, 1)
  await compose(m, '访谈复盘', '11:00')
  await dialog(m).getByLabel('时区').selectOption('0')
  assert.equal(
    await dialog(m).getByLabel('开始时间').inputValue(),
    iso + 'T03:00',
  )
  await click(dialog(m), '预览冲突')
  await click(dialog(m), '确认新增')
  await see(today(d), '访谈复盘')
  const original = lastEvent
  assert.equal(original.start, Date.parse(iso + 'T03:00Z') / 1000)
  const repeats = await Promise.all([post(original), post(original)])
  assert.deepEqual(
    repeats.map((r) => r.status),
    [200, 200],
  )
  assert.equal((await events()).length, 2)
  const before = (await events())[1]
  await today(m).getByText('访谈复盘').click()
  await dialog(m)
    .getByLabel('开始时间')
    .fill(iso + 'T11:30')
  const phonePreview = m.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.request().postDataJSON().action === 'app_event_preview',
  )
  await click(dialog(m), '预览冲突')
  await button(dialog(m), '确认改期').waitFor()
  const response = await phonePreview
  const oldRequest = response.request().postDataJSON()
  const { proof } = await response.json()
  assert.ok(proof)
  await today(d).getByText('访谈复盘').click()
  await dialog(d)
    .getByLabel('开始时间')
    .fill(iso + 'T13:00')
  await click(dialog(d), '预览冲突')
  await click(dialog(d), '确认改期')
  await see(dialog(m), '日程或授权已更新')
  assert.ok(await button(dialog(m), '确认改期').isDisabled())
  await close(m)
  const oldResult = await post({
    ...oldRequest,
    action: 'app_event_save',
    proof,
  })
  assert.equal(oldResult.status, 409)
  const finalEvents = await events()
  assert.equal(finalEvents.length, 2)
  assert.deepEqual(finalEvents[1], {
    ...before,
    start: before.start + 7200,
    version: 2,
  })
  await see(today(m), '13:00')
  await click(later(d), '全部')
  await see(later(d), '13:00')
  await capture(d, 'combined')
  await ctx.setOffline(true)
  await see(inbox(d), '等待连接后核对授权')
  await see(today(m), '等待连接后核对授权')
  await ctx.setOffline(false)
  await see(today(m), '访谈复盘')
  const port = new URL(url).port
  await stop()
  await start(port)
  for (const p of [d, m]) {
    await p.reload()
    await see(inbox(p), subject)
    await see(today(p), '访谈复盘')
  }
  assert.deepEqual(await events(), finalEvents)
  assert.deepEqual(await mail(), [saved])
  await inbox(m).getByText(subject).click()
  const unsaved = draft + '继续补充。'
  await dialog(m).getByLabel('回复草稿').fill(unsaved)
  await admin(d, '日程管理', ['停用'])
  await see(m.locator('.work-tile[data-tile$=":today"]'), '已停用')
  assert.equal(await dialog(m).getByLabel('回复草稿').inputValue(), unsaved)
  await close(m)
  await see(today(m), '已停用')
  assert.equal(await content('calendar'), null)
  await m.setViewportSize({ width: 320, height: 740 })
  await inbox(m).getByText(subject).click()
  assert.equal(await dialog(m).getByLabel('回复草稿').inputValue(), draft)
  await capture(m, 'narrow')
  await close(m)
  await see(tile(m, '任务与成果'), '暂无任务')
  assert.equal(await state().then((s) => s.tasks.length), 0)
  assert.equal(external.length, 0)
  assert.deepEqual(errors, [])
  assert.equal(sent.filter((a) => a === 'app_mail_send').length, 0)
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        views: ['1360x860', '390x844', '320x740'],
        packages: ['mail-v1', 'calendar-v1'],
        mail: {
          unread: [1, 0],
          savedVersion: saved.version,
          sendRequests: sent.filter((a) => a === 'app_mail_send').length,
          lateSnapshotHidden: true,
        },
        calendar: {
          conflictCancelled: true,
          previewZone: 'UTC+8',
          browserZone: 'America/Los_Angeles',
          replayResponses: repeats.map((r) => r.status),
          events: finalEvents.length,
          rescheduledVersion: finalEvents[1].version,
          staleStatus: oldResult.status,
        },
        offlineMasked: true,
        restart: true,
        calendarDisabledMailAvailable: true,
        unsavedDraftSurvivedCalendarStop: true,
        external: external.length,
        errors,
      },
      null,
      2,
    ),
  )
} finally {
  await browser?.close()
  await stop()
  rmSync(dir, { recursive: true, force: true })
}
