// S18. Run against a throwaway owner database. Only page requests to this host are allowed.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 't07-apps-'))
const pkg = (version) =>
  join(root, 'fixtures', 'apps', 'brief-v' + version + '.json')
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
          '.app-library,.app-pick,.app-card,.app-entry,.app-manage,.tile-head,.tile-grid,.app-projection,.tile-canvas',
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
const addonCount = async () =>
  Object.values((await catalog()).modules).filter((m) => m.extension).length
const errors = [],
  external = []
let installs = 0,
  drop = true
try {
  await start()
  const { chat } = await state()
  async function seed(cmd) {
    const r = await fetch(url + 'api/action', {
      method: 'POST',
      headers: {
        Origin: new URL(url).origin,
        'X-Astral-Chat': chat,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
    })
    assert.equal(r.status, 200)
  }
  for (const [i, text] of ['整理阅读访谈', '核对观察记录'].entries()) {
    await seed({
      action: 'delegate',
      op: 'seed' + i,
      text,
      mode: 'read',
      project: 'p1',
      expert: 'e1',
      revision: 0,
    })
  }
  for (const [i, project] of ['p1', 'p2', 'p2'].entries()) {
    await seed({
      action: 'board_create',
      op: 'add' + i,
      thread: 'sample' + i,
      project,
      text: JSON.stringify(['访谈样例' + i]),
    })
  }
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  const ctx = await browser.newContext({
    hasTouch: true,
    serviceWorkers: 'block',
  })
  await ctx.route('**/*', async (r) => {
    const req = r.request()
    if (!req.url().startsWith(url)) {
      external.push(req.url())
      return r.abort()
    }
    if (
      req.method() === 'POST' &&
      req.postDataJSON().action === 'app_install'
    ) {
      installs++
      if (drop) {
        drop = false
        const reply = await r.fetch()
        assert.equal(reply.status(), 200)
        return r.abort()
      }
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
  const library = (p) => click(p, '添加模块')
  const save = async (p) => {
    await click(p, '保存布局')
    await button(p, '编辑布局').waitFor()
  }
  const cancel = async (p) => {
    await click(p, '取消')
    await button(p, '编辑布局').waitFor()
  }
  const manage = async (p) => {
    await library(p)
    const toggle = button(p, '管理工作简报')
    await toggle.waitFor()
    if ((await toggle.getAttribute('aria-expanded')) !== 'true')
      await toggle.click()
  }
  const choose = async (p, path) => {
    const chooser = p.waitForEvent('filechooser')
    await click(p, '从本地安装')
    await (await chooser).setFiles(path)
  }
  const confirm = async (p, label, action = label) => {
    await click(p, action)
    await click(p, '确认' + label)
  }
  const waitForStats = (p) =>
    tile(p, '任务进度').locator('.app-stats').waitFor()
  const defaults = await order(d)
  await see(d.locator('[data-tile="tasks"]'), '整理阅读访谈')
  await d.waitForFunction(
    () =>
      document.querySelectorAll('[data-tile="tasks"] [data-state="completed"]')
        .length === 2,
  )
  const original = (await state()).tasks
  await library(d)
  await see(d, '尚未安装应用')
  await choose(d, pkg(1))
  await see(d, '安装后需单独授权')
  await capture(d, 'desktop-review')
  await click(d, '取消预览')
  assert.equal((await catalog()).revision, 0)
  await library(m)
  await click(m, '样例 v1')
  await button(m, '确认安装').waitFor()
  await choose(d, pkg(1))
  await click(d, '确认安装')
  await see(d, '安装完成')
  assert.equal(installs, 1)
  await see(m, '应用状态已变')
  assert.ok(await button(m, '确认安装').isDisabled())
  await click(m, '取消预览')
  assert.equal(await addonCount(), 2)
  const initial = await catalog()
  assert.deepEqual(initial.apps[0].grants, [])
  for (const t of Object.values(initial.modules))
    if (t.extension) assert.equal(t.extension.lines, undefined)
  await click(d, '样例 v1')
  await see(d, '已安装相同版本')
  await click(d, '取消预览')
  assert.deepEqual(await catalog(), initial)
  await d.getByLabel('添加位置').selectOption('0')
  await click(d, '添加任务进度')
  await save(d)
  await see(tile(d, '任务进度'), '未授权')
  await click(m, '添加任务进度')
  await save(m)
  await see(tile(m, '任务进度'), '未授权')
  const beforeDesktop = await order(d),
    beforeMobile = await order(m)
  assert.notDeepEqual(beforeDesktop, beforeMobile)
  await click(tile(m, '任务进度'), '管理应用')
  await confirm(m, '授权任务统计')
  await see(m, '已授权，可从下方')
  await cancel(m)
  await waitForStats(d)
  await waitForStats(m)
  assert.deepEqual(
    await tile(d, '任务进度').locator('.app-stats strong').allTextContents(),
    ['2', '0'],
  )
  await capture(d, 'desktop-active')
  await manage(d)
  const packet = JSON.parse(readFileSync(pkg(2), 'utf8'))
  const inject = (obj) =>
    choose(d, {
      name: 'sample.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(obj)),
    })
  packet.manifest.requires = 2
  await inject(packet)
  await see(d, '校验值不匹配')
  function sorted(x) {
    return Array.isArray(x)
      ? x.map(sorted)
      : typeof x === 'object'
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, sorted(x[k])]),
          )
        : x
  }
  packet.sha256 = createHash('sha256')
    .update(JSON.stringify(sorted(packet.manifest)))
    .digest('hex')
  await inject(packet)
  await see(d, '应用不兼容')
  assert.equal((await catalog()).apps[0].version, 1)
  assert.deepEqual(await order(d), beforeDesktop)
  await cancel(d)
  await library(m)
  await choose(m, pkg(2))
  await see(m, '新增 · 允许读取项目名称')
  await capture(m, 'phone-upgrade')
  await click(m, '确认升级')
  await see(m, '升级完成')
  await click(m, '授权项目对话数')
  await click(m, '取消操作')
  assert.deepEqual((await catalog()).apps[0].grants, ['tasks'])
  const upgraded = await addonCount()
  assert.equal(upgraded, 3)
  await m.getByLabel('添加位置').selectOption('0')
  await click(m, '添加项目分布')
  await save(m)
  await see(tile(m, '项目分布'), '未授权')
  await waitForStats(m)
  await manage(d)
  await confirm(d, '授权项目对话数')
  await see(d, '已授权，可从下方')
  await tile(m, '项目分布').locator('.app-stats').waitFor()
  assert.deepEqual(
    await tile(m, '项目分布').locator('.app-stats strong').allTextContents(),
    ['1', '2'],
  )
  await capture(m, 'phone-active')
  await confirm(d, '撤销项目对话数')
  await see(tile(m, '项目分布'), '未授权')
  await see(d, '已撤销')
  await confirm(d, '回退', '回退至 v1')
  await see(d, '已恢复上一版本')
  await tile(m, '项目分布').waitFor({ state: 'detached' })
  assert.deepEqual(await order(m), beforeMobile)
  const restored = await addonCount()
  assert.equal(restored, 2)
  await cancel(d)
  const port = new URL(url).port
  await stop()
  await see(tile(d, '任务进度'), '等待连接后核对授权')
  assert.equal(await tile(d, '任务进度').locator('.app-stats').count(), 0)
  await start(port)
  for (const p of [d, m]) {
    await p.reload()
    await waitForStats(p)
  }
  assert.deepEqual(await order(m), beforeMobile)
  assert.deepEqual(await order(d), beforeDesktop)
  // Simulate one failed host projection, with a second module and the core still working.
  await library(d)
  await click(d, '添加成果速览')
  await save(d)
  await d.route('**/api/state', async (r) => {
    const snapshot = await state()
    for (const t of Object.values(snapshot.tileCatalog.modules))
      if (t.extension?.metric === 'progress') {
        t.extension.status = 'error'
        delete t.extension.lines
      }
    await r.fulfill({ json: snapshot })
  })
  await see(tile(d, '任务进度'), '模块暂不可用')
  await tile(d, '成果速览').locator('.app-stats').waitFor()
  await see(d.locator('[data-tile="tasks"]'), '核对观察记录')
  await d.unroute('**/api/state')
  await waitForStats(d)
  await manage(m)
  await m.setViewportSize({ width: 320, height: 740 })
  await capture(m, 'narrow')
  await confirm(m, '停用')
  await see(m, '已停用，磁贴位置保留')
  await see(tile(d, '任务进度'), '已停用')
  assert.equal(await d.locator('.app-stats').count(), 0)
  await confirm(m, '启用')
  await see(m, '已启用，请重新授权')
  await see(tile(d, '任务进度'), '未授权')
  await confirm(m, '授权任务统计')
  await waitForStats(d)
  await click(m, '卸载')
  await see(m, '保留任务、成果及操作回执')
  await click(m, '取消操作')
  assert.equal(await addonCount(), 2)
  await confirm(m, '卸载')
  await see(m, '已卸载')
  await cancel(m)
  for (const p of [m, d]) {
    await p
      .locator('[data-tile^="app:"]')
      .first()
      .waitFor({ state: 'detached' })
    await p.reload()
    await button(p, '编辑布局').waitFor()
    assert.deepEqual(await order(p), defaults)
  }
  assert.equal(await addonCount(), 0)
  assert.deepEqual((await state()).tasks, original)
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        views: ['1360x860', '390x844', '320x740'],
        initialModules: Object.keys(initial.modules).length - 6,
        upgradeModules: upgraded,
        afterRollback: restored,
        afterRemoval: await addonCount(),
        installsIncludingUpgrade: installs,
        revision: (await catalog()).revision,
        taskCalls: original.map((t) => t.calls),
        taskWrites: original.map((t) => t.writes),
        external: external.length,
        errors,
        checked: [
          'file-preview-cancel',
          'lost-install-response',
          'stale-peer-preview',
          'duplicate',
          'locked-until-grant',
          'independent-layout',
          'bad-checksum',
          'incompatible-upgrade',
          'added-permission-denied',
          'grant-revoke',
          'rollback',
          'restart',
          'offline-mask',
          'projection-error',
          'disable-enable',
          'remove-cancel',
          'uninstall-reload',
        ],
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
