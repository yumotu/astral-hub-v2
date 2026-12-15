import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Activity,
  Server,
  RefreshCw,
  History,
  ShieldCheck,
  CheckCircle2,
} from 'lucide-react'
import { api, channel, id, Refused, useRead, type State } from './localApi'
import type { FileSpace } from './FilePanel'
import './runtime.css'

type Target = {
  kind: 'process' | 'service'
  label: string
  pid?: number
  started?: number
  instance?: string
  running: boolean
  verified: boolean
  base: string
  exit?: number
  count?: number
}
const phases = {
  pending: '待审批',
  approved: '已批准 · 待执行',
  rejected: '已拒绝',
  cancelled: '已撤销',
  expired: '审批已过期',
  conflict: '目标已变化',
  unavailable: '未能启动',
  unknown: '结果待核对',
  done: '已核实',
}
type Review = {
  id: string
  proof: string
  before: Target
  mode: 'start' | 'stop'
  state: keyof typeof phases
  after?: Target
  expires: number
  checked?: number
}
type View = {
  enabled: boolean
  revision: number
  targets: Target[]
  requests: Review[]
  receipts: Record<string, string>
}
const actionName = (t: Target, stop = t.running) =>
  (stop ? (t.kind === 'process' ? '结束' : '停止') : '启动') + t.label
const stamp = (value: number) =>
  new Date(value * 1000).toLocaleTimeString('zh-CN', { hour12: false })
