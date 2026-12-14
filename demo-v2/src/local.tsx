import { useState, useRef, useLayoutEffect, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUp,
  ArrowUpRight,
  Bell,
  Menu,
  MessageCircle,
  PanelsTopLeft,
  Send,
  UserRound,
  X,
} from 'lucide-react'
import { PaParticles } from './components/PaParticles'
import { useEdgeSwipe } from './hooks/useEdgeSwipe'
import { useOwner, useRead, id, type Command } from './localApi'
import { Work, Sources, type Context } from './LocalWork'
import './index.css'
import './local.css'

const query = new URLSearchParams(location.search)
const mobile =
  query.get('view') === 'mobile' || (!query.has('view') && innerWidth < 761)
const pages = { pa: '个人助手', experts: '专家', work: '工作台' }
type Page = keyof typeof pages

function Recipient({ share }: { share: string }) {
  const { data, status } = useRead<{ title: string; body: string }>(
    '/api/inbox/' + encodeURIComponent(share),
    true,
  )
  return (
    <main className="viewer sheet">
      <small>星屿 · 合成 B · 单项分享</small>
      {data ? (
        <>
          <h2>{data.title}</h2>
          <p>{data.body}</p>
        </>
      ) : (
        <p role="status">{status}</p>
      )}
    </main>
  )
}

