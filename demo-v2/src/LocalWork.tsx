import { lazy, Suspense } from 'react'
import { TerminalPanel } from './TerminalPanel'
import { FilePanel } from './FilePanel'
import { TaskTabs, restoreTask } from './TaskTabs'
import { Trace } from './Collaboration'
import { TileBoard } from './TileBoard'
import type { OpenTile } from './TileContent'
import {
  FiltersPanel,
  emptyFilters,
  taskIndex,
  Pager,
  timeLabel,
} from './TaskIndex'
import { RouteReceipt, Scenario } from './Routing'
import { ProjectBoard } from './ProjectBoard'
import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import {
  FileText,
  Inbox,
  Share2,
  Terminal,
  ListChecks,
  LayoutGrid,
} from 'lucide-react'
import {
  id,
  type Command,
  type State,
  type Scope,
  type Task,
  type Preview,
} from './localApi'

const SshPanel = lazy(() =>
  import('./SshPanel').then((m) => ({ default: m.SshPanel })),
)

export const labels: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  waiting: '等待审批',
  unknown: '待核对',
  conflict: '回执冲突',
  completed: '已完成',
  cancelled: '已取消',
  failed: '失败',
  pending: '待处理',
  approved: '已批准',
  rejected: '已拒绝',
  consumed: '已使用',
  expired: '已过期',
  cancel_requested: '取消请求已发出',
  shared: '已分享',
  revoked: '已撤销',
}
export type Context = {
  data: State
  send: (c: Command) => Promise<Preview | undefined>
  online: boolean
}
export function Sources({ data, keys }: { data: State; keys: string[] }) {
  return (
    <div className="sources">
      {keys.map((k) => (
        <details key={k}>
          <summary>
            <FileText />
            来源 {k} · 只读摘要
          </summary>
          <p>{data.sources[k] || '来源不可用，待核对'}</p>
        </details>
      ))}
    </div>
  )
}
function Detail({
  ctx,
  t,
  back,
  manage,
}: {
  manage?: (c: Command) => Promise<string | undefined>
  ctx: Context
  t: Task
  back: () => void
}) {
  const { data, send, online } = ctx
  const [prompt, ask] = useState<{
    title: string
    cmd: Command
    preview?: Preview
  }>()
  const key = t.task_id,
    a = t.approval
  const cancel = t.cancel_requested && t.state !== 'cancelled'
  const message = data.messages.find((m) => m.task === key)!
  function confirm(
    title: string,
    action: string,
    extra = {},
    preview?: Preview,
  ) {
    ask({ title, cmd: { action, op: id(), ...extra }, preview })
  }
  async function preview() {
    const v = await send({ action: 'preview', task: key, op: id() })
    if (v)
      confirm(
        '分享给合成 B · 仅以下版本 · 有效 24 小时',
        'share',
        { task: key, preview: v.preview_id },
        v,
      )
  }
  useEffect(() => {
    if (prompt && data.receipts.some((r) => r.op === prompt.cmd.op))
      ask(undefined)
  }, [data, prompt])
  async function submit() {
    if (!prompt) return
    const cmd = prompt.cmd
    if (cmd.action === 'share' || cmd.action === 'approve')
      cmd.expires ??= data.now + (cmd.action === 'share' ? 86400 : 300)
    if (await send(cmd)) ask(undefined)
  }
  return (
    <article className="sheet">
      <div className="between">
        <small>
          {t.project} · 资料研究员 {t.expert}
        </small>
        <span
          className="badge"
          data-status={t.state === 'waiting' ? 'waiting_approval' : t.state}
        >
          {labels[t.state]}
        </span>
      </div>
      <h2>{message.text}</h2>
      <code>任务 {key}</code>
      {data.routing && <RouteReceipt task={t} />}
      <p>
        <button onClick={back}>回到对话</button>
      </p>
      {!data.available &&
        ['queued', 'running', 'waiting', 'unknown'].includes(t.state) && (
          <p>本地合成执行器不可用，保留当前任务与运行编号，等待恢复。</p>
        )}
      {a && (
        <div className="paper">
          <h3>额外授权 · {labels[a.status]}</h3>
          {(a.status === 'expired' ||
            (t.renewal && a.status === 'pending')) && (
            <p>上一次授权已过期，请重新确认。</p>
          )}
          <p>
            合成设备 {a.device} · {a.action} · {a.scope} · 批准后有效 5 分钟
          </p>
          {a.status === 'pending' &&
            !t.cancel_requested &&
            t.state === 'waiting' && (
              <>
                <button
                  disabled={!online}
                  onClick={() =>
                    confirm('批准本次合成写入', 'approve', {
                      task: key,
                      request: a.request_id,
                    })
                  }
                >
                  批准
                </button>
                <button
                  disabled={!online}
                  onClick={() =>
                    confirm('拒绝写入并停止任务', 'reject', {
                      task: key,
                      request: a.request_id,
                    })
                  }
                >
                  拒绝
                </button>
              </>
            )}
        </div>
      )}
      {cancel ? (
        <p>取消请求已发出，等待终态回执</p>
      ) : (
        ['queued', 'running', 'waiting', 'unknown'].includes(t.state) && (
          <button
            disabled={!online}
            onClick={() =>
              confirm('取消当前任务，保留已执行记录', 'cancel', { task: key })
            }
          >
            取消任务
          </button>
        )
      )}
      {t.detail && <p>{t.detail}</p>}
      <Trace task={t} data={data} online={online} manage={manage} />
      {t.artifact ? (
        <>
          <div className="paper">
            <h3>
              {t.artifact.title} · v{t.artifact.version}
            </h3>
            <p className="result-text">{t.artifact.body}</p>
            {t.revision > 0 &&
              (online && t.preference ? (
                <div className="private-guide">
                  <small>
                    私人阅读提示 · {t.project} / {t.expert} · 偏好 v{t.revision}{' '}
                    · 不随分享发送
                  </small>
                  <p>{t.preference}</p>
                  {t.firstSource && (
                    <small>按关键词优先展示来源 {t.firstSource}</small>
                  )}
                </div>
              ) : (
                <small>偏好 v{t.revision} 未使用或已失效，正文已隐藏</small>
              ))}
            <Sources
              data={data}
              keys={
                online && t.firstSource
                  ? [
                      t.firstSource,
                      ...t.sources.filter((k) => k !== t.firstSource),
                    ]
                  : t.sources
              }
            />
          </div>
          <button disabled={!online} onClick={preview}>
            <Share2 />
            预览分享
          </button>
          {data.shares
            .filter((s) => s.task === key)
            .map((s) => (
              <div key={s.id} className="paper">
                <small>
                  合成 B · v{s.version} · {s.id.slice(0, 8)}
                </small>
                <a href={'/?share=' + s.id} target="_blank" rel="noopener">
                  打开 B 的分享页
                </a>
                {s.revoked ? (
                  '已撤销'
                ) : s.expires <= data.now ? (
                  '已过期'
                ) : (
                  <button
                    disabled={!online}
                    onClick={() =>
                      confirm(
                        '撤销合成 B 的分享 · ' + s.id.slice(0, 8),
                        'unshare',
                        { share: s.id },
                      )
                    }
                  >
                    撤销分享
                  </button>
                )}
              </div>
            ))}
        </>
      ) : (
        t.state === 'completed' && (
          <p>
            {t.sources.length !== 2 ? '引用不完整，成果待核对' : '成果待核对'}
          </p>
        )
      )}
      {prompt && (
        <div className="paper" role="group" aria-label="操作确认">
          <h3>{prompt.title}</h3>
          <small>{key}</small>
          {prompt.preview && (
            <>
              <h2>
                {prompt.preview.title} · v{prompt.preview.version}
              </h2>
              <p>{prompt.preview.body}</p>
            </>
          )}
          <div>
            <button onClick={() => ask(undefined)}>返回</button>
            <button disabled={!online} className="primary" onClick={submit}>
              确认
              {
                (
                  {
                    approve: '批准',
                    reject: '拒绝',
                    cancel: '取消',
                    share: '分享',
                    unshare: '撤销',
                  } as Record<string, string>
                )[prompt.cmd.action]
              }
            </button>
          </div>
        </div>
      )}
      <details>
        <summary>
          <Terminal />
          运行与回执
        </summary>
        <code>
          操作 {message.op} · 运行 {t.run_id} · seq {t.seq}
        </code>
        <p>
          执行 {t.calls ?? '未知'} 次 · 合成写入 {t.writes} 次
        </p>
        <p>本地合成执行器 · 仅两份授权摘要 · 外发 0 次</p>
        {t.inputChars !== null && (
          <p>
            资料与偏好共 {t.inputChars} 字符 ·{' '}
            {t.used ? '命中项目偏好' : '无偏好输入'}
          </p>
        )}
        {t.result && <code>{t.result}</code>}
        {data.receipts
          .filter(
            (r) =>
              r.target === key ||
              r.target === a?.request_id ||
              data.shares.some((s) => s.task === key && s.id === r.target),
          )
          .map((r) => (
            <p key={r.op}>
              {r.action} · {labels[r.outcome] || r.outcome} ·{' '}
              <code>{r.op}</code>
            </p>
          ))}
      </details>
    </article>
  )
}

