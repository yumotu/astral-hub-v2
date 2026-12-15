import { useLayoutEffect, useState, useRef, type ComponentProps } from 'react'
import {
  ArrowLeft,
  GitBranch,
  GitCommitHorizontal,
  History,
  RefreshCw,
} from 'lucide-react'
import { api, channel, id, Refused, useRead, type State } from './localApi'
import { DiffRows, type FileSpace } from './FilePanel'
import './workspaceGit.css'

const phases = {
  pending: '待审批',
  approved: '已批准 · 待提交',
  cancelled: '已撤销',
  rejected: '已拒绝',
  expired: '审批过期',
  conflict: '基线或文件已变化',
  unknown: '提交待核对',
  done: '已提交',
}
const modes = { modify: '修改', remove: '删除', create: '新增' }
type Change = { name: string; mode: keyof typeof modes }
type Review = {
  id: string
  proof: string
  message: string
  head: string
  expires: number
  commit?: string
  state: keyof typeof phases
  changes: (Change & ComponentProps<typeof DiffRows>)[]
}
type Snapshot = {
  enabled: boolean
  revision: number
  head: string
  base: string
  changes: Change[]
  requests: Review[]
  receipts: Record<string, string>
}
export function WorkspaceGit({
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
  const path = '/api/git/' + data.chat + '/' + space.id
  const slot = path + '.' + space.revision
  const { data: view, status, refresh } = useRead<Snapshot>(path, true)
  const [message, edit] = useState('')
  const [selected, select] = useState<string[]>([])
  const [target, pick] = useState(() => sessionStorage.getItem(slot) || '')
  const [busy, hold] = useState(false)
  const [pending, remember] = useState(
    () => sessionStorage.getItem(slot + '.op') || '',
  )
  const [note, warn] = useState('')
  const [jump, focus] = useState(false)
  const detail = useRef<HTMLElement>(null)
  const ready =
    online && space.enabled && view?.enabled && view.revision === space.revision
  const review = ready ? view.requests.find((r) => r.id === target) : undefined
  const names = ready
    ? view.changes.filter((c) => selected.includes(c.name)).map((c) => c.name)
    : []
  function open(key: string) {
    sessionStorage.setItem(slot, key)
    pick(key)
    focus(true)
    warn('')
  }
  function track(op: string) {
    if (op) sessionStorage.setItem(slot + '.op', op)
    else sessionStorage.removeItem(slot + '.op')
    remember(op)
  }
  useLayoutEffect(() => {
    if (!ready || busy || !pending) return
    const key = view.receipts[pending]
    if (key) {
      track('')
      open(key)
    }
  }, [ready, view, pending, busy])
  useLayoutEffect(() => {
    if (jump && review && detail.current) {
      detail.current.focus({ preventScroll: true })
      if (detail.current.clientWidth < 520)
        detail.current.scrollIntoView({ block: 'start' })
      focus(false)
    }
  }, [jump, review])
  async function act(kind: string) {
    if (!ready || busy || pending) return
    const op = id()
    const fields: Record<string, string | number> =
      kind === 'preview'
        ? {
            text: JSON.stringify({ message: message.trim(), names }),
            base: view.base,
            revision: view.revision,
          }
        : { request: review!.id, proof: review!.proof }
    hold(true)
    track(op)
    warn('')
    try {
      const response = await api<{ target: string }>(
        '/api/action',
        { action: 'git_' + kind, space: space.id, op, ...fields },
        data.chat,
      )
      track('')
      open(response.target)
      if (kind === 'preview') {
        select([])
        edit('')
      }
      channel?.postMessage({ kind: 'files', path })
    } catch (e) {
      if (e instanceof Refused) {
        track('')
        warn(e.message)
      }
    } finally {
      await refresh()
      hold(false)
    }
  }
  const disabled = busy || !!pending
  return (
    <div className="file-panel git-panel">
      <div className="file-head">
        <button className="chip" onClick={close}>
          <ArrowLeft />
          返回工作区
        </button>
        <button onClick={() => void refresh()}>
          <RefreshCw />
          核对记录
        </button>
      </div>
      <h3>
        <GitBranch />
        {space.repo} / {space.branch} · {space.device} / {space.workspace}
      </h3>
      {note && (
        <p role="alert" className="file-notice">
          {note}
        </p>
      )}
      {!ready ? (
        <div className="sheet file-empty">
          {!space.enabled
            ? '工作区未授权，已隐藏 Git 记录'
            : !online || status.includes('未连接')
              ? '连接中断，等待核对原提交'
              : '正在核对仓库与权限'}
        </div>
      ) : (
        <>
          <small>
            本地合成仓库 · HEAD {view.head.slice(0, 12)} · 不推送远程
          </small>
          {pending && !busy && (
            <p className="file-notice">
              未收到回执，正在核对原编号。
              <button onClick={() => track('')}>停止等待</button>
            </p>
          )}
          <div className="file-grid">
            <div className="file-catalog">
              <section className="sheet">
                <h3>
                  <GitCommitHorizontal />
                  工作区变更 · {view.changes.length}
                </h3>
                {!view.changes.length ? (
                  <p>工作区干净</p>
                ) : (
                  <>
                    {view.changes.map((f) => (
                      <label className="git-pick" key={f.name}>
                        <input
                          type="checkbox"
                          disabled={disabled}
                          aria-label={f.name}
                          checked={names.includes(f.name)}
                          onChange={(e) =>
                            select(
                              e.target.checked
                                ? [...names, f.name]
                                : names.filter((n) => n !== f.name),
                            )
                          }
                        />
                        <span>{f.name}</span>
                        <small>{modes[f.mode]}</small>
                      </label>
                    ))}
                    <input
                      aria-label="提交说明"
                      placeholder="写下本次提交说明"
                      maxLength={100}
                      disabled={disabled}
                      value={message}
                      onChange={(e) => edit(e.target.value)}
                    />
                    {names.length > 12 && <small>一次最多选择 12 个文件</small>}
                    <button
                      disabled={
                        disabled ||
                        !message.trim() ||
                        !names.length ||
                        names.length > 12
                      }
                      className="primary"
                      onClick={() => void act('preview')}
                    >
                      预览提交
                    </button>
                  </>
                )}
              </section>
              <section className="sheet">
                <h3>
                  <History />
                  审批与提交 · {view.requests.length}
                </h3>
                {!view.requests.length && <p>暂无审批记录</p>}
                <div className="file-history">
                  {view.requests.map((r) => (
                    <button
                      className="file-row"
                      key={r.id}
                      disabled={busy}
                      aria-pressed={review === r}
                      onClick={() => open(r.id)}
                    >
                      <span>
                        {r.message}
                        <small>{r.id.slice(0, 8)}</small>
                      </span>
                      <small>{phases[r.state]}</small>
                    </button>
                  ))}
                </div>
              </section>
            </div>
            <section className="sheet file-main" ref={detail} tabIndex={-1}>
              {!review ? (
                <div className="file-empty">
                  <GitBranch />
                  <h3>查看提交差异</h3>
                  <p>只提交选中的文件。未选中的变更和其他工作区保持原样。</p>
                </div>
              ) : (
                <div className="file-review">
                  <div className="between">
                    <h3>{review.message}</h3>
                    <strong data-phase={review.state}>
                      {phases[review.state]}
                    </strong>
                  </div>
                  <small>
                    操作 {review.id.slice(0, 8)} · 基线{' '}
                    {review.head.slice(0, 12)} · {review.changes.length} 个文件
                  </small>
                  {review.changes.map((c) => (
                    <div key={c.name}>
                      <p>
                        {modes[c.mode]} · {c.name}
                      </p>
                      <DiffRows rows={c.rows} mode={c.mode} />
                    </div>
                  ))}
                  {review.commit && (
                    <div className="file-success" role="status">
                      本地提交已核对<code>{review.commit}</code>
                    </div>
                  )}
                  {review.state === 'conflict' && (
                    <p className="file-notice">
                      本次没有提交。请检查当前差异并重新预览。
                    </p>
                  )}
                  {review.state === 'unknown' && (
                    <p className="file-notice">
                      仅核对原始回执，不会重复提交。
                    </p>
                  )}
                  {['pending', 'approved'].includes(review.state) && (
                    <>
                      <p className="file-notice">
                        仅限本次差异 ·{' '}
                        {new Date(review.expires * 1000).toLocaleTimeString(
                          'zh-CN',
                        )}{' '}
                        过期
                      </p>
                      <div
                        className="file-actions"
                        data-human-only=""
                        key={review.id + review.state}
                      >
                        <button
                          disabled={disabled}
                          onClick={(e) => {
                            if (e.isTrusted)
                              void act(
                                review.state === 'pending'
                                  ? 'reject'
                                  : 'cancel',
                              )
                          }}
                        >
                          {review.state === 'pending' ? '拒绝提交' : '撤销审批'}
                        </button>
                        <button
                          className="primary"
                          disabled={disabled || !data.available}
                          onClick={(e) => {
                            if (e.isTrusted)
                              void act(
                                review.state === 'pending'
                                  ? 'approve'
                                  : 'commit',
                              )
                          }}
                        >
                          {review.state === 'pending'
                            ? '批准一次'
                            : '确认本地提交'}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}
