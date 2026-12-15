import { PageAgent } from './PageAgent'
import { Guest, Native } from './Collaboration'
import { useState, useRef, useLayoutEffect, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUp,
  ArrowUpRight,
  Bell,
  Menu,
  MessageCircle,
  MessageSquarePlus,
  PanelsTopLeft,
  Send,
  UserRound,
  X,
} from 'lucide-react'
import { PaParticles } from './components/PaParticles'
import { useEdgeSwipe } from './hooks/useEdgeSwipe'
import { useOwner, useRead, id, type Scope, type Command } from './localApi'
import { Work, Sources, type Context } from './LocalWork'
import {
  ExpertPicker,
  MentionList,
  expertMention,
  useThreads,
  type Thread,
} from './ThreadPicker'
import { ExpertPanel, preference } from './ExpertPanel'
import { ResourcePicker, defaults, localChoices, forecast } from './Routing'
import './index.css'
import './local.css'
import './tiles.css'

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
      <div className="between">
        <small>星屿 · 合成 B · 单项分享</small>
        {data && <PageAgent scope={share} />}
      </div>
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

function Chat({
  ctx,
  view,
  conversation,
  create,
}: {
  ctx: Context
  view: (key: string) => void
  conversation: Thread
  create: () => void
}) {
  const { data, send, online } = ctx
  const { key: thread, expert: locked } = conversation
  const messages = data.messages.filter((m) => m.thread === thread)
  const slot =
    'pa.' + data.chat + '.' + mobile + (thread === 'main' ? '' : '.' + thread)
  const [project, setProject] = useState('p1')
  const [entry, set] = useState<{ text: string; op: string; choice?: string }>(
    () => {
      try {
        const saved = sessionStorage.getItem(slot)
        if (saved) return JSON.parse(saved)
      } catch {
        /* storage unavailable */
      }
      return { text: '', op: id() }
    },
  )
  const input = entry.text
  const choice = entry.choice || ''
  const expert = locked || choice
  const [draft, preview] = useState<Command>()
  const quote = draft && data.routing && forecast(data, draft)
  const [suggest, show] = useState(false)
  const [cursor, move] = useState(0)
  const mention = expertMention(input, data, locked, !!draft)
  const count = mention?.options.length || 0
  const active = cursor < count ? cursor : 0
  const listing = suggest && mention && !mention.issue
  const flow = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  function edit(v: string, op = id(), next = choice) {
    const entry = { text: v, op, choice: next }
    set(entry)
    try {
      sessionStorage.setItem(slot, JSON.stringify(entry))
    } catch {
      /* preserve in memory */
    }
  }
  useLayoutEffect(() => {
    if (flow.current) flow.current.scrollTop = flow.current.scrollHeight
  }, [messages.length, !!draft])
  function delegate(
    text = input.trim() || '请整理所选项目的两份摘要',
    executor = choice || locked || 'e1',
  ) {
    preview({
      ...(data.routing ? defaults : {}),
      action: 'delegate',
      op: id(),
      text,
      mode: 'read',
      thread,
      expert: executor,
      project,
      revision: 0,
    })
  }
  const target = draft
    ? { expert: String(draft.expert), project: String(draft.project) }
    : { expert, project }
  const mismatched = !!draft && !!locked && draft.expert !== locked
  function pick(next: string) {
    edit(input, id(), next)
    if (draft) preview({ ...draft, op: id(), expert: next, revision: 0 })
  }
  function acceptMention(next: string) {
    if (
      !mention ||
      mention.issue ||
      !mention.options.some((e) => e.id === next)
    )
      return
    edit(mention.task, id(), next)
    show(false)
    editor.current?.focus()
    if (mention.task) delegate(mention.task, next)
  }
  const item = preference(data, target)
  const eligible = online && !!item?.text && !!(item.rights & 4)
  const stale =
    !!draft?.revision && (!eligible || draft.revision !== item?.revision)
  // Editing always changes the operation identity, even when the text is changed back.
  useLayoutEffect(() => {
    if (data.messages.some((m) => m.op === entry.op)) edit('', id(), '')
    if (draft && data.messages.some((m) => m.op === draft.op)) {
      preview(undefined)
      if (entry.op !== draft.op && choice) edit(input, entry.op, '')
    }
  }, [data, draft, entry])
  async function submit(text: string, quick = false) {
    if (!quick && mention) {
      if (mention.issue || !suggest) {
        editor.current?.focus()
        show(true)
      } else acceptMention(mention.options[active].id)
      return
    }
    if (!text || !online) return
    if (
      !draft &&
      !quick &&
      locked !== 'mixed' &&
      (choice || /委派|整理.*摘要/.test(text))
    ) {
      delegate(text)
      return
    }
    if (draft && text === draft.text && !quick) return
    await send({ action: 'message', thread, op: quick ? id() : entry.op, text })
  }
  async function confirm() {
    if (!draft || stale || mismatched || quote?.error) return
    if (input.trim() === draft.text) edit(input, draft.op)
    await send(draft)
  }
  return (
    <div className="conversation column">
      <div className="scroll chatflow" ref={flow}>
        <div className="reading">
          {!messages.length && !draft && (
            <div className="welcome">
              <PaParticles size={50} />
              <h2>{thread === 'main' ? '个人助手' : '新对话'}</h2>
              <p>选择专家后发送任务，首次确认委派后固定专家。</p>
            </div>
          )}
          {messages.map((m) => (
            <div
              className="turn user"
              key={m.op}
              id={'msg-' + m.task + '-' + m.position}
              tabIndex={-1}
            >
              <small>我 · {m.time} UTC</small>
              <div className="bubble">{m.text}</div>
              {m.task ? (
                <button
                  className="chip receipt"
                  aria-label="查看任务"
                  onClick={() => view(m.task!)}
                >
                  {data.tasks.find((t) => t.task_id === m.task)?.expert} ·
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
              <div className="between delegation-scope">
                <span>资料研究员 · {target.expert}</span>
                <select
                  aria-label="项目范围"
                  value={target.project}
                  onChange={(e) => {
                    setProject(e.target.value)
                    preview({
                      ...draft,
                      ...(data.routing ? localChoices : {}),
                      project: e.target.value,
                      op: id(),
                      revision: 0,
                    })
                  }}
                >
                  {Object.entries(data.projects).map(([key, p]) => (
                    <option key={key} value={key}>
                      {p.name} · {key}
                    </option>
                  ))}
                </select>
              </div>
              {mismatched ? (
                <p role="alert">其他窗口已固定专家。请退回草稿，或新建对话。</p>
              ) : (
                !locked && <p>确认后，本对话固定由 {target.expert} 执行。</p>
              )}
              <small>仅本次读取并转交以下两份合成摘要 · 成果仅自己可见</small>
              <Sources
                data={data}
                keys={data.projects[target.project].sources}
              />
              {!online && !!draft.revision ? (
                <p>正在核对项目偏好，恢复后再确认。</p>
              ) : stale ? (
                <p>
                  偏好已变更或不可用。
                  <button
                    onClick={() => preview({ ...draft, revision: 0, op: id() })}
                  >
                    移除偏好
                  </button>
                </p>
              ) : eligible && item ? (
                <label className="paper block">
                  <input
                    type="checkbox"
                    disabled={draft.reach === 'extended'}
                    checked={!!draft.revision}
                    onChange={(e) =>
                      preview({
                        ...draft,
                        op: id(),
                        revision: e.target.checked ? item.revision : 0,
                      })
                    }
                  />
                  使用项目偏好 v{item.revision} · {item.text}
                  {draft.reach === 'extended' && '（需先选择仅本地）'}
                </label>
              ) : (
                <small>本次不使用项目偏好</small>
              )}
              {quote && (
                <ResourcePicker
                  data={data}
                  draft={draft}
                  quote={quote}
                  update={preview}
                />
              )}
              {!data.available && (
                <p>本地执行器不可用，确认后保留任务等待恢复。</p>
              )}
              <label className="paper block">
                <input
                  type="checkbox"
                  disabled={
                    draft.mode !== 'approval' && quote?.canWrite === false
                  }
                  checked={draft.mode === 'approval'}
                  onChange={(e) =>
                    preview({
                      ...draft,
                      op: id(),
                      mode: e.target.checked ? 'approval' : 'read',
                    })
                  }
                />{' '}
                {quote?.canWrite !== false || draft.mode === 'approval'
                  ? '模拟额外写入 · 等待审批后才可写入 d1'
                  : '额外写入不可用 · 需选择仅本地且可写的 d1'}
              </label>
              <button
                onClick={() => {
                  edit(
                    String(draft.text),
                    id(),
                    mismatched ? '' : String(draft.expert),
                  )
                  preview(undefined)
                  editor.current?.focus()
                }}
              >
                退回草稿
              </button>
              <button
                disabled={!online || stale || mismatched || !!quote?.error}
                className="primary"
                onClick={confirm}
              >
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
          {locked === 'mixed' ? (
            <button className="chip" onClick={create}>
              新建对话后委派
            </button>
          ) : (
            !draft &&
            !mention &&
            (choice ? (
              <button className="chip" onClick={() => pick('')}>
                <X />
                取消本次委派
              </button>
            ) : (
              <button className="chip" onClick={() => delegate()}>
                <Send />
                委派专家
              </button>
            ))
          )}
        </div>
        <div
          className="writebox"
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) show(false)
          }}
        >
          {suggest && mention && (
            <MentionList
              mention={mention}
              active={active}
              choose={acceptMention}
              create={locked && !draft ? create : undefined}
            />
          )}
          <textarea
            ref={editor}
            aria-label="PA 消息"
            aria-autocomplete="list"
            aria-controls={listing ? 'expert-options' : undefined}
            aria-activedescendant={
              listing ? 'mention-' + mention.options[active].id : undefined
            }
            rows={mobile ? 1 : 2}
            placeholder={
              choice
                ? '输入任务，发送后确认范围…'
                : '发消息，输入 / 或 @ 委派专家…'
            }
            value={input}
            maxLength={4000}
            onFocus={() => show(true)}
            onChange={(e) => {
              edit(e.target.value)
              show(true)
              move(0)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.shiftKey) return
              if (suggest && mention && e.key === 'Escape') {
                e.preventDefault()
                show(false)
              } else if (
                listing &&
                (e.key === 'ArrowDown' || e.key === 'ArrowUp')
              ) {
                e.preventDefault()
                move(
                  (active + (e.key === 'ArrowDown' ? 1 : -1) + count) % count,
                )
              } else if (listing && e.key === 'Tab') {
                e.preventDefault()
                acceptMention(mention.options[active].id)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                submit(input.trim())
              }
            }}
          />
          <div className="between">
            {mention ? (
              <small>
                {locked === 'mixed'
                  ? '历史对话'
                  : locked
                    ? '当前专家 · ' + locked
                    : '选择委派专家'}
              </small>
            ) : (
              <ExpertPicker
                data={data}
                selected={locked || String(draft?.expert || choice)}
                locked={locked}
                choose={pick}
                create={create}
              />
            )}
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
  const { data, status, send, pending, error, refresh, manage, appsCurrent } =
    useOwner()
  const { active, threads, switchTo, create } = useThreads(data)
  const [scope, choose] = useState<Scope>({ expert: 'e1', project: 'p1' })
  useLayoutEffect(() => {
    choose({ expert: 'e1', project: 'p1' })
    select('')
  }, [data?.chat])
  const [page, go] = useState<Page>(
    ['#projects', '#work', '#tasks', '#shares', '#files', '#terminal'].includes(
      location.hash,
    )
      ? 'work'
      : location.hash === '#experts'
        ? 'experts'
        : mobile || location.hash === '#chat'
          ? 'pa'
          : 'work',
  )
  const [side, open] = useState('')
  const [pinned, pin] = useState(!mobile && innerWidth > 760)
  const [selected, select] = useState('')
  const [workTask, chooseWork] = useState<{ chat: string; task: string }>()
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
    if (p !== 'work' && data?.collaboration)
      history.replaceState(null, '', p === 'pa' ? '#chat' : '#experts')
    go(p)
    open('')
  }
  function view(key: string) {
    select(key)
    tab(false)
    open('right')
  }
  const returnMessage = useRef('')
  useLayoutEffect(() => {
    if (!returnMessage.current) return
    // Restore the source during navigation, before the next input can take focus.
    const message = document.getElementById(returnMessage.current)
    returnMessage.current = ''
    message?.scrollIntoView({ block: 'center' })
    message?.focus({ preventScroll: true })
  }, [page, side, active.key])
  function back(key: string) {
    const source = data?.messages.find((m) => m.task === key)
    if (source) {
      returnMessage.current = 'msg-' + key + '-' + source.position
      switchTo(source.thread)
    }
    navigate('pa')
  }
  const nav = (
    <nav aria-label="我的空间">
      {[MessageCircle, UserRound, PanelsTopLeft].map((Icon, i) => {
        const p = (Object.keys(pages) as Page[])[i]
        return (
          <button
            key={p}
            aria-pressed={
              p === page && (page !== 'pa' || active.key === 'main')
            }
            onClick={() => {
              if (p === 'pa') switchTo('main')
              navigate(p)
            }}
          >
            <Icon />
            {pages[p]}
          </button>
        )
      })}
      <div className="thread-links">
        <button
          onClick={() => {
            create()
            navigate('pa')
          }}
        >
          <MessageSquarePlus />
          新建对话
        </button>
        {threads
          .filter((t) => t.key !== 'main')
          .reverse()
          .map((t) => (
            <button
              key={t.key}
              aria-pressed={page === 'pa' && t.key === active.key}
              onClick={() => {
                switchTo(t.key)
                navigate('pa')
              }}
            >
              <MessageCircle />
              <span>{t.title}</span>
              {t.expert && <em>{t.expert}</em>}
            </button>
          ))}
      </div>
      <small>
        合成 A · user-a
        <br />
        {data?.ssh ? 'SSH 为真实连接' : '模型与设备均为仿真'}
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
        <PageAgent
          scope={
            data
              ? [
                  data.chat,
                  ...(data.fileSpaces || []).map((s) => s.revision),
                ].join('.')
              : 'connecting'
          }
        />
        <small>
          {data?.ssh ? '本机工作台 · OpenSSH' : '仅本机 · 合成模型与设备'}
        </small>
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
                  <span className="thread-title">
                    {page === 'pa' && active.key !== 'main'
                      ? active.title
                      : pages[page]}
                  </span>
                  <small>{status}</small>
                </div>
              </div>
              <div className="flex">
                {page === 'pa' && (
                  <button
                    aria-label="开启新对话"
                    title="新建对话"
                    onClick={create}
                  >
                    <MessageSquarePlus />
                  </button>
                )}
                <button aria-label="通知台" onClick={right}>
                  <Bell />
                </button>
              </div>
            </header>
            {ctx && (
              <>
                <div className="column" hidden={page !== 'pa'}>
                  <Chat
                    conversation={active}
                    create={create}
                    key={ctx.data.chat + ':' + active.key}
                    ctx={ctx}
                    view={view}
                  />
                </div>
                {page === 'work' && (
                  <Work
                    key={ctx.data.chat}
                    ctx={ctx}
                    manage={manage}
                    appsCurrent={appsCurrent}
                    mobile={mobile}
                    selected={
                      workTask?.chat === ctx.data.chat ? workTask.task : ''
                    }
                    select={(task) => chooseWork({ chat: ctx.data.chat, task })}
                    back={back}
                  />
                )}
                {page === 'experts' && (
                  <ExpertPanel
                    key={ctx.data.chat}
                    data={ctx.data}
                    scope={scope}
                    choose={choose}
                    manage={manage}
                    online={online}
                    open={() => view('')}
                  />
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
                        scope={page === 'experts' ? scope : undefined}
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
  query.has('member') ? (
    <Guest invite={query.get('member')!} />
  ) : query.has('native') ? (
    <Native session={query.get('native')!} />
  ) : query.has('share') ? (
    <Recipient share={query.get('share')!} />
  ) : (
    <Owner />
  ),
)
