// Disposable OpenSSH hosts and Git object stores. All requests stay on loopback.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  click,
  button,
  see,
  enable,
  action,
  list,
  capture,
} from './check-lab-helpers.mjs'
const temp = mkdtempSync(join(tmpdir(), 't08-open-'))
const root = fileURLToPath(new URL('../', import.meta.url))
const service = spawn(
  'python3',
  [
    '-m',
    'astral.local_ui',
    '--port',
    '0',
    '--data-dir',
    temp,
    '--ssh-demo',
    '--git-lab',
  ],
  { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
)
const errors = [],
  external = []
let browser, url
async function page(mobile) {
  const ctx = await browser.newContext({
    hasTouch: mobile,
    serviceWorkers: 'block',
    viewport: mobile
      ? { width: 390, height: 844 }
      : { width: 1360, height: 860 },
  })
  ctx.setDefaultTimeout(10000)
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
    url + '?view=' + (mobile ? 'mobile' : 'desktop') + '&project=p2#terminal',
  )
  await see(p, '连接 SSH')
  return p
}
const ssh = (p, phase) => p.locator('[data-ssh="' + phase + '"]').waitFor()
const read = (p, needle) =>
  p.waitForFunction(
    (text) => document.querySelector('.xterm-rows')?.textContent.includes(text),
    needle,
  )
const line = async (p, text) => {
  await p.getByLabel('命令草稿').fill(text)
  await click(p, '发送命令')
}
const repo = (p, name = 'Mac / notes') => click(p, 'Git 变更 · ' + name)
const phase = (p, v) =>
  p.locator('.git-panel [data-phase="' + v + '"]').waitFor()
const record = async (p, msg) =>
  p
    .locator('.git-panel .file-history button')
    .filter({ hasText: msg })
    .first()
    .click()
