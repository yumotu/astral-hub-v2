import { useLayoutEffect, useRef, useState } from 'react'
import {
  Clock3,
  History,
  LockKeyhole,
  RefreshCw,
  SquareTerminal,
} from 'lucide-react'
import { api, channel, id, Refused, useRead, type State } from './localApi'
import type { FileSpace } from './FilePanel'
import './terminal.css'

export type TerminalCatalog = {
  counts: Record<string, number>
  recipes: Record<string, string>
  lines: number
  wait: number
  limit: number
}
const phases = {
  pending: '待审批',
  approved: '已批准 · 待启动',
  rejected: '已拒绝',
  cancelled: '已撤销',
  conflict: '版本冲突',
  expired: '审批过期',
  sent: '已交接',
  running: '运行中',
  unknown: '等待超时 · 待核对',
  unavailable: '启动失败',
  done: '已完成',
  failed: '检查失败',
  timeout: '超时已终止',
}
type Job = {
  id: string
  proof: string
  name: string
  sha: string
  recipe: string
  label: string
  created: number
  expires: number
  state: keyof typeof phases
  approved?: number
  sent?: number
  run?: string
  limit: number
  lines: number
  report?: {
    lines?: [string, string][]
    dropped?: number
    started?: number
    finished?: number
    exit?: number
    stopped?: boolean
  }
}
type Snapshot = {
  revision: number
  enabled: boolean
  jobs: Job[]
  missing?: boolean
  inputs: { name: string; version: string }[]
  receipts: Record<string, string>
}
function time(t: number) {
  return new Date(t * 1000).toLocaleTimeString('zh-CN', { hour12: false })
}
type Props = {
  data: State
  initial: string
  online: boolean
  files: (key: string) => void
}
export function TerminalPanel({ data, initial, online, files }: Props) {
  const catalog = data.terminal!
  const spaces = data.fileSpaces!
  const slot = 'terminal-space.' + data.chat
  const [key, pick] = useState(() => initial || sessionStorage.getItem(slot))
  const space = spaces.find((s) => s.id === key) || spaces[0]
  useLayoutEffect(() => {
    sessionStorage.setItem(slot, space.id)
  }, [slot, space.id])
  return (
    <div className="scroll file-panel terminal-panel">
      <div className="file-frame">
        <div className="file-head">
          <div>
            <small>工作台 / {data.projects[space.project].name}</small>
            <h2>终端作业</h2>
          </div>
          <select
            aria-label="终端工作区"
            value={space.id}
            onChange={(e) => pick(e.target.value)}
          >
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {s.device} / {s.workspace} · {s.folder}
                {catalog.counts[s.id]
                  ? ' · ' + catalog.counts[s.id] + ' 待处理'
                  : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="file-scope">
          <LockKeyhole />
          <span>
            {space.repo} / {space.branch} · 合成工作区 · 只读快照
          </span>
          <button onClick={() => files(space.id)}>文件与权限</button>
        </div>
        <Queue
          key={[data.chat, space.id, space.revision].join('.')}
          space={space}
          data={data}
          online={online}
        />
      </div>
    </div>
  )
}
function Queue({
  space,
  data,
  online,
}: {
  space: FileSpace
  data: State
  online: boolean
}) {
  const catalog = data.terminal!
  const path = '/api/terminal/' + data.chat + '/' + space.id
  const slot = path + '.' + space.revision
  const [selected, select] = useState(() => {
    const stored = sessionStorage.getItem(slot) || ''
    return /^[a-f0-9]{32}$/.test(stored) ? stored : ''
  })
  const [pending, track] = useState(
    () => sessionStorage.getItem(slot + '.op') || '',
  )
  const [recipe, choose] = useState('stats')
  const [name, pick] = useState('')
  const [busy, hold] = useState(false)
  const [note, warn] = useState('')
  const [checked, mark] = useState('')
  const [jump, focus] = useState(!!selected)
  const pane = useRef<HTMLElement>(null)
  const {
    data: snapshot,
    status,
    refresh,
  } = useRead<Snapshot>(path + (selected ? '/' + selected : ''), true)
  const ready =
    online &&
    snapshot?.enabled &&
    space.enabled &&
    snapshot.revision === space.revision
  const jobs = ready ? snapshot.jobs : []
  const inputs = ready ? snapshot.inputs : []
  const input =
    inputs.find((f) => f.name === name) ||
    inputs.find((f) => f.name.endsWith('.md')) ||
    inputs[0]
  const job = jobs.find((r) => r.id === selected)
  function open(target: string) {
    sessionStorage.setItem(slot, target)
    select(target)
    mark('')
    warn('')
    focus(true)
  }
  function remember(op: string) {
    if (op) sessionStorage.setItem(slot + '.op', op)
    else sessionStorage.removeItem(slot + '.op')
    track(op)
  }
  useLayoutEffect(() => {
    const target = ready && pending && snapshot.receipts[pending]
    if (target && !busy) {
      remember('')
      open(target)
    }
  }, [pending, busy, ready, snapshot])
  useLayoutEffect(() => {
    if (jump && pane.current && job) {
      if (pane.current.closest('.phone') || pane.current.clientWidth < 450)
        pane.current.scrollIntoView({ block: 'start' })
      pane.current.focus({ preventScroll: true })
      focus(false)
    }
  }, [jump, job])
  async function send(action: string) {
    if (!ready || busy || pending) return
    const preview = action === 'preview'
    if (preview ? !input : !job) return
    const op = id()
    const fields: Record<string, string | number> = preview
      ? {
          recipe,
          name: input.name,
          base: input.version,
          revision: space.revision,
        }
      : { request: job!.id, proof: job!.proof }
    hold(true)
    warn('')
    remember(op)
    try {
      const { target } = await api<{ target: string }>(
        '/api/action',
        { action: 'term_' + action, op, space: space.id, ...fields },
        data.chat,
      )
      remember('')
      open(target)
      channel?.postMessage({ kind: 'files', path })
    } catch (e) {
      if (e instanceof Refused) {
        remember('')
        warn(e.message)
      }
    } finally {
      await refresh()
      hold(false)
    }
  }
  const disabled = busy || !!pending
  if (!space.enabled)
    return (
      <div className="sheet file-empty">
        工作区未授权，已隐藏作业与输出。可在「文件与权限」恢复读取。
      </div>
    )
  if (!ready)
    return (
      <div className="sheet file-empty" role="status">
        {!online || status.includes('未连接')
          ? '连接已中断，重连后只核对原作业，不会再次启动。'
          : status === '分享不可用'
            ? '原作业不可用，请核对授权。'
            : '正在核对原作业…'}
      </div>
    )
  return (
    <>
      {note && (
        <p role="alert" className="file-notice">
          {note}
        </p>
      )}
      {pending && !busy && (
        <div role="status" className="file-notice">
          <span>
            未收到回执 · {pending.slice(0, 8)}
            ，正在按原编号查询。不会自动重发。停止等待后，已发请求仍可能送达。
          </span>
          <button
            data-human-only=""
            onClick={(e) => {
              if (e.isTrusted) remember('')
            }}
          >
            停止等待
          </button>
        </div>
      )}
      {!data.available && (
        <p className="file-notice">执行器不可用，仍可核对原作业。</p>
      )}
      <div className="file-grid">
        <div className="file-catalog">
          <section className="sheet terminal-form">
            <h3>
              <SquareTerminal /> 新作业
            </h3>
            {!input ? (
              <p>
                {snapshot.missing
                  ? '目录不可用，请核对工作区。'
                  : '暂无可用文本，请先在文件页新建。'}
              </p>
            ) : (
              <>
                <label>
                  输入文件
                  <select
                    aria-label="输入文件"
                    value={input.name}
                    disabled={disabled}
                    onChange={(e) => pick(e.target.value)}
                  >
                    {inputs.map((f) => (
                      <option key={f.name}>{f.name}</option>
                    ))}
                  </select>
                </label>
                <label>
                  只读命令
                  <select
                    aria-label="只读命令"
                    value={recipe}
                    disabled={disabled}
                    onChange={(e) => choose(e.target.value)}
                  >
                    {Object.entries(catalog.recipes).map(([k, v]) => (
                      <option value={k} key={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <small>
                  {recipe === 'slow'
                    ? '模拟长时间等待，达到时限后终止。'
                    : recipe === 'outline'
                      ? '逐步检查约 4 秒，没有标题时返回错误。'
                      : '统计行数、字符、字节与 SHA-256。'}
                </small>
                <button
                  className="primary"
                  onClick={() => void send('preview')}
                  disabled={disabled}
                >
                  预览作业
                </button>
              </>
            )}
          </section>
          <section className="sheet">
            <h3>
              <History /> 作业记录 <small>{jobs.length}</small>
            </h3>
            {!jobs.length && <p>暂无作业</p>}
            <div className="file-history">
              {jobs.map((r) => (
                <button
                  className="file-row"
                  key={r.id}
                  disabled={busy}
                  aria-pressed={selected === r.id}
                  onClick={() => open(r.id)}
                >
                  <span>
                    {r.label}
                    <small>
                      {time(r.created)} · {r.id.slice(0, 8)}
                    </small>
                  </span>
                  <small>{phases[r.state]}</small>
                </button>
              ))}
            </div>
          </section>
        </div>
        <section className="sheet file-main" ref={pane} tabIndex={-1}>
          {job ? (
            <Detail
              job={job}
              space={space}
              disabled={disabled}
              available={data.available}
              send={send}
              checked={checked === job.id}
              check={async () => {
                const current = await refresh()
                if (
                  current &&
                  current.revision === space.revision &&
                  current.enabled
                )
                  mark(job.id)
              }}
            />
          ) : (
            <div className="terminal-empty">
              <SquareTerminal />
              <h3>{jobs.length ? '选择一条记录查看输出' : '从预览开始'}</h3>
              <p>仅运行内置命令。每份快照需单独审批，批准后再确认启动。</p>
              <small>
                等待 {catalog.wait} 秒后转为待核对 · 执行上限 {catalog.limit} 秒
                · 保留前 {catalog.lines} 行
              </small>
            </div>
          )}
        </section>
      </div>
    </>
  )
}
function Detail({
  job: r,
  space,
  disabled,
  available,
  send,
  check,
  checked,
}: {
  job: Job
  space: FileSpace
  disabled: boolean
  available: boolean
  send: (kind: string) => Promise<void>
  check: () => Promise<void>
  checked: boolean
}) {
  const report = r.report
  const open = r.state === 'pending' || r.state === 'approved'
  return (
    <div className="file-review terminal-detail">
      <div className="between">
        <h3>
          <SquareTerminal />
          {r.label}
        </h3>
        <div className="terminal-check">
          <span role="status" data-phase={r.state}>
            {phases[r.state]}
          </span>
          <button onClick={() => void check()} disabled={disabled}>
            <RefreshCw />
            回查输出
          </button>
        </div>
      </div>
      <div className="terminal-meta">
        <small>工作目录</small>
        <span>
          {space.device} / {space.workspace} · {space.repo} / {space.branch}
        </span>
        <small>输入快照</small>
        <span>
          {r.name} · {r.sha.slice(0, 12)}
        </span>
        <small>作业编号</small>
        <code>{r.id}</code>
        {r.run && (
          <>
            <small>运行编号</small>
            <code>{r.run}</code>
          </>
        )}
      </div>
      {checked && (
        <small role="status">已核对原作业 · {r.id.slice(0, 8)}</small>
      )}
      <div className="terminal-output" aria-label="终端输出">
        <div>
          <b>$</b> astral-notes {r.recipe} · {r.name}
        </div>
        {report?.lines?.map(([stream, line], i) => (
          <div key={i} data-stream={stream}>
            <b>{String(i + 1).padStart(2, '0')}</b>{' '}
            {stream === 'stderr' ? 'stderr · ' : ''}
            {line}
          </div>
        ))}
        {!!report?.dropped && (
          <div>其余 {report.dropped} 行超出范围，未保留。</div>
        )}
        {report?.exit !== undefined ? (
          <div className="terminal-exit">
            {'退出码 ' + report.exit + ' · ' + time(report.finished!)}
          </div>
        ) : (
          <div className="terminal-exit">
            {r.state === 'unavailable' || !r.sent
              ? '未启动'
              : !report
                ? '正在读取输出…'
                : '尚无退出回执'}
          </div>
        )}
      </div>
      {r.state === 'unknown' && (
        <p className="file-notice">
          等待超时，退出结果未知。继续查询原运行，不重复启动。
        </p>
      )}
      {r.state === 'timeout' && (
        <p className="file-notice">
          已达到 {r.limit} 秒执行上限，已确认进程退出。保留终止前的输出。
        </p>
      )}
      {r.state === 'conflict' && (
        <p className="file-notice">输入或目录已变化，请重新预览。</p>
      )}
      <small className="terminal-time">
        <Clock3 /> {time(r.created)} 预览
        {r.approved ? ' · ' + time(r.approved) + ' 批准' : ''}
        {r.sent ? ' · ' + time(r.sent) + ' 交接' : ''}
        {open ? ' · ' + time(r.expires) + ' 过期' : ''}
      </small>
      <p>
        仅处理这份快照，最长 {r.limit} 秒。保留标准输出与错误输出共前 {r.lines}{' '}
        行。
      </p>
      <div className="file-actions">
        {open && (
          <div data-human-only="" className="file-actions">
            <button
              disabled={disabled}
              onClick={(e) => {
                if (e.isTrusted)
                  void send(r.state === 'pending' ? 'reject' : 'cancel')
              }}
            >
              {r.state === 'pending' ? '拒绝作业' : '撤销审批'}
            </button>
            {r.state === 'pending' ? (
              <button
                key="approve"
                className="primary"
                disabled={disabled || !available}
                onClick={(e) => {
                  if (e.isTrusted) void send('approve')
                }}
              >
                批准一次
              </button>
            ) : (
              <button
                key="start"
                className="primary"
                disabled={disabled || !available}
                onClick={(e) => {
                  if (e.isTrusted) void send('start')
                }}
              >
                确认启动
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
