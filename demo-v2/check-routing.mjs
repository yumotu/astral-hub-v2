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
const dir = mkdtempSync(join(tmpdir(), 't07-routing-'))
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
const summary = (p, text) =>
  p.locator('summary').filter({ hasText: text }).click()
const capture = async (p, name) => {
  const fits = await p.evaluate(
    () =>
      document.documentElement.scrollWidth <= innerWidth &&
      Array.from(
        document.querySelectorAll('.scroll,.resource-grid,.sheet'),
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
  async function open(view, width, height) {
    const context = await browser.newContext({
      viewport: { width, height },
      serviceWorkers: 'block',
    })
    await context.route('**/*', (r) => {
      if (r.request().url().startsWith(url)) return r.continue()
      external++
      return r.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(url + '?view=' + view)
    await see(page, '已连接')
    return page
  }
  const d = await open('desktop', 1360, 860)
  const m = await open('mobile', 390, 844)
  await click(d, '任务与成果')
  await see(d, '暂无任务')
  await summary(d, '资源仿真')
  async function scene(key) {
    await select(d, '仿真场景', key)
    await see(d.locator('.scenarios'), (await state()).routing.scenes[key])
  }
  async function prepare(page, text, project) {
    await page.getByLabel('PA 消息').fill(text)
    await click(page, '委派专家')
    await select(page, '项目范围', project)
    await summary(page, '资源与路由')
  }
  async function submit(p) {
    await click(p, '确认委派')
    await button(p, '确认委派').waitFor({ state: 'hidden' })
  }
  await scene('offline')
  await prepare(m, '离线时只保留委派', 'p1')
  assert.ok(await m.getByLabel('资源范围').isDisabled())
  await see(m, '确认后排队等待')
  await submit(m)
  await see(d.locator('article'), '等待恢复 · 本地资源离线')
  const queued = (await state()).tasks[0]
  assert.deepEqual(
    [queued.calls, queued.route.path, queued.state],
    [0, null, 'queued'],
  )
  await scene('unmetered')
  await see(d.locator('article'), '用量 未知（执行器未返回用量）')
  await see(d, '预览分享')
  const first = (await state()).tasks[0]
  assert.equal(first.task_id, queued.task_id)
  assert.deepEqual(
    [first.calls, first.route.cost, first.sources],
    [1, null, ['A', 'B']],
  )
  await scene('normal')
  await prepare(m, '核对阅读项目成果', 'p2')
  await select(m, '资源范围', 'extended')
  for (const [k, v] of Object.entries({
    路由策略: 'speed',
    供应商: 'Owned',
    模型: 'Nova',
    执行器: 'Bridge',
    设备: 'd2',
  }))
    await select(m, k, v)
  await m.getByLabel('单次预算').fill('2')
  assert.ok(await button(m, '确认委派').isDisabled())
  await see(m, '预算不足')
  await m.getByLabel('单次预算').fill('8')
  await see(m, '自有 API · 只读')
  assert.ok(await m.getByRole('checkbox').isDisabled())
  await m
    .locator('.route-picker')
    .evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await capture(m, 'picker')
  await submit(m)
  await see(d.locator('article'), 'Owned / Nova')
  await see(d, '预览分享')
  const owned = (await state()).tasks[1]
  assert.deepEqual(
    [owned.route.path.id, owned.route.cost, owned.calls],
    ['own', 8, 1],
  )
  await summary(d, '资源仿真')
  await summary(d, '筛选任务与成果')
  for (const [k, v] of Object.entries({
    项目: 'p2',
    设备: 'd2',
    执行器: 'Bridge',
    专家: 'e1',
    状态: 'completed',
    最近活动: '3600',
    内容: 'artifact',
  }))
    await select(d, '筛选' + k, v)
  await d.getByLabel('搜索任务与成果').fill(owned.artifact.title)
  await see(d, '1 项任务 · 1 份成果')
  await see(d.locator('article'), owned.task_id)
  await capture(d, 'filters')
  await select(d, '筛选设备', 'd1')
  await see(d, '没有符合条件的任务')
  assert.equal(await d.locator('article').count(), 0)
  await click(d, '项目与对话')
  await click(d, '阅读研究')
  await click(d, '查看任务 · e1 / ' + owned.task_id.slice(0, 6))
  await see(d.locator('article'), owned.task_id)
  await summary(d.locator('article'), '来源 C')
  await see(d, (await state()).sources.C)
  await click(d, '分享与撤销')
  await see(d.locator('article'), owned.task_id)
  await click(d, '任务与成果')
  await m.locator('.receipt').last().click()
  await see(m.getByRole('dialog'), owned.task_id)
  await click(m, '关闭')
  await click(m, '导航')
  await click(m, '工作台')
  await click(m, '任务与成果')
  await summary(m, '筛选任务与成果')
  await m.getByLabel('搜索任务与成果').fill(owned.task_id)
  await see(m, '1 项任务 · 1 份成果')
  await see(m.locator('article'), owned.task_id)
  await capture(m, 'mobile-index')
  await click(m, '清空筛选')
  await summary(m, '筛选任务与成果')
  await summary(m, '资源仿真')
  await select(m, '仿真场景', 'failure')
  await see(m.locator('.scenarios summary'), '首选轻量模型启动失败')
  await click(d, '个人助手')
  await prepare(d, '本地备选路径', 'p1')
  await d.getByLabel('单次预算').fill('2')
  await see(d, '预计切换至可用资源')
  await submit(d)
  await see(m.locator('article'), '切换原因 · 首选轻量模型启动失败')
  await see(m, '预览分享')
  await summary(m, '资源仿真')
  await m
    .locator('article')
    .evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await capture(m, 'mobile-result')
  const fallback = (await state()).tasks[2]
  assert.deepEqual(
    [fallback.route.path.id, fallback.calls, fallback.route.cost],
    ['reader', 1, 2],
  )
  const { chat } = await state()
  for (let n = 0; n < 4; n++) {
    const cmd = {
      action: 'delegate',
      text: '分页样本' + n,
      op: 'page' + n,
      mode: 'read',
    }
    const post = async () =>
      fetch(url + 'api/action', {
        method: 'POST',
        headers: {
          Origin: new URL(url).origin,
          'Content-Type': 'application/json',
          'X-Astral-Chat': chat,
        },
        body: JSON.stringify(cmd),
      }).then((r) => r.json())
    const pair = await Promise.all([post(), post()])
    assert.ok(pair[0].task)
    assert.deepEqual(pair[0], pair[1])
  }
  await click(d, '工作台')
  await click(d, '任务与成果')
  for (const page of [m, d]) {
    await see(page, '7 项任务 · 7 份成果')
    await see(page, '已知用量 18 点 · 另有 1 项用量未知')
    const rows = page.locator('.local-row')
    assert.equal(await rows.count(), 5)
    const ids = await rows.allInnerTexts()
    await click(page, '下一页')
    await see(page, '第 2 / 2 页')
    assert.equal(await rows.count(), 2)
    assert.equal(new Set([...ids, ...(await rows.allInnerTexts())]).size, 7)
    await click(page, '上一页')
  }
  const final = await state()
  assert.equal(final.taskIndex.total, 7)
  assert.deepEqual(
    final.taskIndex.pages.map((p) => p.length),
    [5, 2],
  )
  assert.equal(final.taskIndex.artifacts, 7)
  assert.equal(new Set(final.tasks.map((t) => t.task_id)).size, 7)
  assert.ok(final.tasks.every((t) => t.calls === 1 && t.artifact))
  assert.equal(external, 0)
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        views: ['390x844', '1360x860'],
        tasks: final.tasks.length,
        artifacts: final.tasks.filter((t) => t.artifact).length,
        pages: final.taskIndex.pages.map((p) => p.length),
        priceVersion: owned.route.path.priceVersion,
        knownPoints: final.tasks.reduce(
          (sum, t) => sum + (t.route.cost ?? 0),
          0,
        ),
        calls: final.tasks.map((t) => t.calls),
        offlineCalls: queued.calls,
        missingUsage: first.route.missing,
        manual: [owned.route.path.id, owned.route.cost],
        fallback: [fallback.route.path.id, fallback.route.reason],
        externalRequests: external,
        pageErrors: errors,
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
