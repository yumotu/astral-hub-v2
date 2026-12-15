import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bot } from 'lucide-react'
import './pageAgent.css'

// Tools are capabilities for live controls. No selectors, callbacks, URLs or
// arbitrary host commands cross this boundary. Only the user can approve a call.
type Tool = {
  target: string
  name: string
  area: string
  action: 'activate' | 'set' | 'choose' | 'check'
  value?: string
  options?: { label: string; value: string }[]
}
type Request = { op: string; target: string; value?: string }
type Result = {
  op: string
  status:
    | 'dispatched'
    | 'denied'
    | 'stale'
    | 'busy'
    | 'invalid'
    | 'duplicate'
    | 'cancelled'
}
const outcomes: Record<Result['status'], string> = {
  denied: '尚未授权',
  dispatched: '已触发，请核对页面结果',
  duplicate: '重复调用，已拦截',
  stale: '页面已变化，请重新选取',
  invalid: '输入无效',
  busy: '已有操作待确认',
  cancelled: '已取消',
}
type Agent = {
  list: () => Tool[]
  read: () => string
  invoke: (call: Request) => Promise<Result>
  revoke: () => void
}
declare global {
  interface Window {
    astralAgent?: Agent
  }
}

function surface() {
  const root = document.getElementById('root')!
  return (
    root.querySelector<HTMLElement>('dialog[open],[aria-modal=true]') || root
  )
}
function content(root: HTMLElement) {
  const out: string[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const p = walker.currentNode.parentElement
    if (
      !p ||
      p.closest(
        '[inert],[hidden],[data-agent],[data-private],script,style,option,[aria-hidden=true]',
      ) ||
      !p.getClientRects().length ||
      getComputedStyle(p).visibility !== 'visible'
    )
      continue
    const text = walker.currentNode.textContent?.trim()
    if (text) out.push(text)
  }
  return out.join('\n')
}
function fields(el: HTMLElement): Tool | null {
  if (
    el.closest(
      '[inert],[hidden],[data-agent],[data-human-only],[aria-hidden=true]',
    ) ||
    el.matches(
      ':disabled,[aria-disabled=true],[readonly],.tile-handle,.tile-size,[type=file],[type=password],[type=hidden]',
    ) ||
    !el.getClientRects().length ||
    getComputedStyle(el).visibility !== 'visible'
  )
    return null
  if (el instanceof HTMLAnchorElement && el.origin !== location.origin)
    return null
  const label = Array.from(el.closest('label')?.childNodes || [])
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => n.textContent)
    .join('')
    .trim()
  const name =
    el.getAttribute('aria-label') ||
    el.title ||
    label ||
    el.getAttribute('placeholder') ||
    el.innerText.trim() ||
    el.tagName
  const grouped = el.closest(
    'nav,form,article,[role=group],[role=dialog],dialog,[data-tile],.app-card,.sheet,.bar,.worktabs,header',
  )
  const area =
    grouped?.getAttribute('aria-label') ||
    grouped?.querySelector<HTMLElement>('h2,h3')?.innerText ||
    (grouped?.matches('.worktabs')
      ? '工作台导航'
      : grouped?.matches('nav')
        ? '我的空间'
        : grouped?.matches('header')
          ? '页面导航'
          : '当前页面')
  const base = { target: '', name, area }
  if (el instanceof HTMLSelectElement)
    return {
      ...base,
      action: 'choose',
      value: el.value,
      options: Array.from(el.options)
        .filter((o) => !o.matches(':disabled'))
        .map((o) => ({ value: o.value, label: o.label })),
    }
  if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type))
    return { ...base, action: 'check', value: String(el.checked) }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
    return { ...base, action: 'set', value: el.value }
  return { ...base, action: 'activate' }
}
function accepts(el: HTMLElement, tool: Tool, value?: string) {
  switch (tool.action) {
    case 'activate':
      return value === undefined
    case 'check':
      return value === 'true' || value === 'false'
    case 'choose':
      return tool.options!.some((o) => o.value === value)
    case 'set': {
      if (typeof value !== 'string' || value.length > 32768) return false
      const field = el as HTMLInputElement | HTMLTextAreaElement
      if (field.maxLength >= 0 && value.length > field.maxLength) return false
      const test = field.cloneNode() as HTMLInputElement
      test.value = value
      return test.value === value
    }
  }
}
function apply(el: HTMLElement, tool: Tool, value?: string) {
  if (tool.action === 'activate' || tool.action === 'check') {
    if (tool.action === 'activate' || value !== tool.value) el.click()
  } else {
    const prototype = Object.getPrototypeOf(el)
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(
      new Event(tool.action === 'choose' ? 'change' : 'input', {
        bubbles: true,
      }),
    )
  }
}
type Entry = { node: HTMLElement; tool: Tool; context: string }
type Pending = {
  request: Request
  entry: Entry
  resolve: (result: Result) => void
}
function tools(getEnabled: () => boolean, show: (p?: Pending) => void) {
  let ids = new WeakMap<HTMLElement, { key: string; target: string }>()
  const used = new Set<string>()
  let current: Pending | undefined
  function list() {
    if (!getEnabled() || document.hidden) return []
    const root = surface()
    const entries: Entry[] = []
    for (const node of root.querySelectorAll<HTMLElement>(
      'button,a[href],summary,input,select,textarea,[role=button],[role=option]',
    )) {
      const tool = fields(node)
      if (!tool) continue
      const parent =
        node.closest<HTMLElement>(
          'article,.paper,.writebox,.members,.expert-panel,form,.app-card,.collab-result,[role=group],dialog,[data-tile],.local-row,.discussion,section',
        ) || node
      const context = JSON.stringify([
        location.href,
        tool,
        parent.innerText,
        node.getAttribute('href'),
        node.getAttribute('aria-pressed'),
        Array.from(
          parent.querySelectorAll<HTMLInputElement>('input,textarea,select'),
        ).map((e) => [e.value, e.checked]),
      ])
      if (ids.get(node)?.key !== context)
        ids.set(node, { key: context, target: crypto.randomUUID() })
      tool.target = ids.get(node)!.target
      entries.push({ node, tool, context })
    }
    return entries
  }
  function finish(allow: boolean) {
    if (!current) return
    const { entry, request, resolve } = current
    current = undefined
    show()
    const live = list().find((item) => item.tool.target === request.target)
    let status: Result['status'] = 'cancelled'
    if (allow) {
      status = 'stale'
      if (live && live.node === entry.node && entry.context === live.context) {
        try {
          apply(live.node, live.tool, request.value)
          status = 'dispatched'
        } catch {
          status = 'invalid'
        }
      }
    }
    resolve({ op: request.op, status })
  }
  async function invoke(input: Request): Promise<Result> {
    const { op, target, value } = input ?? {}
    if (!getEnabled() || document.hidden) return { op, status: 'denied' }
    if (
      typeof op !== 'string' ||
      !/^[\w-]{1,64}$/.test(op) ||
      typeof target !== 'string'
    )
      return { op, status: 'invalid' }
    if (used.has(op)) return { op, status: 'duplicate' }
    if (current) return { op, status: 'busy' }
    const entry = list().find((item) => item.tool.target === target)
    if (!entry) return { op, status: 'stale' }
    if (!accepts(entry.node, entry.tool, value))
      return { op, status: 'invalid' }
    used.add(op)
    return new Promise((resolve) => {
      current = { entry, request: { op, target, value }, resolve }
      show(current)
    })
  }
  return {
    list: () => list().map((e) => e.tool),
    invoke,
    finish,
    clear: () => {
      finish(false)
      ids = new WeakMap()
    },
    read: () => (getEnabled() && !document.hidden ? content(surface()) : ''),
  }
}

