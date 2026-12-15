import assert from 'node:assert/strict'
import { join } from 'node:path'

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
          '.file-frame,.file-diff,.file-panel,.file-main,.worktabs,.file-editor,.file-grid,.terminal-output,.terminal-form,.terminal-meta,.terminal-detail',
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
  assert.equal((await invoke(p, req)).status, 'duplicate')
  if (allow) return t.action
}

export { button, click, see, capture, list, enable, action }
