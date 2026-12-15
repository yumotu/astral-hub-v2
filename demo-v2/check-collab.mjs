// S07, S10, S11, S13 and S21. Run against a throwaway owner database. Only page requests to this host are allowed.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 't07-six-'))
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
          '.members,.board,.task-switcher,.collab-view,.agent-dialog[open],.trace,.office-sheet[open],.worktabs',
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
const popup = async (p, locator) => {
  const [newPage] = await Promise.all([
    p.waitForEvent('popup'),
    locator.click(),
  ])
  await newPage.waitForLoadState('domcontentloaded')
  return newPage
}
const summary = (p) => p.locator('.members summary').click()
try {
  execFileSync('python3', ['-m', 'tools.seed_collab', '--data-dir', dir], {
    cwd: root,
  })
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
  const [a, b, c] = initial.tasks
  const d = await page(false, '#tasks'),
    m = await page(true, '#tasks')
  const select = async (p, key) => {
    await p
      .locator('.local-row')
      .filter({ hasText: key.task_id.slice(0, 6) })
      .click()
    await see(p.locator('article'), '任务 ' + key.task_id)
  }
  const focused = (p, key) => see(p.locator('article'), '任务 ' + key.task_id)
  await focused(d, c)
  await see(d, '此执行器不提供原生会话')
  await select(d, b)
  await select(d, a)
  await select(m, a)
  await select(m, b)
  await click(m, '切换任务 ' + a.task_id.slice(0, 6))
  await click(m, '切换任务 ' + b.task_id.slice(0, 6))
  await d.reload()
  await m.reload()
  await focused(d, a)
  await focused(m, b)
  await capture(m, 'mobile-tabs')
  const w = await popup(d, button(d, '独立窗口打开'))
  await focused(w, a)
  await select(w, c)
  await focused(d, a)
  await w.close()
  await d.reload()
  await focused(d, a)
  const restored = await popup(d, button(d, '恢复上次窗口'))
  await focused(restored, c)
  await restored.close()
  console.log('layout passed')
  const origin = await popup(d, d.getByRole('link', { name: '回查原生会话' }))
  await see(origin, a.run_id)
  await see(origin, '汇总阅读场景')
  await capture(origin, 'original')
  await click(m, '预览交接副本')
  await click(m, '确认创建副本')
  const copy = await popup(m, m.getByRole('link', { name: '打开交接副本' }))
  const copied = (await state()).collaboration.links[b.task_id].copy
  assert.notEqual(copied, b.run_id)
  await see(copy, copied)
  await see(copy, '非原生续接')
  assert.ok(
    !(await copy.locator('body').innerText()).includes('梳理工作台操作记录'),
  )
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
  assert.equal(
    (
      await post({
        action: 'route_scene',
        op: 'offline',
        scene: 'offline',
        revision: 0,
      })
    ).status,
    200,
  )
  await see(origin, '原端或该版本已不可用')
  await see(copy, '原端不可用，仅展示获准摘要')
  await see(copy, b.artifact.body)
  assert.equal(
    (
      await post({
        action: 'route_scene',
        op: 'online',
        scene: 'normal',
        revision: 1,
      })
    ).status,
    200,
  )
  await origin.reload()
  await see(origin, a.run_id)
  await origin.getByRole('link', { name: '返回对应任务' }).click()
  await focused(origin, a)
  await origin.close()
  await copy.close()
  console.log('lookup passed')
  await click(d, '预览分享')
  await click(d, '确认分享')
  const single = await popup(
    d,
    d.getByRole('link', { name: '打开 B 的分享页' }),
  )
  await see(single, a.artifact.body)
  await click(d, '项目与对话')
  await summary(d)
  await d.getByLabel('成员权限').selectOption('comment')
  await click(d, '预览邀请 · 2 份')
  await capture(d, 'desktop-invite')
  await click(d, '确认邀请合成 B')
  const guest = await popup(d, d.getByRole('link', { name: '打开 B 的协作页' }))
  await guest.setViewportSize({ width: 390, height: 844 })
  const grant = (await state()).collaboration.members[0]
  const guestUrl = guest.url()
  const apiGuest = () => fetch(url + 'api/member/' + grant.id)
  assert.equal((await apiGuest().then((r) => r.json())).items.length, 0)
  assert.equal(
    (await post({ action: 'member_accept', op: 'invalid', invite: grant.id }))
      .status,
    403,
  )
  await click(guest, '接受邀请')
  await see(guest, '2 份可见成果')
  await guest.getByLabel('搜索已授权成果').fill('不存在')
  await see(guest, '没有匹配的可见成果')
  await guest.getByLabel('搜索已授权成果').fill(a.artifact.title)
  await enable(guest)
  assert.ok(
    !(await guest.evaluate(() => window.astralAgent.read())).includes(
      '汇总阅读场景',
    ),
  )
  await action(guest, '讨论内容', '请核对摘要')
  await action(guest, '发布讨论')
  await see(d, '请核对摘要')
  await d.getByLabel('讨论内容').fill('已核对')
  await click(d, '发布讨论')
  await see(guest, '已核对')
  await capture(guest, 'mobile-guest')
  const guestBody = await apiGuest().then((r) => r.text())
  for (const s of [
    'sources',
    'device',
    'preference',
    a.task_id,
    a.run_id,
    c.task_id,
  ])
    assert.ok(!guestBody.includes(s))
  let release
  const pause = new Promise((resolve) => (release = resolve))
  let captured
  const got = new Promise((resolve) => (captured = resolve))
  await guest.route(
    '**/api/member/*',
    async (r) => {
      const response = await r.fetch()
      captured()
      await pause
      await r.fulfill({ response }).catch(() => {})
    },
    { times: 1 },
  )
  await got
  await click(d, '撤销邀请或权限')
  await click(d, '确认撤销成员')
  await see(guest, '权限已撤销')
  release()
  assert.equal((await apiGuest()).status, 403)
  await guest.waitForTimeout(200)
  assert.ok(
    !(await guest.locator('body').innerText()).includes(a.artifact.body),
  )
  assert.equal(await guest.evaluate(() => !!window.astralAgent), false)
  await guest.goto(guestUrl)
  await see(guest, '权限已撤销')
  await single.reload()
  await see(single, a.artifact.body)
  await guest.close()
  await single.close()
  console.log('members passed')
  assert.deepEqual(await list(d), [])
  assert.equal(
    (await invoke(d, { target: 'none', op: 'none' })).status,
    'denied',
  )
  await enable(d)
  await click(d, '页面 Agent')
  await click(d, '模拟 Agent 提议')
  await see(d, '允许本次 Agent 操作？')
  await click(d, '拒绝操作')
  await see(d, '已取消')
  await click(d, '返回页面')
  await action(d, '分屏浏览', undefined, false)
  await action(d, '分屏浏览')
  await see(d, '收起分屏')
  const stale = (await list(d)).find((t) => t.name === '收起分屏')
  await action(d, '概览')
  assert.equal(
    (await invoke(d, { target: stale.target, op: 'stale' })).status,
    'stale',
  )
  const order = (p) =>
    p
      .locator('[data-tile]')
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.tile))
  const original = await order(d)
  await action(d, '编辑布局')
  await action(d, '下移收件箱')
  await action(d, '保存布局')
  await button(d, '编辑布局').waitFor()
  await d.reload()
  await button(d, '编辑布局').waitFor()
  await enable(d)
  assert.deepEqual(await order(d), [
    original[1],
    original[0],
    ...original.slice(2),
  ])
  await action(d, /阅读访谈的三个发现/)
  assert.ok(!(await list(d)).some((t) => t.name === '工作台'))
  await click(d, '页面 Agent')
  await d.getByLabel('试用动作').selectOption({ label: '邮件详情 / 回复草稿' })
  await d.getByLabel('拟写入内容').fill('仅在本机保存')
  await capture(d, 'agent-tools')
  await click(d, '返回页面')
  await action(d, '回复草稿', '仅在本机保存')
  await action(d, '保存草稿')
  await see(d, '回复草稿已保存')
  await action(d, '关闭详情')
  await action(d, '个人助手')
  await action(d, 'PA 消息', '来自本机 Agent 的合成消息')
  await action(d, '发送')
  await see(d, '来自本机 Agent 的合成消息')
  await action(d, '专家')
  await see(d, '资料研究员')
  await action(d, '添加偏好')
  await action(d, '允许读取', 'true')
  assert.ok(await d.getByRole('checkbox', { name: '允许读取' }).isChecked())
  const old = (await list(d)).find((t) => t.name === '偏好内容')
  await d.evaluate(() => window.astralAgent.revoke())
  await enable(d)
  assert.equal(
    (await invoke(d, { op: 'expired', target: old.target, value: '旧授权' }))
      .status,
    'stale',
  )
  await d.evaluate(() => window.astralAgent.revoke())
  assert.deepEqual(await list(d), [])
  await click(m, '概览')
  await enable(m)
  await action(m, '新增')
  await action(m, '事项名称', '双端核验')
  const iso = new Date((initial.now + 28800) * 1000).toISOString().slice(0, 10)
  await action(m, '开始时间', iso + 'T19:00')
  await action(m, '时长', '30')
  await action(m, '预览冲突')
  await see(m, '未发现冲突')
  await action(m, '确认新增')
  await see(m, '双端核验')
  await capture(m, 'mobile-office')
  await m.reload()
  await see(m, '双端核验')
  assert.deepEqual(await list(m), [])
  const final = await state()
  assert.equal(
    final.messages.filter((t) => t.text === '来自本机 Agent 的合成消息').length,
    1,
  )
  assert.deepEqual(
    final.tasks.map((t) => t.calls),
    [1, 1, 1],
  )
  assert.equal(final.collaboration.members.length, 0)
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      browser: browser.version(),
      viewports: ['1360x860', '390x844'],
      granted: grant.total,
      afterRevoke: 403,
      independentShare: true,
      originalCalls: final.tasks.map((t) => t.calls),
      agentActions: calls,
      agentCases: [
        'no-grant',
        'cancelled',
        'duplicate',
        'stale',
        'grant-renewal',
        'modal-scope',
        'project-comment',
        'split',
        'move-tile',
        'mail-draft',
        'PA-message',
        'expert-checkbox',
        'calendar-create',
      ],
      restored: ['desktop-task', 'mobile-task', 'window-active-tab'],
      lateGuestResponseHidden: true,
      externalRequests: external.length,
      pageErrors: errors.length,
    }),
  )
} finally {
  await browser?.close()
  await stop()
  rmSync(temp, { recursive: true, force: true })
}
