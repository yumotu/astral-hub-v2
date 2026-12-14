import { useEffect, useState, useRef, useLayoutEffect } from 'react'
import {
  Bell,
  Menu,
  X,
  RotateCcw,
  PanelsTopLeft,
  Smartphone,
  Monitor,
  Layers3,
  ChevronRight,
} from 'lucide-react'
import { MobilePaView } from './components/MobilePaView'
import { PaParticles } from './components/PaParticles'
import {
  DesktopWorkbench,
  Experts,
  Recovery,
  Share,
  TaskCard,
  Tasks,
  Viewer,
} from './components/Workbench'
import { useEdgeSwipe } from './hooks/useEdgeSwipe'
import {
  useModel,
  update,
  scenes,
  reset,
  intent,
  message,
  delegate,
  sources,
  type Scene,
} from './mock'

import {
  Conversation,
  SpaceNav,
  pages,
  type Page,
} from './components/Conversation'
type Mode = '双端' | '手机' | '桌面'
const modes = { 双端: Layers3, 手机: Smartphone, 桌面: Monitor }
const draft = {
  operationId: 'o1',
  expertId: 'e1',
  expertName: '资料研究员',
  projectId: '交互研究 · p1',
  sources,
  visibleTo: '仅自己',
  confirmed: false,
}