export function PageAgent({ scope }: { scope: string }) {
  const [enabled, setEnabled] = useState(false)
  const active = useRef(false)
  const [open, expand] = useState(false)
  const [pending, ask] = useState<Pending>()
  const [options, offer] = useState<Tool[]>([])
  const [picked, pick] = useState('')
  const [value, write] = useState('')
  const [receipt, report] = useState<Result>()
  const dialog = useRef<HTMLDialogElement>(null)
  // The office editor is a native modal. Keep its local permission switch reachable.
  const [slot, place] = useState<Element | null>(null)
  useLayoutEffect(() => {
    const root = document.getElementById('root')!
    const route = () =>
      place(root.querySelector('dialog[open] [data-agent-slot]'))
    const observer = new MutationObserver(route)
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    })
    route()
    return () => observer.disconnect()
  }, [])
  const [engine] = useState(() => tools(() => active.current, ask))
  function dismiss() {
    expand(false)
    offer([])
    write('')
  }
  function revoke() {
    active.current = false
    engine.clear()
    setEnabled(false)
    dismiss()
    report(undefined)
  }
  function refresh() {
    const available = engine.list()
    offer(available)
    pick(available[0]?.target || '')
    write('')
  }
  useLayoutEffect(() => {
    revoke()
    const api: Agent = {
      list: engine.list,
      read: engine.read,
      revoke,
      invoke: async (call) => {
        const result = await engine.invoke(call)
        if (active.current) report(result)
        return result
      },
    }
    window.astralAgent = api
    function hide() {
      if (document.hidden) revoke()
    }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', revoke)
    return () => {
      active.current = false
      engine.finish(false)
      delete window.astralAgent
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', revoke)
    }
  }, [scope])
  useLayoutEffect(() => {
    const box = dialog.current!
    if (open || pending) {
      if (!box.open) box.showModal()
    } else box.close()
  }, [open, pending])
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => engine.finish(false), 60000)
    return () => clearTimeout(timer)
  }, [pending])
  const selected = options.find((t) => t.target === picked)
  const tool = pending?.entry.tool
  const toggle = (
    <button
      className="agent-toggle"
      data-agent=""
      aria-pressed={enabled}
      aria-label="页面 Agent"
      onClick={(e) => {
        if (!e.isTrusted) return
        refresh()
        expand(true)
      }}
    >
      <Bot />
      Agent{enabled ? ' · 已授权' : ''}
    </button>
  )
  return (
    <>
      {slot ? createPortal(toggle, slot) : toggle}
      {createPortal(
        <dialog
          ref={dialog}
          className="agent-dialog"
          data-agent=""
          aria-label="页面 Agent 控制"
          onCancel={(e) => {
            e.preventDefault()
            engine.finish(false)
            dismiss()
          }}
        >
          <small>星屿 / 本机仿真</small>
          {pending && tool ? (
            <>
              <h2>允许本次 Agent 操作？</h2>
              <p>
                {tool.area} · {tool.name}
              </p>
              {pending.request.value !== undefined && (
                <pre>
                  {tool.action === 'check'
                    ? pending.request.value === 'true'
                      ? '勾选'
                      : '取消勾选'
                    : (tool.options?.find(
                        (o) => o.value === pending.request.value,
                      )?.label ??
                      (pending.request.value || '清空内容'))}
                </pre>
              )}
              <small>
                操作 {pending.request.op.slice(0, 8)} · 60
                秒后自动取消。完成后请核对页面回执。
              </small>
              <div>
                <button onClick={() => engine.finish(false)}>拒绝操作</button>
                <button
                  className="primary"
                  onClick={(e) => {
                    if (e.isTrusted) {
                      dismiss()
                      engine.finish(true)
                    }
                  }}
                >
                  允许本次操作
                </button>
              </div>
            </>
          ) : (
            open && (
              <>
                <h2>页面 Agent</h2>
                <p>
                  授权后，本机 Agent
                  可读取当前界面的可见内容和表单，指定页面动作。每次操作由你确认，切到后台或刷新即撤销。不会调用外部模型。
                </p>
                {enabled ? (
                  <>
                    <small>
                      当前有 {options.length} 个可调用动作 · window.astralAgent
                    </small>
                    <select
                      aria-label="试用动作"
                      value={picked}
                      onChange={(e) => {
                        pick(e.target.value)
                        write('')
                      }}
                    >
                      {options.map((t) => (
                        <option key={t.target} value={t.target}>
                          {t.area} / {t.name.slice(0, 56)}
                        </option>
                      ))}
                    </select>
                    {selected?.action === 'set' && (
                      <textarea
                        aria-label="拟写入内容"
                        value={value}
                        onChange={(e) => write(e.target.value)}
                      />
                    )}
                    {selected?.action === 'choose' && (
                      <select
                        aria-label="选择目标值"
                        value={value}
                        onChange={(e) => write(e.target.value)}
                      >
                        <option disabled value="">
                          请选择
                        </option>
                        {selected.options!.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    )}
                    {selected && (
                      <button
                        className="primary"
                        onClick={() =>
                          void window.astralAgent?.invoke({
                            op: crypto.randomUUID(),
                            target: picked,
                            value:
                              selected.action === 'activate'
                                ? undefined
                                : selected.action === 'check'
                                  ? String(selected.value !== 'true')
                                  : value,
                          })
                        }
                      >
                        模拟 Agent 提议
                      </button>
                    )}
                    {receipt && (
                      <p>
                        最近调用 · {receipt.op.slice(0, 8)} ·{' '}
                        {outcomes[receipt.status]}
                      </p>
                    )}
                  </>
                ) : (
                  <button
                    className="primary"
                    onClick={(e) => {
                      if (e.isTrusted) {
                        active.current = true
                        setEnabled(true)
                        refresh()
                      }
                    }}
                  >
                    仅授权当前窗口
                  </button>
                )}
                <button
                  onClick={() => {
                    dismiss()
                  }}
                >
                  返回页面
                </button>
              </>
            )
          )}
          {enabled && <button onClick={revoke}>撤销 Agent 授权</button>}
        </dialog>,
        document.body,
      )}
    </>
  )
}
