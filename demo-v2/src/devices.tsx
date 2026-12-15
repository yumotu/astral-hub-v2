import { PageAgent } from './PageAgent'
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Link2,
  Monitor,
  Orbit,
  Power,
  ShieldCheck,
  Smartphone,
  Unlink,
} from 'lucide-react'
import './devices.css'

const query = new URLSearchParams(location.search)
const phone = query.get('view') !== 'desktop'
const role = phone ? 'android' : 'desktop'
const devices = { mac: 'Mac', win: 'Windows' }
type Device = keyof typeof devices
type Entry = { seq: number; at: number; detail: string }
type Job = {
  id: string
  grant: string
  kind: string
  state: string
  text: string
  until: number
  updated: number
}
type View = {
  device: Device
  owner: string
  project: string
  workspace: string
  thread?: string
  power: boolean
  seen: number
  online: boolean
  available: boolean
  readonly: boolean
  seq: number
  now: number
  ack: number
  notes: number
  saved?: { id: string; at: number; reply: string }[]
  ticket?: { id: string; code: string; until: number }
  grant?: { id: string; until: number; readonly: boolean; copy: boolean }
  messages?: {
    id: string
    actor: string
    text: string
    reply: string
    at: number
  }[]
  copies?: {
    id: string
    op: string
    summary: string
    source: string
    at: number
  }[]
  current?: string
  jobs?: Job[]
  pendingJob?: Job
  events?: Entry[]
  mode?: string
}
const states: Record<string, string> = {
  waiting: '等待审批',
  queued: '等待设备执行',
  dispatching: '设备已领取',
  unknown: '待核对',
  expired: '已失效，未执行',
  rejected: '已拒绝',
  done: '设备已确认',
  cancelled: '已撤回',
  aborted: '原设备确认未执行',
  applied_interrupted: '命令已执行，轮次中断',
  audited_applied: '原端人工确认已执行',
  audited_absent: '原端人工确认未执行',
}
const time = (n: number) =>
  n ? new Date(n * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '暂无'
const id = () => crypto.randomUUID()
const url = (d: Device, mobile: boolean) =>
  '?device=' + d + '&view=' + (mobile ? 'android' : 'desktop')

function Workbench({ device }: { device: Device }) {
  const path = '/api/' + role + '/' + device
  const [view, setView] = useState<View>()
  const cursor = useRef<View>()
  const highWater = useRef<{ seq: number; now: number }>({ seq: 0, now: 0 })
  const generation = useRef(0)
  const [lost, disconnect] = useState(false)
  const [busy, hold] = useState(false)
  const [error, report] = useState('')
  const [text, write] = useState('')
  const [preview, show] = useState('')
  const [copy, allow] = useState(false)
  const [ask, confirm] = useState(false)
  const [audit, setAudit] = useState('')
  const linkKey = 'p3.link.' + path
  // A reopened controller may recover its own pairing. An existing tab
  // must never follow a later pairing from another tab during a refresh.
  const link = useRef(
    phone
      ? (sessionStorage.getItem(linkKey) ?? localStorage.getItem(linkKey) ?? '')
      : '',
  )
  const pendingKey = 'p3.pending.' + path
  const [pending, mark] = useState(sessionStorage.getItem(pendingKey) || '')
  const list = useRef<HTMLDivElement>(null)
  const name = devices[device]
  function remember(op: string) {
    if (op) {
      sessionStorage.setItem(pendingKey, op)
      sessionStorage.setItem(
        pendingKey + '.scope',
        phone ? (view?.grant?.id ?? '') : (view?.thread ?? ''),
      )
    } else {
      sessionStorage.removeItem(pendingKey)
      sessionStorage.removeItem(pendingKey + '.scope')
    }
    mark(op)
  }
  async function refresh() {
    if (document.hidden) return
    const g = ++generation.current
    const previous = cursor.current
    const binding = link.current
    try {
      const response = await fetch(path + '?since=' + (previous?.seq ?? 0), {
        headers: {
          'X-P3-Link': binding,
          'X-P3-Pending': sessionStorage.getItem(pendingKey) || '',
        },
        signal: AbortSignal.timeout(3500),
        cache: 'no-store',
      })
      if (!response.ok) throw Error()
      const next: View = await response.json()
      if (g !== generation.current || next.device !== device) return
      if (
        next.seq < highWater.current.seq ||
        (next.seq === highWater.current.seq && next.now < highWater.current.now)
      )
        return
      if (phone && next.available && (!binding || next.grant?.id !== binding))
        throw Error()
      if (next.mode === 'delta') {
        const events = next.events || []
        if (
          !previous ||
          events.some((e, i) => e.seq !== previous.seq + i + 1) ||
          previous.seq + events.length !== next.seq
        ) {
          cursor.current = undefined
          throw Error()
        }
        next.events = [...(previous.events || []), ...events].slice(-16)
      }
      highWater.current = { seq: next.seq, now: next.now }
      if (phone && binding && !next.available && !next.ticket) {
        link.current = ''
        sessionStorage.setItem(linkKey, '')
        if (localStorage.getItem(linkKey) === binding)
          localStorage.removeItem(linkKey)
      }
      cursor.current = next
      setView(next)
      disconnect(false)
      const op = sessionStorage.getItem(pendingKey)
      if (
        op &&
        next.available &&
        sessionStorage.getItem(pendingKey + '.scope') !==
          (phone ? next.grant?.id : next.thread)
      ) {
        remember('')
        report('连接已变更，旧操作请到原端核对。')
        return
      }
      const matched =
        next.pendingJob?.id === op
          ? next.pendingJob
          : next.jobs?.find((j) => j.id === op)
      if (op && (matched || next.copies?.some((c) => c.op === op))) {
        remember('')
        if (matched?.kind === 'send')
          write((current) => (current.trim() === matched.text ? '' : current))
        report('')
      }
    } catch {
      if (g === generation.current) disconnect(true)
    }
  }
  useEffect(() => {
    if (phone) sessionStorage.setItem(linkKey, link.current)
    let running = false
    function tick() {
      if (!running) {
        running = true
        refresh().finally(() => {
          running = false
        })
      }
    }
    function recheck() {
      ++generation.current
      cursor.current = undefined
      setView(undefined)
      disconnect(true)
      show('')
      confirm(false)
      setAudit('')
      if (!document.hidden) void refresh()
    }
    tick()
    const timer = setInterval(tick, 650)
    document.addEventListener('visibilitychange', recheck)
    window.addEventListener('pageshow', recheck)
    return () => {
      clearInterval(timer)
      ++generation.current
      document.removeEventListener('visibilitychange', recheck)
      window.removeEventListener('pageshow', recheck)
    }
  }, [])
  useEffect(() => {
    list.current?.scrollTo(0, list.current.scrollHeight)
  }, [view?.messages?.length, view?.current, view?.jobs?.slice(-1)[0]?.state])
  useEffect(() => {
    write('')
    show('')
    confirm(false)
  }, [view?.grant?.id])
  useEffect(() => {
    allow(false)
  }, [view?.ticket?.id])
  const grant = view?.grant
  const latest = view?.jobs?.slice(-1)[0]
  const job = view?.jobs?.find((j) => j.id === view.current)
  const locked = lost || busy || !view?.online
  const canSend =
    !locked && !view?.current && !pending && (!phone || !grant?.readonly)
  const allowed = !!view?.available && (!phone || !lost)
  const code = view?.ticket
  const summary = view?.messages?.[0]?.reply
  async function action(kind: string, data: Record<string, unknown> = {}) {
    if (!view || busy || lost) return
    hold(true)
    report('')
    const op = String(data.op ?? id())
    const tracks = ['send', 'copy', 'note'].includes(kind)
    if (tracks) remember(op)
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(4500),
        body: JSON.stringify({
          action: kind,
          workspace: view.workspace,
          thread: view.thread,
          grant: grant?.id,
          ticket: code?.id,
          after: view.messages?.slice(-1)[0]?.id,
          op,
          ...data,
        }),
      })
      // A timeout or transport error can still mean the operation was admitted.
      const denied = [400, 403, 409].includes(response.status)
      if (tracks && denied) remember('')
      const result = denied
        ? await response.json().catch(() => ({}))
        : await response.json()
      if (!response.ok) {
        report(
          result.error ||
            (denied ? '操作未受理' : '未确认受理结果，请核对原操作。'),
        )
      } else {
        if (phone && kind === 'pair') {
          if (!result.link) throw Error()
          link.current = result.link
          sessionStorage.setItem(linkKey, result.link)
          localStorage.setItem(linkKey, result.link)
          cursor.current = undefined
        }
        if (kind === 'query' && result.state === 'unknown') {
          if (phone) report('暂无设备回执，请在原端核对。')
          else setAudit(op)
        }
        if (kind === 'resolve_unknown') setAudit('')
        if (kind === 'locate') {
          remember('')
          report(
            result.state === 'absent'
              ? '原请求未受理，已封存。可重新发送。'
              : '原操作 · ' + states[result.state],
          )
        }
        show('')
        confirm(false)
      }
    } catch {
      report('未收到回执，请核对原操作。不会自动重发。')
    } finally {
      await refresh()
      hold(false)
    }
  }
  const subtitle = lost
    ? '中转未连接'
    : !view
      ? '正在核对'
      : view.online
        ? '设备在线'
        : '设备离线'
  return (
    <div className="desk">
      <header>
        <div className="brand">
          <Orbit size={21} />
          星屿 <span>工作台</span>
        </div>
        <nav aria-label="仿真端">
          <a href={url(device, true)} aria-current={phone}>
            手机
          </a>
          <a href={url(device, false)} aria-current={!phone}>
            桌面
          </a>
        </nav>
        <PageAgent scope={role + device} />
      </header>
      <div className="layout">
        <aside>
          <h2>设备接续</h2>
          <div className="devices">
            {(Object.keys(devices) as Device[]).map((d) => (
              <a key={d} href={url(d, phone)} aria-current={d === device}>
                <Monitor size={17} />
                {devices[d]}
                {d === device && <Check size={15} />}
              </a>
            ))}
          </div>
          <div className="hint">
            本机模拟 Android 控制端与两台电脑。只输入合成内容。
          </div>
          <a
            className="jump"
            href={url(device, !phone)}
            target="_blank"
            rel="noreferrer"
          >
            打开{phone ? '桌面' : '手机'}端 <ArrowUpRight size={15} />
          </a>
        </aside>
        <main>
          <div className="head">
            <div>
              <h1>
                {name} <span> / </span> 交互研究
              </h1>
              <p>
                <i className={view?.online && !lost ? 'on' : ''} />
                {subtitle} · {view?.workspace}{' '}
                {grant && (grant.readonly ? ' · 手机只读' : ' · 手机可控制')}
              </p>
            </div>
            {!phone && view && (
              <button
                className="soft"
                disabled={busy || lost}
                onClick={() => action('power', { on: !view.power })}
              >
                <Power size={14} />
                {view.power ? '模拟断电' : '模拟开机'}
              </button>
            )}
            {phone && grant && (
              <button
                className="soft"
                disabled={lost || busy}
                onClick={() => confirm(true)}
              >
                <Unlink size={14} />
                解除配对
              </button>
            )}
          </div>
          {error && <div role="alert">{error}</div>}
          {lost && (
            <div role="status">中转未连接，暂停操作，恢复后先核对记录。</div>
          )}
          {view && !view.online && (
            <div role="status">
              最后在线 {time(view.seen)} · 保留原设备，不自动迁移
            </div>
          )}
          {code && (
            <section className="card">
              <h3>
                <Link2 size={16} />
                核对配对码 <b>{code.code}</b>
              </h3>
              <p>
                Android · 合成 A → {name} / {view.workspace} ·{' '}
                {time(code.until)} 前确认
              </p>
              {phone ? (
                <a
                  className="jump"
                  href={url(device, false)}
                  target="_blank"
                  rel="noreferrer"
                >
                  在桌面端确认 <ArrowUpRight size={14} />
                </a>
              ) : (
                <>
                  <p>
                    配对 15 分钟。控制权限包含续写、撤回排队操作和审批合成记录。
                  </p>
                  <label>
                    <input
                      type="checkbox"
                      checked={copy}
                      onChange={(e) => allow(e.target.checked)}
                    />{' '}
                    另允许交接首条回复摘要
                  </label>
                  <div className="row">
                    <button
                      disabled={locked || view.readonly}
                      onClick={() =>
                        action('confirm', { readonly: false, allowCopy: copy })
                      }
                    >
                      确认配对
                    </button>
                    <button
                      className="soft"
                      disabled={locked}
                      onClick={() =>
                        action('confirm', { readonly: true, allowCopy: copy })
                      }
                    >
                      仅允许读取
                    </button>
                  </div>
                </>
              )}
            </section>
          )}
          {grant && ask && (
            <section className="card">
              <h3>解除与 {name} 的配对？</h3>
              <p>未发出的手机操作作废，已发出的结果需在原端核对。</p>
              <div className="row">
                <button
                  disabled={lost || busy}
                  onClick={() => action('revoke')}
                >
                  确认解除
                </button>
                <button className="soft" onClick={() => confirm(false)}>
                  返回
                </button>
              </div>
            </section>
          )}
          {!phone && view && (
            <div className="bar">
              {grant ? (
                <>
                  <span>已配对 · {time(grant.until)} 到期</span>
                  <button className="soft" onClick={() => confirm(true)}>
                    解除配对
                  </button>
                </>
              ) : (
                !code && (
                  <a
                    className="jump"
                    href={url(device, true)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    从手机发起配对 <ArrowUpRight size={14} />
                  </a>
                )
              )}
              <button
                className="soft"
                disabled={locked}
                onClick={() => action('restrict', { readonly: !view.readonly })}
              >
                {view.readonly ? '允许重新配对控制' : '降为只读'}
              </button>
            </div>
          )}
          {view && !view.available && !code && phone && !lost && (
            <div className="empty">
              <div className="glyph">
                <Smartphone />
                <span>·····</span>
                <Monitor />
              </div>
              <h2>继续 {name} 上的对话</h2>
              <p>
                在桌面核对配对码后，即可查看
                <br />
                「交互研究」的已有会话。
              </p>
              <button disabled={locked} onClick={() => action('pair')}>
                <Link2 size={16} />
                发起配对
              </button>
            </div>
          )}
          {allowed && view && (
            <>
              <div className="bar identity">
                <span>原会话 · {view.thread?.slice(0, 10)}</span>
                {view.notes ? (
                  <details>
                    <summary>合成记录 {view.notes} 条</summary>
                    {view.saved?.map((n) => (
                      <p key={n.id}>
                        {n.reply} · {time(n.at)} · {n.id.slice(0, 8)}
                      </p>
                    ))}
                  </details>
                ) : (
                  <span>合成记录 0 条</span>
                )}
                {phone && grant?.copy && (
                  <button
                    className="soft"
                    disabled={locked}
                    onClick={() => show(grant.id)}
                  >
                    <Copy size={14} />
                    交接预览
                  </button>
                )}
              </div>
              {preview && preview === grant?.id && (
                <section className="card">
                  <h3>创建独立交接副本</h3>
                  <p>仅复制以下摘要，原会话不会续写。</p>
                  <blockquote>{summary}</blockquote>
                  <div className="row">
                    <button
                      disabled={locked || !!pending}
                      onClick={() => action('copy', { summary })}
                    >
                      确认创建副本
                    </button>
                    <button className="soft" onClick={() => show('')}>
                      返回
                    </button>
                  </div>
                </section>
              )}
              {view.copies?.map((c) => (
                <details className="copy" key={c.id}>
                  <summary>
                    交接副本 · {c.id.slice(0, 8)} · {time(c.at)}
                  </summary>
                  <p>{c.summary}</p>
                  <p>
                    副本 {c.id}
                    <br />
                    来源 {c.source}
                  </p>
                  <a href="#original">查看原会话</a>
                </details>
              ))}
              <div className="flow" id="original" ref={list}>
                {view.messages?.map((m) => (
                  <article key={m.id}>
                    <small>
                      {m.actor === 'desktop' ? name : 'Android'} · {time(m.at)}
                    </small>
                    <div className="bubble">{m.text}</div>
                    <div className="reply">
                      <Orbit size={16} />
                      <span>{m.reply}</span>
                    </div>
                  </article>
                ))}
              </div>
              {job?.state === 'waiting' && (
                <section className="card">
                  <h3>
                    <ShieldCheck size={17} />
                    等待手机审批
                  </h3>
                  <p>
                    {name} / {view.workspace} · {job.text}一条 ·{' '}
                    {time(job.until)} 到期
                  </p>
                  {phone && job.grant === grant?.id && (
                    <div className="row">
                      <button
                        disabled={locked}
                        onClick={() => action('approve', { op: job.id })}
                      >
                        仅批准一次
                      </button>
                      <button
                        disabled={locked}
                        className="soft"
                        onClick={() => action('reject', { op: job.id })}
                      >
                        拒绝
                      </button>
                    </div>
                  )}
                </section>
              )}
              {pending && (
                <div role="status">
                  待核对 · {pending.slice(0, 8)}{' '}
                  <button
                    className="soft"
                    disabled={locked}
                    onClick={() => action('locate', { op: pending })}
                  >
                    查询回执
                  </button>
                </div>
              )}
              {latest && (
                <div className="bar receipt" aria-live="polite">
                  <span>
                    {states[latest.state]} · {latest.id.slice(0, 8)} ·{' '}
                    {time(latest.updated)}
                  </span>
                  {job?.state === 'unknown' &&
                    (!phone || job.grant === grant?.id) && (
                      <button
                        disabled={locked}
                        onClick={() => action('query', { op: job.id })}
                      >
                        核对原操作
                      </button>
                    )}
                  {job?.state === 'queued' &&
                    phone &&
                    job.grant === grant?.id && (
                      <button
                        className="soft"
                        disabled={locked}
                        onClick={() => action('interrupt', { op: job.id })}
                      >
                        撤回排队
                      </button>
                    )}
                </div>
              )}
              {!phone && job?.state === 'unknown' && audit === job.id && (
                <section className="card">
                  <h3>核对原设备记录</h3>
                  <p>
                    {job.text} · {job.id}
                  </p>
                  <p>
                    请先核实执行结果。确认后将释放队列，不会重发或补写正文。
                  </p>
                  <div className="row">
                    <button
                      disabled={locked}
                      onClick={() =>
                        action('resolve_unknown', {
                          op: job.id,
                          outcome: 'audited_applied',
                        })
                      }
                    >
                      确认已执行
                    </button>
                    <button
                      className="soft"
                      disabled={locked}
                      onClick={() =>
                        action('resolve_unknown', {
                          op: job.id,
                          outcome: 'audited_absent',
                        })
                      }
                    >
                      确认未执行
                    </button>
                    <button className="soft" onClick={() => setAudit('')}>
                      继续等待
                    </button>
                  </div>
                </section>
              )}
              {phone && grant?.readonly ? (
                <div className="bar">
                  仅可读取。恢复控制需在桌面解除后重新配对。
                </div>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (canSend && text.trim())
                      void action('send', { text: text.trim() })
                  }}
                >
                  <div className="compose">
                    <input
                      maxLength={300}
                      aria-label="续写消息"
                      placeholder="在原会话继续…"
                      value={text}
                      onChange={(e) => write(e.target.value)}
                    />
                    <button
                      aria-label="发送消息"
                      disabled={!canSend || !text.trim()}
                    >
                      <ArrowUp size={18} />
                    </button>
                  </div>
                  {phone && (
                    <button
                      type="button"
                      disabled={!canSend}
                      className="plain"
                      onClick={() => action('note', { text: '保存合成摘要' })}
                    >
                      <ShieldCheck size={15} />
                      请求保存摘要
                    </button>
                  )}
                </form>
              )}
            </>
          )}
        </main>
        {allowed && view && (
          <details className="log" open={innerWidth > 1000}>
            <summary>
              活动与连接 <ChevronDown size={15} />
            </summary>
            <p>
              设备序号 {view.seq} · 手机已确认 {view.ack}
            </p>
            {grant && (
              <p>
                配对至 {time(grant.until)} ·{' '}
                {grant.copy ? '允许交接摘要' : '不可交接'}
              </p>
            )}
            <ol>
              {view.events
                ?.slice()
                .reverse()
                .map((e) => (
                  <li key={e.seq}>
                    {e.detail}
                    <small>
                      {time(e.at)} · #{e.seq}
                    </small>
                  </li>
                ))}
            </ol>
            <p>
              原会话 ID
              <br />
              {view.thread}
            </p>
            {latest && (
              <p>
                操作编号
                <br />
                {latest.id}
              </p>
            )}
          </details>
        )}
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <Workbench device={query.get('device') === 'win' ? 'win' : 'mac'} />,
)