function Desktop() {
  const narrow = () => matchMedia('(max-width: 760px)').matches
  const [page, setPage] = useState<Page>(
    location.hash === '#chat' ? 'pa' : 'work',
  )
  const [shown, setShown] = useState(() => !narrow())
  const [jump, setJump] = useState(0)
  const s = useModel()
  const [tab, setTab] = useState(
    s.scene === 'S06' ? 1 : s.scene === 'S07' ? 2 : 0,
  )
  const menu = useRef<HTMLButtonElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const query = matchMedia('(max-width: 760px)')
    const sync = () => setShown(!query.matches)
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  useLayoutEffect(() => {
    content.current?.toggleAttribute('inert', shown && narrow())
    if (shown && narrow()) close.current?.focus()
  }, [shown])
  useLayoutEffect(() => {
    if (jump) document.getElementById('desk-receipt')?.focus()
  }, [jump])
  function go(next: Page) {
    setPage(next)
    if (narrow()) setShown(false)
  }
  function hide() {
    setShown(false)
    requestAnimationFrame(() => menu.current?.focus())
  }
  return (
    <div
      className="desktop"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && shown) hide()
      }}
    >
      {shown && (
        <>
          <div className="desk-mask" onClick={hide} />
          <aside>
            <div className="between">
              <h2>我的空间</h2>
              <button ref={close} aria-label="收起导航" onClick={hide}>
                <X />
              </button>
            </div>
            <SpaceNav page={page} go={go} />
          </aside>
        </>
      )}
      <div ref={content} className="column">
        <header>
          <div className="brand">
            {!shown && (
              <button
                ref={menu}
                aria-label="展开导航"
                onClick={() => setShown(true)}
              >
                <Menu />
              </button>
            )}
            {page === 'pa' && <PaParticles />}
            {pages[page]}
          </div>
          <small>
            {page === 'work'
              ? '任务与回执'
              : page === 'experts'
                ? '资料研究员 · e1'
                : '模拟对话'}
          </small>
        </header>
        <div className="column" hidden={page !== 'work'}>
          <DesktopWorkbench
            tab={tab}
            setTab={setTab}
            back={() => {
              go('pa')
              setJump((v) => v + 1)
            }}
          />
        </div>
        {page !== 'work' && page !== 'sharing' && (
          <Conversation
            key={page}
            desktop
            page={page}
            viewTask={() => {
              setTab(0)
              go('work')
            }}
          />
        )}
      </div>
    </div>
  )
}
function Preview() {
  const s = useModel()
  const slot = s.epoch + '-draft'
  const [input, setInput] = useState(
    sessionStorage.getItem(slot) ??
      (s.scene === 'S05' ? '明天再核对第二份摘要' : ''),
  )
  function edit(value: string) {
    sessionStorage.setItem(slot, value)
    setInput(value)
  }
  const [preview, setPreview] = useState(
    s.scene === 'S01' &&
      !s.tasks.length &&
      sessionStorage.getItem(slot) === null,
  )
  const [mode, setMode] = useState<Mode>(
    location.hash === '#chat'
      ? '桌面'
      : (sessionStorage.astralLayout as Mode) ||
          (innerWidth >= 980 ? '双端' : '手机'),
  )
  const [page, setPage] = useState<Page>(
    s.scene === 'S06' ? 'experts' : s.scene === 'S07' ? 'sharing' : 'pa',
  )
  const [expertChat, setExpertChat] = useState(s.scene !== 'S06')
  const [side, setSide] = useState('')
  const [activity, setActivity] = useState(false)
  const [read, setRead] = useState('')
  const [error, setError] = useState('')

  const trigger = useRef<HTMLElement | null>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const pa = useRef<HTMLDivElement>(null)
  const [jump, setJump] = useState(0)
  const first = s.tasks[0]
  const empty = s.scene === 'S02'
  const pending = first?.status === 'waiting_approval' || s.pending || s.lost
  const stamp = first?.seq + '-' + s.pending?.id + '-' + s.lost
  const allowed =
    page === 'work'
      ? s.tasks
      : s.tasks.filter(
          (t) =>
            t.expertId === 'e1' && (page === 'experts' || t.projectId === 'p1'),
        )
  const layout = (m: Mode) => {
    sessionStorage.astralLayout = m
    setMode(m)
    setSide('')
  }
  const open = (target: string, detail = false) => {
    if (!side) trigger.current = document.activeElement as HTMLElement
    setActivity(detail)
    setSide(target)
  }
  function close() {
    setSide('')
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  function go(next: Page) {
    setSide('')
    setPage(next)
  }
  function back() {
    if (mode === '桌面') layout('手机')
    go('pa')
    setJump((v) => v + 1)
  }
  useLayoutEffect(() => {
    pa.current?.toggleAttribute('inert', !!side)
    if (side) closeButton.current?.focus({ preventScroll: true })
  }, [side])
  useLayoutEffect(() => {
    if (jump) document.querySelector<HTMLElement>('#receipt')?.focus()
  }, [jump])
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && side) close()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [side])
  const toggle = (target: string) => {
    if (mode === '桌面') return
    if (side === target) close()
    else open(target)
  }
  const swipe = useEdgeSwipe({
    side,
    onSwipeRightFromLeftEdge: () => (side === 'right' ? close() : open('left')),
    onSwipeLeftFromRightEdge: () => (side === 'left' ? close() : open('right')),
    onToggleLeftShortcut: () => toggle('left'),
    onToggleRightShortcut: () => toggle('right'),
  })
  function start() {
    if (empty) {
      setError('尚未连接电脑，仍可继续对话。')
      return
    }
    setPreview(true)
  }
  const [request, setRequest] = useState(intent)
  function prepare() {
    setRequest(input.trim() || intent)
    start()
  }
  const send = (text: string) => {
    if (!first && /委派|请.*整理/.test(text)) {
      setRequest(text)
      start()
      return
    }
    update((m) => {
      m.messages.pa.push(
        message(text, 'user'),
        message(
          text.includes('明天')
            ? '明天可以先核对资料来源，再安排讨论。'
            : '收到，已记在本次演示对话中。',
        ),
      )
    })
    if (input.trim() === text) edit('')
  }
  return (
    <div className="app">
      <div className="bar">
        <div className="brand">
          <PanelsTopLeft />
          星屿 <small>双端演示</small>
        </div>
        <div className="switch">
          {(Object.keys(modes) as Mode[]).map((m) => {
            const Icon = modes[m]
            return (
              <button
                key={m}
                aria-pressed={mode === m}
                onClick={() => layout(m)}
              >
                <Icon />
                {m}
              </button>
            )
          })}
        </div>
        <div className="tools">
          <select
            aria-label="合成场景"
            value={s.scene}
            onChange={(e) => reset(e.target.value as Scene)}
          >
            {Object.entries(scenes).map(([id, name]) => (
              <option key={id} value={id}>
                {id}　{name}
              </option>
            ))}
          </select>
          <button
            aria-label="重置场景"
            title="重置两窗合成数据"
            onClick={() => reset(s.scene)}
          >
            <RotateCcw />
          </button>
        </div>
      </div>
      <div className="panes" data-mode={mode}>
        <div className="phone" {...swipe}>
          <div className="column" ref={pa}>
            <header>
              <button aria-label="导航" onClick={() => open('left')}>
                <Menu />
              </button>
              <div className="brand">
                <PaParticles />
                <div>
                  {pages[page]}
                  <small>{empty ? '未连接设备' : '模拟设备 · 已连接'}</small>
                </div>
              </div>
              <button aria-label="通知台" onClick={() => open('right')}>
                <Bell />
              </button>
            </header>
            <div className="column" hidden={page !== 'pa'}>
              <MobilePaView
                messages={s.messages.pa}
                draft={preview && !first ? draft : null}
                input={input}
                setInput={edit}
                onSendMessage={send}
                request={request}
                receipt={
                  first ? (
                    <div id="receipt" tabIndex={-1} className="paper">
                      {s.lost ? '委派回执待核对' : '已交给资料研究员'}{' '}
                      <button onClick={() => open('right', true)}>
                        查看任务 <ChevronRight />
                      </button>
                    </div>
                  ) : null
                }
                canDelegate={!first && !preview}
                onDelegate={prepare}
                onConfirmDelegation={() => {
                  delegate(request)
                  setPreview(false)
                  if (input === request) edit('')
                }}
                onRejectDelegation={() => {
                  edit(request)
                  setPreview(false)
                }}
              >
                {empty && (
                  <div className="empty">
                    <h2>从第一条消息开始</h2>
                    <p>暂无任务或已连接设备</p>
                  </div>
                )}
                {error && <p role="status">{error}</p>}
              </MobilePaView>
            </div>
            {page === 'experts' && (
              <>
                <div className="switch mx-3 my-2">
                  <button
                    aria-pressed={expertChat}
                    onClick={() => setExpertChat(true)}
                  >
                    专家对话
                  </button>
                  <button
                    aria-pressed={!expertChat}
                    onClick={() => setExpertChat(false)}
                  >
                    专家与记忆
                  </button>
                </div>
                {expertChat ? (
                  <Conversation
                    page="experts"
                    viewTask={() => open('right', true)}
                  />
                ) : (
                  <div className="scroll">
                    <Experts />
                  </div>
                )}
              </>
            )}
            {page === 'work' && (
              <div className="scroll">
                <Tasks back={back} />
              </div>
            )}
            {page === 'sharing' && (
              <div className="scroll">
                <Share />
              </div>
            )}
            {(page === 'project' || page === 'single' || page === 'temp') && (
              <Conversation
                key={page}
                page={page}
                viewTask={() => open('right', true)}
              />
            )}
          </div>
          {side && (
            <div
              className="shade"
              onClick={(e) => {
                if (e.target === e.currentTarget) close()
              }}
            >
              <div
                className={'drawer macos-glass ' + side}
                role="dialog"
                aria-label={side === 'left' ? '空间导航' : '任务与通知'}
                aria-modal="true"
                onKeyDown={(e) => {
                  if (e.key !== 'Tab') return
                  const buttons =
                    e.currentTarget.querySelectorAll<HTMLElement>(
                      'button,a,summary',
                    )
                  const last = buttons[buttons.length - 1]
                  if (e.shiftKey && e.target === buttons[0]) {
                    e.preventDefault()
                    last.focus()
                  }
                  if (!e.shiftKey && e.target === last) {
                    e.preventDefault()
                    buttons[0].focus()
                  }
                }}
              >
                <div className="between">
                  <h2>{side === 'left' ? '我的空间' : '消息中心'}</h2>
                  <button
                    ref={closeButton}
                    aria-label="关闭抽屉"
                    onClick={close}
                  >
                    <X />
                  </button>
                </div>
                {side === 'left' ? (
                  <SpaceNav page={page} go={go} mobile />
                ) : (
                  <>
                    <div className="switch">
                      <button
                        aria-pressed={!activity}
                        onClick={() => setActivity(false)}
                      >
                        通知台
                      </button>
                      <button
                        aria-pressed={activity}
                        onClick={() => setActivity(true)}
                      >
                        活动与连接
                      </button>
                    </div>
                    {activity ? (
                      <>
                        <div className="paper">
                          {empty ? '未连接设备' : '模拟电脑 · 已授权'}
                        </div>
                        {!allowed.length && <p>暂无任务</p>}
                        {!s.lost &&
                          allowed.map((t) => (
                            <TaskCard t={t} key={t.id} back={back} />
                          ))}
                        <Recovery />
                      </>
                    ) : pending && stamp !== read ? (
                      <div className="sheet macos-card">
                        <h3>
                          {s.lost || s.pending
                            ? '有回执待核对'
                            : '有审批待处理'}
                        </h3>
                        <button onClick={() => setActivity(true)}>查看</button>
                        <button onClick={() => setRead(stamp)}>清除通知</button>
                      </div>
                    ) : (
                      <div className="sheet macos-card">
                        <p>暂无待处理通知</p>
                        <button onClick={() => setActivity(true)}>
                          查看任务 <ChevronRight />
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
        <Desktop />
      </div>
    </div>
  )
}
export default function App() {
  const s = useModel()
  const [hash, set] = useState(location.hash)
  useEffect(() => {
    const sync = () => set(location.hash)
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])
  return hash.startsWith('#share=') ? (
    <Viewer id={hash.slice(7)} />
  ) : (
    <Preview key={s.epoch} />
  )
}