function Chat({ ctx, view }: { ctx: Context; view: (key: string) => void }) {
  const { data, send, online } = ctx
  const slot = 'pa.' + data.chat + '.' + mobile
  const [entry, set] = useState<{ text: string; op: string }>(() => {
    try {
      const saved = sessionStorage.getItem(slot)
      if (saved) return JSON.parse(saved)
    } catch {
      /* storage unavailable */
    }
    return { text: '', op: id() }
  })
  const input = entry.text
  const [draft, preview] = useState<Command>()
  const flow = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  function edit(v: string, op = id()) {
    const entry = { text: v, op }
    set(entry)
    try {
      sessionStorage.setItem(slot, JSON.stringify(entry))
    } catch {
      /* preserve in memory */
    }
  }
  useLayoutEffect(() => {
    if (flow.current) flow.current.scrollTop = flow.current.scrollHeight
  }, [data.messages.length, draft])
  function delegate(text = input.trim() || '请 e1 整理 p1 的两份摘要') {
    preview({ action: 'delegate', op: id(), text, mode: 'read' })
  }
  // Editing always changes the operation identity, even when the text is changed back.
  useLayoutEffect(() => {
    if (input && data.messages.some((m) => m.op === entry.op)) edit('')
    if (draft && data.messages.some((m) => m.op === draft.op))
      preview(undefined)
  }, [data, draft, entry])
  async function submit(text: string, quick = false) {
    if (!text || !online) return
    if (!draft && /委派|整理.*摘要/.test(text)) {
      delegate(text)
      return
    }
    if (draft && text === draft.text && !quick) return
    await send({ action: 'message', op: quick ? id() : entry.op, text })
  }
  async function confirm() {
    if (!draft) return
    if (input.trim() === draft.text) edit(input, draft.op)
    await send(draft)
  }
  return (
    <div className="conversation column">
      <div className="scroll chatflow" ref={flow}>
        <div className="reading">
          {!data.messages.length && !draft && (
            <div className="welcome">
              <PaParticles size={50} />
              <h2>个人助手</h2>
              <p>发一条消息，或委派资料研究员整理两份摘要。</p>
            </div>
          )}
          {data.messages.map((m) => (
            <div
              className="turn user"
              key={m.op}
              id={'msg-' + m.task + '-' + m.position}
              tabIndex={-1}
            >
              <small>我 · {m.time} UTC</small>
              <div className="bubble">{m.text}</div>
              {m.task ? (
                <button className="chip receipt" onClick={() => view(m.task!)}>
                  查看任务
                  <ArrowUpRight />
                </button>
              ) : (
                <small>星屿 · 消息已保存</small>
              )}
            </div>
          ))}
          {draft && (
            <div className="sheet">
              <h3>
                <Send />
                委派范围确认
              </h3>
              <p>{draft.text}</p>
              <small>资料研究员 e1 · 项目 p1 · 成果仅自己可见</small>
              <Sources data={data} keys={Object.keys(data.sources)} />
              <label className="paper block">
                <input
                  type="checkbox"
                  checked={draft.mode === 'approval'}
                  onChange={(e) =>
                    preview({
                      ...draft,
                      op: id(),
                      mode: e.target.checked ? 'approval' : 'read',
                    })
                  }
                />{' '}
                模拟额外写入 · 等待审批后才可写入 d1
              </label>
              <button
                onClick={() => {
                  edit(String(draft.text))
                  preview(undefined)
                  editor.current?.focus()
                }}
              >
                退回草稿
              </button>
              <button disabled={!online} className="primary" onClick={confirm}>
                确认委派
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="reading composer">
        <div className="tools">
          <button
            className="chip"
            disabled={!online}
            onClick={() => submit('明天的计划怎么安排？', true)}
          >
            另问：明天的计划？
          </button>
          {!draft && (
            <button className="chip" onClick={() => delegate()}>
              <Send />
              委派专家
            </button>
          )}
        </div>
        <div className="writebox">
          <textarea
            ref={editor}
            aria-label="PA 消息"
            rows={mobile ? 1 : 2}
            placeholder="发消息给星屿…"
            value={input}
            maxLength={4000}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault()
                submit(input.trim())
              }
            }}
          />
          <div className="between">
            <small>个人空间 · 本地合成仿真</small>
            <button
              aria-label="发送"
              className="primary"
              disabled={!online || !input.trim()}
              onClick={() => submit(input.trim())}
            >
              <ArrowUp />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function Owner() {
  const { data, status, send, pending, error, refresh } = useOwner()
  const [page, go] = useState<Page>(
    mobile || location.hash === '#chat' ? 'pa' : 'work',
  )
  const [side, open] = useState('')
  const [pinned, pin] = useState(!mobile && innerWidth > 760)
  const [selected, select] = useState('')
  const [workTask, chooseWork] = useState('')
  const [notice, tab] = useState(true)
  const base = useRef<HTMLDivElement>(null)
  const drawer = useRef<HTMLDivElement>(null)
  const left = () => {
    if (!mobile && innerWidth > 760) {
      pin(!pinned)
      open('')
    } else open(side ? '' : 'left')
  }
  const right = () => {
    tab(true)
    select('')
    open(side ? '' : 'right')
  }
  const swipe = useEdgeSwipe({
    side,
    onSwipeRightFromLeftEdge: () => open(side ? '' : 'left'),
    onSwipeLeftFromRightEdge: right,
    onToggleLeftShortcut: left,
    onToggleRightShortcut: right,
  })
  useLayoutEffect(() => {
    if (!side) return
    const previous = document.activeElement as HTMLElement
    base.current?.setAttribute('inert', '')
    drawer.current?.focus()
    function close(e: KeyboardEvent) {
      if (e.key === 'Escape') open('')
    }
    window.addEventListener('keydown', close)
    return () => {
      base.current?.removeAttribute('inert')
      window.removeEventListener('keydown', close)
      previous?.focus({ preventScroll: true })
    }
  }, [side])
  useEffect(() => {
    function resize() {
      if (innerWidth <= 760) pin(false)
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const online = status === '已连接'
  const ctx = data && { data, send, online }
  function navigate(p: Page) {
    go(p)
    open('')
  }
  function view(key: string) {
    select(key)
    tab(false)
    open('right')
  }
  function back(key: string) {
    navigate('pa')
    requestAnimationFrame(() => {
      const m = document.getElementById(
        'msg-' +
          key +
          '-' +
          data?.messages.find((m) => m.task === key)?.position,
      )
      m?.scrollIntoView({ block: 'center' })
      m?.focus({ preventScroll: true })
    })
  }
  const nav = (
    <nav aria-label="我的空间">
      {[MessageCircle, UserRound, PanelsTopLeft].map((Icon, i) => {
        const p = (Object.keys(pages) as Page[])[i]
        return (
          <button key={p} aria-pressed={p === page} onClick={() => navigate(p)}>
            <Icon />
            {pages[p]}
          </button>
        )
      })}
      <small>
        合成 A · user-a
        <br />
        模型与设备均为仿真
      </small>
    </nav>
  )
  return (
    <div className="app local">
      <div className="bar">
        <div className="brand">
          星屿<small>本地联调 · 合成账号 A</small>
        </div>
        <div className="switch">
          <a href="/?view=mobile" aria-current={mobile}>
            手机
          </a>
          <a href="/?view=desktop" aria-current={!mobile}>
            桌面
          </a>
        </div>
        <small>仅本机 · 合成模型与设备</small>
      </div>
      {(!online || error || pending.length > 0) && (
        <div role="status" className="local-alert">
          {status}{' '}
          {data &&
            !online &&
            ' · 上次同步 ' +
              new Date(data.now * 1000).toLocaleTimeString()}{' '}
          {error}
          {pending.map((c) => (
            <span key={c.op}>
              {' '}
              · {c.action} {c.op.slice(0, 8)} 待核对{' '}
              <button onClick={refresh}>核对回执</button>
              <button disabled={!online} onClick={() => send(c, true)}>
                按原操作重试
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="panes" data-mode={mobile ? '手机' : '桌面'}>
        <main className={mobile ? 'phone' : 'desktop'} {...swipe}>
          {pinned && (
            <aside>
              <h2>我的空间</h2>
              {nav}
            </aside>
          )}
          <div ref={base} className="column">
            <header>
              <button aria-label="导航" onClick={left}>
                <Menu />
              </button>
              <div className="brand">
                <PaParticles />
                <div>
                  {pages[page]}
                  <small>{status}</small>
                </div>
              </div>
              <button aria-label="通知台" onClick={right}>
                <Bell />
              </button>
            </header>
            {ctx && (
              <>
                <div className="column" hidden={page !== 'pa'}>
                  <Chat key={ctx.data.chat} ctx={ctx} view={view} />
                </div>
                {page === 'work' && (
                  <Work
                    ctx={ctx}
                    selected={workTask}
                    select={chooseWork}
                    back={back}
                  />
                )}
                {page === 'experts' && (
                  <div className="scroll">
                    <div className="sheet">
                      <h3>
                        <UserRound />
                        资料研究员 · e1
                      </h3>
                      <p>交互研究 · p1 · 仅阅读以下两份合成资料</p>
                      <Sources
                        data={ctx.data}
                        keys={Object.keys(ctx.data.sources)}
                      />
                      <button
                        onClick={() => {
                          tab(false)
                          select('')
                          open('right')
                        }}
                      >
                        查看获准任务
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
          {side && (
            <div className="shade" onClick={() => open('')}>
              <div
                ref={drawer}
                role="dialog"
                aria-modal="true"
                tabIndex={-1}
                className={'drawer macos-glass ' + side}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="between">
                  <h2>{side === 'left' ? '我的空间' : '通知与活动'}</h2>
                  <button aria-label="关闭" onClick={() => open('')}>
                    <X />
                  </button>
                </div>
                {side === 'left' ? (
                  nav
                ) : (
                  <>
                    <div className="switch">
                      {['通知台', '活动与连接'].map((name, i) => (
                        <button
                          key={name}
                          aria-pressed={notice === (i === 0)}
                          onClick={() => {
                            tab(i === 0)
                            select('')
                          }}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                    <small>{status} · 合成设备 d1</small>
                    {ctx && (
                      <Work
                        key={String(notice)}
                        ctx={ctx}
                        selected={selected}
                        select={select}
                        back={back}
                        notifications={notice}
                      />
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(
  query.has('share') ? <Recipient share={query.get('share')!} /> : <Owner />,
)
