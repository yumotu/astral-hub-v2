import { useState, useLayoutEffect, useRef } from 'react'
import {
  FileDiff,
  FilePlus2,
  FileText,
  FolderOpen,
  LockKeyhole,
  Pencil,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { api, channel, id, useRead, type Command, type State } from './localApi'
import './files.css'

export type FileSpace = {
  id: string
  device: string
  folder: string
  project: string
  workspace: string
  repo: string
  branch: string
  enabled: boolean
  active: number
  revision: number
}
type Item = {
  name: string
  blocked?: boolean
  version: string
  text: string
  sha: string
}
const modes = { modify: '修改', create: '新建', remove: '移除' }
const states = {
  pending: '待审批',
  approved: '已批准 · 待执行',
  rejected: '已拒绝',
  cancelled: '已撤销',
  expired: '审批已过期',
  conflict: '版本冲突',
  unknown: '结果待核对',
  done: '已完成',
}
type Change = {
  id: string
  proof: string
  name: string
  state: keyof typeof states
  mode: keyof typeof modes
  parent?: string
  beforeSha: string | null
  afterSha: string | null
  observed?: string | null
  rows: ['+' | '-' | ' ', number | null, number | null, string][]
  expires: number
  created: number
  approved?: number
  finished?: number
  checked?: number
  writes: number | null
  restorable: boolean
}
type Snapshot = {
  now: number
  files: Item[]
  requests: Change[]
  enabled: boolean
  revision: number
  receipts: Record<string, string>
}
type Draft = {
  mode: keyof typeof modes
  name: string
  text: string
  base: string
  op: string
}
type Fields = Omit<Command, 'op' | 'action'>
function clock(time: number) {
  return new Date(time * 1000).toLocaleTimeString('zh-CN', { hour12: false })
}
function short(hash: string | null) {
  return hash?.slice(0, 12) || '不存在'
}
function spaceName(space: FileSpace) {
  return space.device + ' / ' + space.workspace + ' · ' + space.folder
}

export function FilePanel({
  data,
  initial,
  online,
}: {
  data: State
  initial: string
  online: boolean
}) {
  const spaces = data.fileSpaces!
  const slot = 'file-space.' + data.chat
  const [key, pick] = useState(() => initial || sessionStorage.getItem(slot))
  const space = spaces.find((s) => s.id === key) || spaces[0]
  useLayoutEffect(() => {
    sessionStorage.setItem(slot, space.id)
  }, [space.id, slot])
  return (
    <div className="scroll file-panel">
      <div className="file-frame">
        <div className="file-head">
          <div>
            <small>工作台 / {data.projects[space.project].name}</small>
            <h2>受控文件</h2>
          </div>
          <select
            aria-label="文件工作区"
            value={space.id}
            onChange={(e) => pick(e.target.value)}
          >
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {spaceName(s)}
                {s.active ? ' · ' + s.active + ' 待处理' : ''}
              </option>
            ))}
          </select>
        </div>
        <Workspace
          key={space.id + '.' + space.revision}
          space={space}
          online={online}
          other={[
            data.workspaceGit && 'Git 提交',
            data.terminal && '终端作业',
            data.workspaceRuntime && '进程与服务',
          ]
            .filter(Boolean)
            .join('、')}
          chat={data.chat}
        />
      </div>
    </div>
  )
}
function Workspace({
  space,
  online,
  chat,
  other,
}: {
  space: FileSpace
  online: boolean
  chat: string
  other: string
}) {
  const path = '/api/files/' + chat + '/' + space.id
  const { data, status, refresh } = useRead<Snapshot>(path, true)
  const [file, select] = useState('')
  const [request, see] = useState('')
  const [draft, edit] = useState<Draft>()
  const [busy, hold] = useState(false)
  const [note, warn] = useState('')
  const [confirm, ask] = useState(false)
  const [jump, focus] = useState(false)
  const pane = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (jump && pane.current) {
      if (pane.current.closest('.phone') || pane.current.clientWidth < 450)
        pane.current.scrollIntoView({ block: 'start' })
      pane.current.focus({ preventScroll: true })
      focus(false)
    }
  }, [jump, data])
  const valid = online && data && data.revision === space.revision
  const ready = valid && data.enabled && space.enabled
  const files = ready ? data.files : []
  const requests = ready ? data.requests : []
  const item =
    files.find((f) => f.name === file) || files.find((f) => !f.blocked)
  const picked = requests.find((r) => r.id === request)
  const selected = picked && !draft
  const disabled = !ready || busy || confirm
  const stale =
    draft &&
    (draft.mode === 'create'
      ? files.some((f) => f.name === draft.name)
      : !files.some((f) => f.name === draft.name && f.version === draft.base))
  function open(name: string, record = '') {
    select(name)
    see(record)
    edit(undefined)
    warn('')
    focus(true)
  }
  function start(mode: Draft['mode']) {
    if (mode !== 'create' && (!item || item.blocked)) return
    const create = mode === 'create'
    edit({
      mode,
      name: create ? '' : item!.name,
      base: create ? 'absent' : item!.version,
      text: mode === 'modify' ? item!.text : '',
      op: id(),
    })
    see('')
    warn('')
    focus(true)
  }
  async function act(kind: string, fields: Fields, op = id()) {
    if (!valid || busy) return
    hold(true)
    warn('')
    let target: string | undefined
    try {
      target = (
        await api<{ target: string }>(
          '/api/action',
          { action: 'file_' + kind, op, space: space.id, ...fields },
          chat,
        )
      ).target
    } catch (e) {
      const latest = await refresh()
      target = latest?.receipts?.[op]
      if (!target)
        warn(
          e instanceof Error && e.message.includes('请')
            ? e.message
            : '操作未确认，请核对版本、授权和操作记录。',
        )
    }
    if (target) {
      channel?.postMessage({ kind: 'files', path, mask: kind === 'access' })
      await refresh()
      if (kind !== 'access') open('', target)
      ask(false)
    }
    hold(false)
  }
  function decide(kind: string, record: Change) {
    return act(kind, { request: record.id, proof: record.proof })
  }
  return (
    <>
      <div className="file-scope">
        <LockKeyhole />
        <span>
          {space.repo} / {space.branch} · 合成目录 ·{' '}
          {space.enabled ? '默认只读，写入逐次审批' : '读取已关闭'}
        </span>
        <button
          data-human-only=""
          disabled={!valid || busy}
          onClick={(e) => {
            if (e.isTrusted) ask(!confirm)
          }}
        >
          {space.enabled ? '撤销访问' : '重新授权'}
        </button>
      </div>
      {confirm && (
        <section className="sheet file-confirm">
          <p>
            {space.enabled
              ? other
                ? '将隐藏文件、差异及' +
                  other +
                  '记录，作废所有未执行的审批。已交接的操作可能继续，已完成的修改保留。'
                : '将隐藏文件与差异，作废所有未执行的审批。已完成的修改保留。'
              : '恢复读取此合成目录，不恢复旧审批。'}
          </p>
          <button onClick={() => ask(false)}>取消</button>
          <button
            data-human-only=""
            className="primary"
            disabled={busy || !valid}
            onClick={(e) => {
              if (e.isTrusted)
                void act('access', {
                  revision: space.revision,
                  mode: space.enabled ? 'revoke' : 'grant',
                })
            }}
          >
            {space.enabled ? '确认撤销访问' : '确认恢复读取'}
          </button>
        </section>
      )}
      {note && (
        <p role="alert" className="file-notice">
          {note}
        </p>
      )}
      {!ready ? (
        <div className="sheet file-empty">
          {!online
            ? '连接已中断，等待核对文件状态'
            : !space.enabled
              ? '当前工作区未授权'
              : status === '分享不可用'
                ? '工作区不可用，请重新核对'
                : '正在核对工作区'}
        </div>
      ) : (
        <div className="file-grid">
          <div className="file-catalog">
            <section className="sheet">
              <div className="between">
                <h3>
                  <FolderOpen />
                  文件 <small>{files.length}</small>
                </h3>
                <button
                  disabled={disabled || !!draft}
                  onClick={() => start('create')}
                >
                  <FilePlus2 />
                  新建文件
                </button>
              </div>
              {files.length === 0 && <p>这里还没有文件</p>}
              {files.map((f) => (
                <button
                  className="file-row"
                  key={f.name}
                  disabled={disabled || !!draft || f.blocked}
                  aria-pressed={!selected && item === f}
                  onClick={() => open(f.name)}
                >
                  <FileText />
                  <span>{f.name}</span>
                  <small>{f.blocked ? '不可读' : f.sha.slice(0, 6)}</small>
                </button>
              ))}
            </section>
            <section className="sheet">
              <div className="between">
                <h3>
                  <FileDiff />
                  审批与回执 <small>{requests.length}</small>
                </h3>
                <button disabled={busy} onClick={() => void refresh()}>
                  核对记录
                </button>
              </div>
              {!requests.length && <p>暂无文件操作</p>}
              <div className="file-history">
                {requests.map((r) => (
                  <button
                    key={r.id}
                    className="file-row"
                    aria-pressed={selected && picked === r}
                    disabled={busy || !!draft}
                    onClick={() => open(r.name, r.id)}
                  >
                    <span>
                      {r.parent ? '恢复' : modes[r.mode]} · {r.name}
                      <small>
                        {clock(r.created)} · {r.id.slice(0, 8)}
                      </small>
                    </span>
                    <small data-phase={r.state}>{states[r.state]}</small>
                  </button>
                ))}
              </div>
            </section>
          </div>
          <section className="sheet file-main" tabIndex={-1} ref={pane}>
            {draft ? (
              <div className="file-editor">
                <h3>
                  <Pencil />
                  {modes[draft.mode]}
                  {draft.mode === 'create' ? '文件' : ' · ' + draft.name}
                </h3>
                {draft.mode === 'create' && (
                  <label>
                    文件名
                    <input
                      value={draft.name}
                      maxLength={52}
                      placeholder="复盘.md"
                      onChange={(e) =>
                        edit({ ...draft, name: e.target.value, op: id() })
                      }
                    />
                  </label>
                )}
                {draft.mode === 'remove' ? (
                  <p>将移除这一份合成文件。预览后仍需单独批准和执行。</p>
                ) : (
                  <>
                    <label>
                      文件内容
                      <textarea
                        rows={10}
                        maxLength={4000}
                        spellCheck={false}
                        value={draft.text}
                        onChange={(e) =>
                          edit({ ...draft, text: e.target.value, op: id() })
                        }
                      />
                    </label>
                    <small>
                      UTF-8 · {draft.text.length} / 4000 · 最多 250 行
                    </small>
                  </>
                )}
                {draft.mode === 'create' && (
                  <p>
                    名称可用中文、小写字母、数字、下划线和短横线，扩展名为 .md
                    或 .txt。
                  </p>
                )}
                {stale && (
                  <p role="alert" className="file-notice">
                    {draft.mode === 'create'
                      ? '同名文件已存在'
                      : '原文件已变化，请保留草稿内容并重新核对'}
                  </p>
                )}
                {draft.mode === 'modify' && draft.text === item?.text && (
                  <p>尚无差异</p>
                )}
                {draft.text.split('\n').length > 250 && (
                  <p role="alert">超过 250 行，请缩短内容</p>
                )}
                <div className="file-actions">
                  <button disabled={busy} onClick={() => edit(undefined)}>
                    取消编辑
                  </button>
                  <button
                    className="primary"
                    disabled={
                      disabled ||
                      stale ||
                      draft.text.split('\n').length > 250 ||
                      (draft.mode === 'create' &&
                        !/^[a-z0-9_\u4e00-\u9fff][a-z0-9_\u4e00-\u9fff-]{0,47}\.(md|txt)$/.test(
                          draft.name,
                        )) ||
                      (draft.mode === 'modify' && draft.text === item?.text)
                    }
                    onClick={() =>
                      act(
                        'preview',
                        {
                          name: draft.name,
                          mode: draft.mode,
                          base: draft.base,
                          text: draft.text,
                          revision: space.revision,
                        },
                        draft.op,
                      )
                    }
                  >
                    预览差异
                  </button>
                </div>
                <small>
                  草稿只在当前编辑页保留。预览会生成两端可见的待审批记录，文件内容暂时不变。
                </small>
              </div>
            ) : selected ? (
              <Review
                change={picked}
                space={space}
                disabled={disabled}
                decide={decide}
                back={() => open(picked.name)}
              />
            ) : item && !item.blocked ? (
              <>
                <div className="between">
                  <h3>
                    <FileText />
                    {item.name}
                  </h3>
                  <small>只读</small>
                </div>
                <small>
                  SHA-256 · {short(item.sha)} · {item.text.length} 字符
                </small>
                <pre className="file-text">{item.text || '空文件'}</pre>
                <div className="file-actions">
                  <button
                    className="primary"
                    disabled={disabled}
                    onClick={() => start('modify')}
                  >
                    <Pencil />
                    编辑文件
                  </button>
                  <button disabled={disabled} onClick={() => start('remove')}>
                    <Trash2 />
                    移除文件
                  </button>
                </div>
              </>
            ) : (
              <div className="file-empty">
                <FilePlus2 />
                <h3>选择文件或新建文本</h3>
                <p>仅可读取和修改本工作区内的合成文件。</p>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  )
}

function Review({
  change: r,
  space,
  disabled,
  decide,
  back,
}: {
  change: Change
  space: FileSpace
  disabled: boolean
  decide: (kind: string, record: Change) => Promise<void>
  back: () => void
}) {
  const add = r.rows.filter((row) => row[0] === '+').length
  const del = r.rows.filter((row) => row[0] === '-').length
  const pending = r.state === 'pending',
    approved = r.state === 'approved'
  return (
    <div className="file-review">
      <div className="between">
        <h3>
          <FileDiff />
          {modes[r.mode]} · {r.name}
        </h3>
        <strong data-phase={r.state}>{states[r.state]}</strong>
      </div>
      <p>
        {spaceName(space)} · {space.repo} / {space.branch}
      </p>
      <small>操作 {r.id}</small>
      {r.parent && <small>恢复来源 {r.parent}</small>}
      <div className="file-stamp">
        <code>
          {short(r.beforeSha)} → {short(r.afterSha)}
        </code>
        <span>
          +{add}　−{del}
        </span>
      </div>
      <DiffRows rows={r.rows} mode={r.mode} />
      {(pending || approved) && (
        <p className="file-notice">
          <ShieldCheck />
          仅限上述文件和差异，最多写入一次，{clock(r.expires)} 到期。
          {approved ? '尚未执行，仍可撤销。' : '请核对后手动批准。'}
        </p>
      )}
      {r.state === 'done' && (
        <div className="file-success" role="status">
          写入 1 次 · 回读一致 · {clock(r.finished!)}
          <small>写后摘要 {short(r.observed ?? null)}</small>
        </div>
      )}
      {r.state === 'unknown' && (
        <p className="file-notice">
          回执不完整，写入次数未知，不会重放。
          {r.checked
            ? '核对时摘要 ' + short(r.observed ?? null)
            : '请核对原文件。'}
        </p>
      )}
      {r.state === 'conflict' && (
        <p className="file-notice">
          原文件已变化，禁止使用旧审批。请查看最新文件后重新预览。
        </p>
      )}
      {['rejected', 'cancelled', 'expired', 'conflict'].includes(r.state) && (
        <p>写入 0 次</p>
      )}
      <div className="file-actions">
        {pending && (
          <>
            <button disabled={disabled} onClick={() => decide('reject', r)}>
              拒绝修改
            </button>
            <button
              className="primary"
              data-human-only=""
              disabled={disabled}
              onClick={(e) => {
                if (e.isTrusted) void decide('approve', r)
              }}
            >
              批准一次
            </button>
          </>
        )}
        {approved && (
          <>
            <button disabled={disabled} onClick={() => decide('cancel', r)}>
              撤销审批
            </button>
            <button
              className="primary"
              data-human-only=""
              disabled={disabled}
              onClick={(e) => {
                if (e.isTrusted) void decide('apply', r)
              }}
            >
              确认执行
            </button>
          </>
        )}
        {r.state === 'unknown' && (
          <button disabled={disabled} onClick={() => decide('check', r)}>
            核对原文件
          </button>
        )}
        {r.restorable && (
          <button disabled={disabled} onClick={() => decide('restore', r)}>
            <RotateCcw />
            预览恢复
          </button>
        )}
        <button disabled={disabled} onClick={back}>
          返回文件
        </button>
      </div>
    </div>
  )
}

export function DiffRows(r: Pick<Change, 'rows' | 'mode'>) {
  return (
    <div className="file-diff" aria-label="文件差异" tabIndex={0}>
      {r.rows.map(([op, a, b, text], i) => (
        <div key={i} data-line={op}>
          <span>{a}</span>
          <span>{b}</span>
          <b>{op}</b>
          <code>
            {text.endsWith('\n') ? text.slice(0, -1) : text}
            {!text.endsWith('\n') && <em> 无末尾换行</em>}
          </code>
        </div>
      ))}
      {!r.rows.length && (
        <p>{r.mode === 'create' ? '创建空文件' : '移除空文件'}</p>
      )}
    </div>
  )
}
