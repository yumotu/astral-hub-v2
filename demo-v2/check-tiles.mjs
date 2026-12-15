import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 't07-tiles-'))
const service = spawn(
  'python3',
  ['-m', 'astral.local_ui', '--port', '0', '--data-dir', dir],
  { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
)
let browser
const errors = []
const button = (p, name) => p.getByRole('button', { name, exact: true })
const click = (p, name) => button(p, name).click()
const see = (p, text) =>
  p
    .getByText(text, { exact: false })
    .filter({ visible: true })
    .first()
    .waitFor()
const select = (p, label, value) =>
  p.getByLabel(label, { exact: true }).selectOption(value)
const capture = async (p, name) => {
  const fits = await p.evaluate(
    () =>
      document.documentElement.scrollWidth <= innerWidth &&
      Array.from(
        document.querySelectorAll(
          '.scroll,.tile-grid,.tile-adjust,.tile-toolbar,.tile-head,.tile-library,.tile-body,.worktabs',
        ),
      ).every((el) => el.scrollWidth <= el.clientWidth + 1),
  )
  assert.ok(fits, name + ' overflow')
  if (process.env.ASTRAL_SHOTS)
    await p.screenshot({ path: join(process.env.ASTRAL_SHOTS, name + '.png') })
}
try {
  const [line] = await Promise.race([
    once(createInterface({ input: service.stdout }), 'line'),
    once(service, 'exit'),
  ])
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)[0]
  const state = async () => (await fetch(url + 'api/state')).json()
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  let external = 0
  // Use the same origin and storage for both view modes to catch layout collisions.
  const context = await browser.newContext({
    hasTouch: true,
    serviceWorkers: 'block',
  })
  let layoutPosts = 0
  await context.route('**/*', (r) => {
    if (!r.request().url().startsWith(url)) {
      external++
      return r.abort()
    }
    if (r.request().method() === 'POST') layoutPosts++
    return r.continue()
  })
  async function view(mode, width, height) {
    const page = await context.newPage()
    page.setDefaultTimeout(6500)
    page.on('pageerror', (e) => errors.push(e.message))
    await page.setViewportSize({ width, height })
    await page.goto(url + '?view=' + mode + '#work')
    await button(page, '编辑布局').waitFor()
    return page
  }
  const d = await view('desktop', 1360, 860)
  const m = await view('mobile', 390, 844)
  const order = (p) =>
    p
      .locator('[data-tile]')
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.tile))
  const tile = (p, id) => p.locator('[data-tile="' + id + '"]')
  const defaults = ['tasks', 'approvals', 'projects', 'usage']
  const save = async (p) => {
    await click(p, '保存布局')
    await button(p, '编辑布局').waitFor()
  }
  const reload = async (p) => {
    await p.reload()
    await button(p, '编辑布局').waitFor()
  }
  for (const p of [m, d]) {
    assert.deepEqual(await order(p), defaults)
    await see(tile(p, 'tasks'), '暂无任务')
    await see(tile(p, 'approvals'), '暂无待审批事项')
    await see(tile(p, 'usage'), '暂无已知用量分布')
    const tabRows = await p
      .locator('.worktabs button')
      .evaluateAll((els) => new Set(els.map((el) => el.offsetTop)).size)
    assert.equal(tabRows, 1)
  }
  const { chat } = await state()
  const key = 'workbench.tiles.' + chat + '.desktop'
  const post = async (cmd) => {
    const res = await fetch(url + 'api/action', {
      method: 'POST',
      headers: {
        Origin: new URL(url).origin,
        'Content-Type': 'application/json',
        'X-Astral-Chat': chat,
      },
      body: JSON.stringify(cmd),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  for (const [i, project, text, fields] of [
    [
      1,
      'p2',
      '梳理通勤与晚间阅读习惯',
      { provider: 'Owned', reach: 'extended' },
    ],
    [2, 'p1', '对照手机访谈与桌面观察', {}],
    [3, 'p1', '保存交互研究摘要', { mode: 'approval' }],
  ])
    await post({
      op: 'seed' + i,
      action: 'delegate',
      text,
      project,
      mode: 'read',
      expert: 'e1',
      revision: 0,
      ...fields,
    })
  await see(tile(d, 'approvals'), '核对授权')
  await see(tile(m, 'approvals'), '核对授权')
  const before = await state()
  const pending = before.tasks[2]
  assert.equal(pending.state, 'waiting')
  assert.deepEqual(
    before.tasks.map((t) => t.calls),
    [1, 1, 1],
  )
  await capture(d, 'desktop')
  await capture(m, 'phone')
  await click(d, '收起任务与成果')
  await see(tile(d, 'tasks'), '1 项进行中 · 2 份成果')
  await click(d, '展开任务与成果')
  await click(m, '收起待审批')
  await see(tile(m, 'approvals'), '1 项待处理')
  await click(m, '展开待审批')
  await tile(d, 'tasks')
    .locator('[data-task="' + pending.task_id + '"]')
    .click()
  await see(d.locator('article'), pending.task_id)
  await click(d, '概览')
  assert.equal(
    await d.evaluate(() => document.activeElement.dataset.task),
    pending.task_id,
  )
  await tile(m, 'approvals').getByText('核对授权').click()
  await see(m.locator('article'), pending.task_id)
  await click(m, '批准')
  await click(m, '确认批准')
  await see(m.locator('article'), '预览分享')
  await click(m, '概览')
  await see(tile(d, 'approvals'), '暂无待审批事项')
  await see(tile(m, 'approvals'), '暂无待审批事项')
  const done = await state()
  assert.deepEqual(
    done.tasks.map((t) => t.writes),
    [0, 0, 1],
  )
  assert.deepEqual(
    done.tasks.map((t) => t.calls),
    [1, 1, 1],
  )
  const postsBefore = layoutPosts
  await tile(d, 'projects').getByText('阅读研究').click()
  await see(d, '研究笔记')
  await click(d, '概览')
  await tile(d, 'projects').getByText('交互研究').click()
  await click(d, '查看任务 · e1 / ' + pending.task_id.slice(0, 6))
  await see(d.locator('article'), pending.task_id)
  await click(d, '概览')
  assert.equal(await d.locator('.board').count(), 0)
  await click(d, '打开资源与用量')
  await d.getByLabel('仿真场景').waitFor()
  await click(d, '概览')
  await click(d, '编辑布局')
  await button(d, '拖动待审批').press('ArrowUp')
  assert.deepEqual(await order(d), ['approvals', 'tasks', 'projects', 'usage'])
  await click(d, '下移待审批')
  await click(d, '上移待审批')
  await select(d, '任务与成果宽度', '1')
  await click(d, '移除资源与用量')
  await click(d, '取消')
  assert.deepEqual(await order(d), defaults)
  assert.equal(await d.evaluate((k) => localStorage.getItem(k), key), null)

  async function drag(page, handle, dx, dy) {
    const rect = await handle.boundingBox()
    const x = rect.x + rect.width / 2,
      y = rect.y + rect.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 10 })
    await page.mouse.up()
  }
  await click(d, '编辑布局')
  await capture(d, 'desktop-edit')
  assert.equal(await d.locator('.board,article').count(), 0)
  const handle = button(d, '拖动待审批')
  const h = await handle.boundingBox()
  const target = await tile(d, 'tasks').boundingBox()
  await drag(d, handle, target.x - h.x + 60, 38)
  assert.deepEqual(await order(d), ['approvals', 'tasks', 'projects', 'usage'])
  await drag(d, button(d, '拖动调整任务与成果尺寸'), -295, 66)
  assert.equal(await d.getByLabel('任务与成果宽度').inputValue(), '1')
  assert.equal(await d.getByLabel('任务与成果高度').inputValue(), '3')
  await click(d, '添加模块')
  await select(d, '添加位置', '1')
  await click(d, '添加近期成果')
  await save(d)
  const custom = ['approvals', 'results', 'tasks', 'projects', 'usage']
  assert.deepEqual(await order(d), custom)
  await reload(d)
  assert.deepEqual(await order(d), custom)
  await see(tile(d, 'results'), '跨端工作观察')
  const desktopRaw = await d.evaluate((k) => localStorage.getItem(k), key)
  const stored = JSON.parse(desktopRaw)
  assert.deepEqual(stored.tiles[2], { id: 'tasks', width: 1, height: 3 })
  for (const t of done.tasks)
    assert.ok(
      !desktopRaw.includes(t.task_id) && !desktopRaw.includes(t.artifact.body),
    )
  assert.deepEqual(await order(m), defaults)
  await click(d, '编辑布局')
  await click(d, '恢复默认')
  await see(d, '默认布局预览')
  assert.deepEqual(await order(d), defaults)
  await click(d, '取消')
  assert.deepEqual(await order(d), custom)

  // Touch long press, then drag the grip to the following tile. No synthetic mouse fallback.
  const touch = await context.newCDPSession(m)
  const point = async (locator) => {
    const b = await locator.boundingBox()
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
  }
  async function finger(type, p) {
    await touch.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: p ? [p] : [],
    })
  }
  await finger('touchStart', await point(tile(m, 'tasks').locator('h3')))
  await button(m, '保存布局').waitFor()
  await finger('touchEnd')
  const origin = await point(button(m, '拖动任务与成果'))
  const dest = await point(tile(m, 'approvals').locator('h3'))
  await finger('touchStart', origin)
  for (let i = 1; i <= 8; i++)
    await finger('touchMove', {
      x: origin.x,
      y: origin.y + ((dest.y - origin.y) * i) / 8,
    })
  await finger('touchEnd')
  assert.deepEqual(await order(m), ['approvals', 'tasks', 'projects', 'usage'])
  await select(m, '待审批高度', '1')
  await click(m, '移除资源与用量')
  await click(m, '添加模块')
  await capture(m, 'phone-library')
  await select(m, '添加位置', '0')
  await click(m, '添加分享记录')
  await save(m)
  await reload(m)
  const phoneOrder = ['shares', 'approvals', 'tasks', 'projects']
  assert.deepEqual(await order(m), phoneOrder)
  await see(tile(m, 'shares'), '暂无有效分享')
  await reload(d)
  assert.deepEqual(await order(d), custom)
  await click(m, '编辑布局')
  for (const name of ['待审批', '任务与成果', '项目与对话', '分享记录'])
    await click(m, '移除' + name)
  await save(m)
  await reload(m)
  await see(m, '工作台还没有磁贴')
  await capture(m, 'empty')
  await click(m, '全部任务')
  await see(m, '3 项任务 · 3 份成果')
  await click(m, '概览')
  await click(m, '恢复默认')
  await save(m)
  await reload(m)
  assert.deepEqual(await order(m), defaults)

  const peer = await view('desktop', 1280, 820)
  await click(peer, '编辑布局')
  await click(peer, '移除任务与成果')
  await click(d, '编辑布局')
  await click(d, '恢复默认')
  await save(d)
  await see(peer, '另一窗口已更新布局')
  assert.equal(await button(peer, '保存布局').isDisabled(), true)
  await click(peer, '取消')
  assert.deepEqual(await order(peer), defaults)
  await peer.close()
  await d.evaluate((k) => localStorage.setItem(k, '{invalid'), key)
  await reload(d)
  await see(d, '上一次有效布局')
  assert.deepEqual(await order(d), custom)
  await click(d, '编辑布局')
  await click(d, '恢复默认')
  await save(d)
  await click(d, '编辑布局')
  await click(d, '下移任务与成果')
  await save(d)
  const changed = await order(d)
  assert.notDeepEqual(changed, defaults)
  // Same browser and host, but an empty synthetic identity. Keep real state untouched.
  await d.route('**/api/state', async (r) => {
    const s = await state()
    await r.fulfill({
      json: {
        ...s,
        chat: 'isolated-empty-chat',
        tasks: [],
        messages: [],
        board: [],
        shares: [],
        receipts: [],
        taskIndex: { total: 0, artifacts: 0, pages: [], pageSize: 5 },
      },
    })
  })
  await reload(d)
  assert.deepEqual(await order(d), defaults)
  await see(tile(d, 'tasks'), '暂无任务')
  await d.unroute('**/api/state')
  await reload(d)
  assert.deepEqual(await order(d), changed)
  // The browser can reject a storage write. Keep the draft, allow retry, preserve the last commit.
  await d.evaluate((k) => {
    const put = Storage.prototype.setItem
    Storage.prototype.setItem = function (name, value) {
      if (name === k)
        throw new DOMException('Synthetic capacity', 'QuotaExceededError')
      return put.call(this, name, value)
    }
  }, key)
  await click(d, '编辑布局')
  await click(d, '移除任务与成果')
  await click(d, '保存布局')
  await see(d, '布局未保存')
  assert.ok(!(await order(d)).includes('tasks'))
  await click(d, '取消')
  assert.deepEqual(await order(d), changed)
  await reload(d)
  await d.route('**/api/state', async (r) => {
    const s = await state()
    await r.fulfill({ json: { ...s, routing: null } })
  })
  await reload(d)
  await see(tile(d, 'usage'), '资源数据暂不可用')
  assert.equal(await tile(d, 'tasks').locator('[data-task]').count(), 3)
  await d.unroute('**/api/state')
  await see(tile(d, 'usage'), '已知用量')
  await d.setViewportSize({ width: 900, height: 790 })
  await capture(d, 'medium')
  const medium = await tile(d, 'approvals').boundingBox()
  assert.ok(
    medium.width >= (await d.locator('.tile-grid').boundingBox()).width - 1,
  )
  await d.setViewportSize({ width: 1360, height: 860 })
  await context.setOffline(true)
  await see(d, '上次同步')
  await click(d, '编辑布局')
  await click(d, '恢复默认')
  await save(d)
  await context.setOffline(false)
  await reload(d)
  assert.deepEqual(await order(d), defaults)
  await m.setViewportSize({ width: 320, height: 740 })
  await click(m, '编辑布局')
  await capture(m, 'narrow')
  await click(m, '取消')
  assert.deepEqual((await state()).tasks, done.tasks)
  assert.equal(layoutPosts, postsBefore)
  assert.equal(external, 0)
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        views: ['1360x860', '390x844', '320x740', '900x790'],
        defaults,
        desktop: custom,
        mobile: phoneOrder,
        tasks: done.tasks.length,
        calls: done.tasks.map((t) => t.calls),
        writes: done.tasks.map((t) => t.writes),
        layoutPosts: layoutPosts - postsBefore,
        external,
        errors,
        checked: [
          'same-task-project-approval-index',
          'mouse-drag-resize',
          'touch-hold-drag',
          'cancel',
          'add-remove',
          'empty-restore',
          'same-browser-device-split',
          'stale-edit',
          'previous-layout',
          'mock-chat-split',
          'keyboard',
          'storage-write-refusal',
          'missing-resource-data',
          'offline-save',
        ],
      },
      null,
      2,
    ),
  )
} finally {
  await browser?.close()
  if (service.exitCode === null) {
    const exit = once(service, 'exit')
    service.kill('SIGTERM')
    await exit
  }
  rmSync(dir, { recursive: true, force: true })
}