function identity(t: Target) {
  return t.instance && t.started
    ? 'PID ' +
        t.pid +
        ' · ' +
        stamp(t.started) +
        ' 启动 · 实例 ' +
        t.instance.slice(0, 8)
    : '尚无运行实例'
}
function status(t: Target) {
  if (!t.verified) return '回查超时'
  if (t.running) return t.kind === 'service' ? '服务正常' : '巡检中'
  return t.instance ? '已退出' : '未启动'
}
function detail(t: Target) {
  if (!t.verified) return '暂时无法核实状态，请先回查。'
  if (!t.running)
    return t.instance
      ? '退出码 ' + t.exit
      : t.kind === 'process'
        ? '每秒校验一次合成样本，90 次后退出。'
        : '为合成笔记建立内存索引，仅在本机运行。'
  return t.kind === 'process'
    ? '已巡检 ' + t.count + ' / 90 次'
    : '已索引 ' + t.count + ' 份合成笔记'
}
export function WorkspaceRuntime({
  space,
  data,
  online,
  close,
}: {
  space: FileSpace
  data: State
  online: boolean
  close: () => void
}) {
  const path = '/api/runtime/' + data.chat + '/' + space.id
  const slot = path + '.' + space.revision
  const { data: view, status: connection, refresh } = useRead<View>(path, true)
  const ready =
    online && space.enabled && view?.enabled && view.revision === space.revision
  const [selected, select] = useState(() => sessionStorage.getItem(slot) || '')
  const [waiting, track] = useState(
    () => sessionStorage.getItem(slot + '.op') || '',
  )
  const [busy, hold] = useState(false)
  const [message, warn] = useState('')
  const [jump, point] = useState(false)
  const card = useRef<HTMLElement>(null)
  const review = ready
    ? selected
      ? view.requests.find((r) => r.id === selected)
      : view.requests[0]
    : undefined
  // New requests from the other window must not switch the current approval.
  useLayoutEffect(() => {
    if (review && !selected) {
      sessionStorage.setItem(slot, review.id)
      select(review.id)
    }
  }, [selected, review, slot])
  const blocked = !!waiting || busy
  function remember(op: string) {
    if (op) sessionStorage.setItem(slot + '.op', op)
    else sessionStorage.removeItem(slot + '.op')
    track(op)
  }
  function choose(key: string) {
    sessionStorage.setItem(slot, key)
    select(key)
    point(true)
    warn('')
  }
  useLayoutEffect(() => {
    if (!ready || busy || !waiting) return
    const key = view.receipts[waiting]
    if (key) {
      remember('')
      choose(key)
    }
  }, [ready, view, busy, waiting])
  useLayoutEffect(() => {
    if (jump && review && card.current) {
      card.current.focus({ preventScroll: true })
      card.current.scrollIntoView({ block: 'nearest' })
      point(false)
    }
  }, [jump, review])
  async function act(action: string, target?: Target) {
    if (!ready || blocked || (!target && !review)) return
    const op = id()
    hold(true)
    warn('')
    remember(op)
    try {
      const fields: Record<string, string | number> = target
        ? {
            revision: view.revision,
            kind: target.kind,
            mode: target.running ? 'stop' : 'start',
            base: target.base,
          }
        : { request: review!.id, proof: review!.proof }
      const reply = await api<{ target: string }>(
        '/api/action',
        { action: 'runtime_' + action, op, space: space.id, ...fields },
        data.chat,
      )
      remember('')
      choose(reply.target)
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
  return (
    <div className="file-panel runtime-panel">
      <div className="file-head">
        <button className="chip" onClick={close}>
          <ArrowLeft />
          返回工作区
        </button>
        <button onClick={() => void refresh()}>
          <RefreshCw />
          回查状态
        </button>
      </div>
      <div className="runtime-title">
        <h2>进程与服务</h2>
        <span>
          {space.device} / {space.workspace} · {space.repo} / {space.branch}
        </span>
      </div>
      {message && (
        <p role="alert" className="file-notice">
          {message}
        </p>
      )}
      {!ready ? (
        <div className="sheet file-empty">
          {!space.enabled
            ? '工作区未授权，运行记录已隐藏'
            : !online || connection.includes('未连接')
              ? '连接中断，等待回查原操作'
              : connection === '分享不可用'
                ? '工作区不可用，请重新核对授权'
                : '正在核对工作区'}
        </div>
      ) : (
        <>
          {waiting && !busy && (
            <div role="status" className="file-notice">
              未收到回执，正在核对原编号。不会自动重发。
              <button data-human-only="" onClick={() => remember('')}>
                停止等待
              </button>
            </div>
          )}
          <div className="runtime-targets">
            {view.targets.map((t) => (
              <article
                className="sheet"
                key={t.kind}
                data-kind={t.kind}
                data-running={t.running}
              >
                <div className="between">
                  <h3>
                    {t.kind === 'process' ? <Activity /> : <Server />}
                    {t.label}
                  </h3>
                  <span
                    className="runtime-tag"
                    data-live={t.running && t.verified}
                  >
                    {status(t)}
                  </span>
                </div>
                <p>{detail(t)}</p>
                {t.instance && <small>{identity(t)}</small>}
                <button
                  className="chip"
                  disabled={blocked || !t.verified}
                  onClick={() => void act('preview', t)}
                >
                  预览{actionName(t)}
                </button>
              </article>
            ))}
          </div>
          <div className="file-grid">
            <section className="sheet">
              <h3>
                <History />
                操作记录 · {view.requests.length}
              </h3>
              {!view.requests.length ? (
                <p className="runtime-empty">暂无操作记录</p>
              ) : (
                <div className="file-history">
                  {view.requests.map((r) => (
                    <button
                      className="file-row"
                      aria-pressed={review?.id === r.id}
                      key={r.id}
                      onClick={() => choose(r.id)}
                    >
                      <span>
                        {actionName(r.before, r.mode === 'stop')}
                        <small>{r.id.slice(0, 8)}</small>
                      </span>
                      <small>{phases[r.state]}</small>
                    </button>
                  ))}
                </div>
              )}
            </section>
            <section
              className="sheet file-main"
              tabIndex={-1}
              key={review?.id}
              ref={card}
              data-phase={review?.state}
            >
              {!review ? (
                <div className="runtime-empty">
                  <ShieldCheck />
                  <h3>仅查看状态</h3>
                  <p>
                    先预览要执行的操作，批准后再确认。这里只管理演示启动的进程和服务。
                  </p>
                </div>
              ) : (
                <>
                  <div className="between">
                    <h3>{actionName(review.before, review.mode === 'stop')}</h3>
                    <span
                      className="runtime-tag"
                      data-live={review.state === 'done'}
                    >
                      {phases[review.state]}
                    </span>
                  </div>
                  <small>
                    操作 {review.id.slice(0, 8)} · {space.device} /{' '}
                    {space.workspace}
                  </small>
                  <p>
                    {review.mode === 'stop'
                      ? identity(review.before)
                      : '在本机隔离环境中新建一个' +
                        review.before.label +
                        '实例。'}
                  </p>
                  {review.state === 'done' && review.after && review.checked ? (
                    <div className="file-success" role="status">
                      <CheckCircle2 /> {stamp(review.checked)} 已核实 ·{' '}
                      {status(review.after)}
                      <small>{identity(review.after)}</small>
                      <small>{detail(review.after)}</small>
                    </div>
                  ) : review.state === 'pending' ||
                    review.state === 'approved' ? (
                    <>
                      <p className="file-notice">
                        仅限本次操作 · {stamp(review.expires)} 过期
                        {review.mode === 'stop' ? '。重新启动须另行批准。' : ''}
                      </p>
                      <div className="file-actions" data-human-only="">
                        <button
                          disabled={blocked}
                          onClick={(e) => {
                            if (e.isTrusted)
                              void act(
                                review.state === 'pending'
                                  ? 'reject'
                                  : 'cancel',
                              )
                          }}
                        >
                          {review.state === 'pending' ? '拒绝操作' : '撤销审批'}
                        </button>
                        <button
                          key={review.id + review.state}
                          disabled={blocked}
                          className="primary"
                          onClick={(e) => {
                            if (e.isTrusted)
                              void act(
                                review.state === 'pending'
                                  ? 'approve'
                                  : 'apply',
                              )
                          }}
                        >
                          {review.state === 'pending'
                            ? '批准一次'
                            : review.mode === 'stop'
                              ? review.before.kind === 'process'
                                ? '确认结束进程'
                                : '确认停止服务'
                              : '确认启动'}
                        </button>
                      </div>
                    </>
                  ) : (
                    <p className="file-notice">
                      {review.state === 'unknown'
                        ? '未取得可信回执，请回查原操作。不会自动重发。'
                        : review.state === 'conflict'
                          ? '目标实例已经变化，本次未执行。请重新预览。'
                          : '本次未执行，继续操作需重新预览。'}
                    </p>
                  )}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}