export function Work({
  ctx,
  selected,
  select,
  back,
  mobile,
  manage,
  appsCurrent = () => false,
  notifications = false,
  scope,
}: {
  ctx: Context
  selected: string
  select: (key: string) => void
  back: (key: string) => void
  mobile?: boolean
  manage?: (c: Command) => Promise<string | undefined>
  appsCurrent?: (app: string) => boolean
  notifications?: boolean
  scope?: Scope
}) {
  const catalog = manage && ctx.data.tileCatalog
  const spaces = manage && ctx.data.fileSpaces
  const runtimeCount = Object.values(ctx.data.workspaceRuntime || {}).reduce(
    (total, r) => total + r.active + r.pending,
    0,
  )
  const legacy = manage && ctx.data.terminal
  const ssh = manage && ctx.data.ssh
  const terminal = ssh || legacy
  const activeJobs = ssh
    ? ssh.active
    : legacy
      ? Object.values(legacy.counts).reduce((a, b) => a + b, 0)
      : 0
  const [lab, setLab] = useState<'files' | 'terminal' | ''>(
    terminal && location.hash === '#terminal'
      ? 'terminal'
      : spaces && location.hash === '#files'
        ? 'files'
        : '',
  )
  const [folder, setFolder] = useState('')
  function openFiles(key = '', page: 'terminal' | 'files' = 'files') {
    setFolder(key)
    setLab(page)
    display(false)
    home(false)
    filter(false)
  }
  const [board, display] = useState(!!manage && location.hash === '#projects')
  const [overview, home] = useState(
    !!catalog &&
      !lab &&
      !board &&
      !['#tasks', '#shares'].includes(location.hash),
  )
  const [project, launch] = useState(() =>
    (ctx.data.workspaceGit || ctx.data.workspaceRuntime) &&
    new URLSearchParams(location.search).get('project') === 'p2'
      ? 'p2'
      : '',
  )
  const [jump, point] = useState<'usage' | 'detail'>()
  const container = useRef<HTMLDivElement>(null)
  const openTile: OpenTile = (target, key = '') => {
    setLab('')
    home(false)
    display(target === 'projects')
    launch(target === 'projects' ? key : '')
    filter(target === 'shares')
    setFilters(emptyFilters)
    select(target === 'projects' ? '' : key)
    point(
      target === 'usage'
        ? 'usage'
        : key && target !== 'projects'
          ? 'detail'
          : undefined,
    )
  }
  useLayoutEffect(() => {
    if (!jump) return
    const root = container.current
    const node =
      jump === 'usage'
        ? root?.querySelector<HTMLDetailsElement>('.scenarios')
        : root?.querySelector<HTMLElement>('article')
    if (node) {
      if (node instanceof HTMLDetailsElement) node.open = true
      node.tabIndex = -1
      node.focus({ preventScroll: true })
      node.scrollIntoView({ block: 'start' })
    }
    point(undefined)
  }, [jump])
  const [sharing, filter] = useState(!!manage && location.hash === '#shares')
  const [restored] = useState(() =>
    manage && ctx.data.collaboration && !lab && !overview && !board
      ? restoreTask(ctx.data, !!mobile)
      : '',
  )
  useLayoutEffect(() => {
    if (!manage || !ctx.data.collaboration || selected || overview || board)
      return
    const task = restored
    if (
      task &&
      (!sharing || ctx.data.tasks.find((t) => t.task_id === task)?.artifact)
    ) {
      select(task)
      if (location.search.includes('task=')) point('detail')
    }
  }, [])
  useLayoutEffect(() => {
    if (!manage || !ctx.data.collaboration) return
    const hash = lab
      ? '#' + lab
      : overview
        ? '#work'
        : board
          ? '#projects'
          : sharing
            ? '#shares'
            : '#tasks'
    const url = new URL(location.href)
    if (url.searchParams.has('task') && !url.searchParams.has('window'))
      url.searchParams.delete('task')
    if (url.searchParams.has('window')) url.searchParams.set('restore', '1')
    if (!board) url.searchParams.delete('runtime')
    url.hash = hash
    if (url.href !== location.href) history.replaceState(null, '', url)
  }, [board, overview, sharing, lab, !!manage, !!ctx.data.collaboration])
  const [filters, setFilters] = useState(emptyFilters)
  const index = taskIndex(
    ctx.data,
    filters,
    selected,
    (t) =>
      (!scope || (t.expert === scope.expert && t.project === scope.project)) &&
      (notifications
        ? t.state === 'waiting' && !t.cancel_requested
        : !sharing || !!t.artifact),
  )
  const { items: list, current: t } = index
  const filtered = Object.values(filters).some(Boolean)
  function change(next: typeof emptyFilters) {
    setFilters(next)
    select('')
  }
  return (
    <div ref={container} className="column">
      {!notifications && (
        <div
          className={
            'worktabs' +
            (catalog ? ' with-tiles' : '') +
            (spaces ? ' with-files' : '') +
            (terminal ? ' with-terminal' : '')
          }
        >
          {catalog && (
            <button
              aria-pressed={overview}
              onClick={() => {
                setLab('')
                home(true)
                display(false)
                launch('')
              }}
            >
              <LayoutGrid />
              概览
            </button>
          )}
          {manage && (
            <button
              aria-pressed={board}
              aria-label="项目与对话"
              onClick={() => {
                home(false)
                setLab('')
                display(true)
              }}
            >
              项目与对话{runtimeCount > 0 && ' · ' + runtimeCount}
            </button>
          )}
          <button
            aria-pressed={!lab && !overview && !board && !sharing}
            onClick={() => {
              setLab('')
              filter(false)
              home(false)
              display(false)
              change(emptyFilters)
            }}
          >
            <ListChecks />
            任务与成果
          </button>
          <button
            aria-pressed={!lab && !overview && !board && sharing}
            onClick={() => {
              setLab('')
              filter(true)
              home(false)
              display(false)
              change(emptyFilters)
            }}
          >
            <Share2 />
            分享与撤销
          </button>
          {spaces && (
            <button
              aria-pressed={lab === 'files'}
              aria-label="文件"
              onClick={() => openFiles()}
            >
              <FileText />
              文件
              {spaces.some((s) => s.active > 0) &&
                ' · ' + spaces.reduce((n, s) => n + s.active, 0)}
            </button>
          )}
          {terminal && (
            <button
              aria-pressed={lab === 'terminal'}
              aria-label="终端"
              onClick={() => openFiles('', 'terminal')}
            >
              <Terminal />
              终端
              {activeJobs > 0 && ' · ' + activeJobs}
            </button>
          )}
        </div>
      )}
      {manage &&
        ctx.data.collaboration &&
        !lab &&
        !overview &&
        !board &&
        !sharing && (
          <TaskTabs
            data={ctx.data}
            mobile={!!mobile}
            current={t?.task_id || ''}
            activate={(key) => {
              setFilters(emptyFilters)
              select(key)
              point('detail')
            }}
          />
        )}
      {lab === 'terminal' && ssh ? (
        <Suspense fallback={<div className="sheet">正在打开终端…</div>}>
          <SshPanel key={ctx.data.chat} chat={ctx.data.chat} catalog={ssh} />
        </Suspense>
      ) : lab === 'terminal' && legacy ? (
        <TerminalPanel
          data={ctx.data}
          initial={folder}
          online={ctx.online}
          files={openFiles}
        />
      ) : lab === 'files' && spaces ? (
        <FilePanel data={ctx.data} initial={folder} online={ctx.online} />
      ) : overview ? null : board && manage ? (
        <ProjectBoard
          key={ctx.data.chat}
          initialProject={project}
          openFiles={spaces ? openFiles : undefined}
          openTerminal={
            legacy ? (key) => openFiles(key, 'terminal') : undefined
          }
          data={ctx.data}
          mobile={!!mobile}
          online={ctx.online}
          manage={manage}
          openTask={(key) => {
            setFilters(emptyFilters)
            select(key)
            point('detail')
            filter(false)
            display(false)
          }}
        />
      ) : (
        <div className="scroll">
          <div className="reading">
            {manage && ctx.data.routing && (
              <div className="sheet index-tools">
                <FiltersPanel
                  data={ctx.data}
                  value={filters}
                  change={change}
                  labels={labels}
                  sharing={sharing}
                />
                <Scenario ctx={ctx} manage={manage} />
              </div>
            )}
            {!list.length ? (
              <div className="sheet empty">
                <Inbox />
                <h3 className="justify-center">
                  {filtered
                    ? '没有符合条件的任务'
                    : notifications
                      ? '暂无待处理事项'
                      : sharing
                        ? '暂无可分享的成果'
                        : '暂无任务'}
                </h3>
                {filtered && (
                  <button onClick={() => change(emptyFilters)}>显示全部</button>
                )}
              </div>
            ) : (
              <>
                <div className="sheet">
                  <h3>
                    {scope ? scope.project + ' · ' + scope.expert : '获准任务'}{' '}
                    <small>
                      {index.total} 项任务 · {index.artifacts} 份成果
                    </small>
                  </h3>
                  {manage && ctx.data.routing && (
                    <small className="index-usage">
                      已知用量 {index.known} 点
                      {index.unknown > 0 &&
                        ' · 另有 ' + index.unknown + ' 项用量未知'}
                    </small>
                  )}
                  {list.map((item) => (
                    <button
                      className="local-row"
                      key={item.task_id}
                      aria-pressed={item === t}
                      onClick={() => select(item.task_id)}
                    >
                      <span>
                        {item.project} / {item.expert} ·{' '}
                        {index.text.get(item.task_id)?.slice(0, 32)} ·{' '}
                        {item.task_id.slice(0, 6)}
                        <small>
                          {item.artifact
                            ? item.artifact.title +
                              ' · v' +
                              item.artifact.version +
                              ' · '
                            : ''}
                          {item.route?.path
                            ? item.route.path.executor +
                              ' / ' +
                              item.route.path.device +
                              ' · '
                            : ''}
                          {!item.cancel_requested &&
                            item.route?.blocked &&
                            item.route.blocked + ' · '}
                          {item.activity && timeLabel(item)}
                        </small>
                      </span>
                      <span className="shrink-0">{labels[item.state]}</span>
                    </button>
                  ))}
                  <Pager index={index} select={select} />
                </div>
                {t ? (
                  <Detail
                    key={t.task_id}
                    ctx={ctx}
                    manage={manage}
                    t={t}
                    back={() => back(t.task_id)}
                  />
                ) : (
                  <p>任务不可用</p>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {catalog && (
        <TileBoard
          key={'tiles.' + ctx.data.chat}
          data={ctx.data}
          mobile={!!mobile}
          catalog={catalog}
          online={ctx.online}
          appsCurrent={appsCurrent}
          manage={manage!}
          visible={overview}
          open={openTile}
          labels={labels}
        />
      )}
    </div>
  )
}