const propose = async (p, file, msg) => {
  await p.getByLabel(file, { exact: true }).check()
  await p.getByLabel('提交说明').fill(msg)
  await click(p, '预览提交')
  await phase(p, 'pending')
}
try {
  const [log] = await Promise.race([
    once(service.stdout, 'data'),
    once(service, 'exit'),
  ])
  url = String(log).match(/http:\/\/127\.0\.0\.1:\d+\//)[0]
  const state = async () => (await fetch(url + 'api/state')).json()
  const { chat, ssh: catalog } = await state()
  assert.equal(catalog.demo, true)
  assert.equal(catalog.profiles[0].host, '127.0.0.1')
  assert.ok(!JSON.stringify(catalog).includes('identity'))
  assert.equal(catalog.profiles[0].user, '本机沙盒')
  const git = (...args) =>
    execFileSync(
      'git',
      ['--git-dir', join(temp, 'git-' + chat, 'reading'), ...args],
      {
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    ).trim()
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  })
  const d = await page(false),
    m = await page(true)
  await capture(d, 'ssh-connect')
  for (const p of [d, m]) {
    await click(p, '连接 SSH')
    await ssh(p, 'online')
    await read(p, 'astral $')
  }
  assert.equal((await state()).ssh.active, 2)
  await d.keyboard.type('label=DESKTOP; cat notes.txt')
  await d.keyboard.press('Enter')
  await read(d, '星屿测试')
  await line(m, 'label=PHONE; echo "hello $label"; cat notes.txt')
  await read(m, 'hello PHONE')
  await read(m, '星屿测试')
  await capture(m, 'ssh-phone')
  await line(d, 'echo "hello $label"')
  await read(d, 'hello DESKTOP')
  await enable(d)
  assert.ok(
    !(await list(d)).some((t) =>
      ['发送命令', '断开连接', 'Ctrl+C'].includes(t.name),
    ),
  )
  assert.ok(
    !(await d.evaluate(() => window.astralAgent.read())).includes('星屿测试'),
  )
  await action(d, '命令草稿', 'echo "agent $label"')
  assert.ok(
    !(await d.locator('.xterm-rows').innerText()).includes('agent DESKTOP'),
  )
  await click(d, '发送命令')
  await read(d, 'agent DESKTOP')
  await capture(d, 'ssh-desktop')
  await line(d, 'sleep 30')
  await read(d, 'sleep 30')
  await click(d, 'Ctrl+C')
  await line(d, 'echo "interrupt $label"')
  await read(d, 'interrupt DESKTOP')
  await d.context().setOffline(true)
  await ssh(d, 'offline')
  await d.context().setOffline(false)
  await ssh(d, 'online')
  await line(d, 'echo "recovered $label"')
  await read(d, 'recovered DESKTOP')
  await d.reload()
  await ssh(d, 'online')
  await read(d, 'recovered DESKTOP')
  await line(d, 'echo "reload $label"')
  await read(d, 'reload DESKTOP')
  await m.setViewportSize({ width: 320, height: 740 })
  await line(m, 'echo "narrow $label"')
  await read(m, 'narrow PHONE')
  await capture(m, 'ssh-narrow')
  await line(m, 'exit 7')
  await ssh(m, 'ended')
  await see(m, '已退出 · 7')
  await click(m, '关闭会话')
  await click(d, '断开连接')
  await see(d, '连接 SSH')
  assert.equal((await state()).ssh.active, 0)
  await d.locator('.worktabs').getByText('终端', { exact: true }).waitFor()
  console.log(
    'OpenSSH PTYs, Ctrl+C, independent sessions, offline recovery and reload passed',
  )
  await m.setViewportSize({ width: 390, height: 844 })
  for (const p of [d, m]) {
    await click(p, '项目与对话')
    await see(p, '阅读研究')
    assert.equal(await p.locator('.worktabs').getByText(/Git/).count(), 0)
    assert.equal(await p.locator('.binding').getByText('Git 变更').count(), 3)
    await button(p, 'Git 变更 · Mac / notes').scrollIntoViewIfNeeded()
    await capture(p, p === m ? 'workspace-phone' : 'workspace-desktop')
    await repo(p)
    await see(p, '工作区变更 · 2')
  }
  const base = git('rev-parse', 'main'),
    other = git('rev-parse', 'review')
  await enable(d)
  await action(d, '访谈纪要.md', 'true')
  await action(d, '提交说明', '补充跨端访谈')
  await action(d, '预览提交')
  await phase(d, 'pending')
  await capture(d, 'git-diff')
  assert.ok(!(await list(d)).some((t) => t.name === '批准一次'))
  assert.equal(git('rev-parse', 'main'), base)
  await record(m, '补充跨端访谈')
  await phase(m, 'pending')
  await capture(m, 'git-approve')
  await click(m, '批准一次')
  await phase(d, 'approved')
  assert.ok(!(await list(d)).some((t) => t.name === '确认本地提交'))
  await d.route(
    '**/api/action',
    async (route) => {
      assert.equal(route.request().postDataJSON().action, 'git_commit')
      const response = await route.fetch()
      assert.equal(response.status(), 200)
      await route.abort('failed')
    },
    { times: 1 },
  )
  await click(d, '确认本地提交')
  await phase(d, 'done')
  await phase(m, 'done')
  const commit = git('rev-parse', 'main')
  assert.equal(git('rev-parse', 'main^'), base)
  assert.equal(git('rev-list', '--count', 'main'), '2')
  assert.equal(git('ls-tree', '--name-only', '-z', 'main'), '访谈纪要.md\0')
  await see(m, commit)
  await see(d, '工作区变更 · 1')
  await capture(m, 'git-commit')
  await propose(d, '待办.txt', '旧审批')
  await click(d, '批准一次')
  await phase(d, 'approved')
  await propose(m, '待办.txt', '手机提交')
  await click(m, '批准一次')
  await phase(m, 'approved')
  await click(m, '确认本地提交')
  await phase(m, 'done')
  await phase(d, 'conflict')
  await capture(d, 'git-conflict')
  assert.equal(git('rev-list', '--count', 'main'), '3')
  assert.equal(git('rev-parse', 'review'), other)
  await click(m, '返回工作区')
  await repo(m, 'Windows / notes')
  await see(m, '工作区变更 · 2')
  await click(m, '返回工作区')
  await repo(m, 'Mac / review')
  await see(m, '工作区干净')
  await m.setViewportSize({ width: 320, height: 740 })
  await capture(m, 'git-empty')
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify({
      browser: browser.version(),
      viewports: ['1360x860', '390x844', '320x740'],
      ssh: {
        server: 'temporary loopback sshd',
        ptySessions: 2,
        typedInput: true,
        unicode: true,
        interrupt: true,
        agentDraftOnly: true,
        outputHiddenFromAgent: true,
        offlineAndReloadKeptShell: true,
        exit: 7,
        activeAfterClose: 0,
      },
      workspaceGit: {
        insideProject: true,
        agentProposed: true,
        manualApproval: true,
        replyLost: true,
        firstCommittedFiles: 1,
        remainingFiles: 1,
        staleApproval: 'conflict',
        newCommits: 2,
        otherBranchUnchanged: true,
        windowsChanges: 2,
      },
      externalRequests: external.length,
      pageErrors: errors.length,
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
