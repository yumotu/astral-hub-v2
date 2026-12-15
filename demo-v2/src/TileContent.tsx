import { Component, type ReactNode } from 'react'
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock3,
  FileText,
  Folder,
  Inbox,
  ListChecks,
  ChartNoAxesColumn,
  Share2,
  ShieldCheck,
  Folders,
} from 'lucide-react'
import { type State, type BuiltinId, type Task } from './localApi'
import { taskIndex, timeLabel } from './TaskIndex'

export const icons = {
  tasks: ListChecks,
  approvals: ShieldCheck,
  projects: Folders,
  usage: ChartNoAxesColumn,
  results: FileText,
  shares: Share2,
}
export type Destination = 'projects' | 'tasks' | 'usage' | 'shares'
export type OpenTile = (target: Destination, key?: string) => void
export function summary(data: State) {
  const index = taskIndex(data, {})
  const byId = new Map(data.tasks.map((t) => [t.task_id, t]))
  const tasks = data.taskIndex.pages.flat().map((k) => byId.get(k)!)
  const approvals = tasks.filter(
    (t) =>
      t.state === 'waiting' &&
      t.approval?.status === 'pending' &&
      !t.cancel_requested,
  )
  const active = tasks.filter((t) =>
    ['queued', 'running', 'waiting', 'unknown'].includes(t.state),
  )
  const results = tasks.filter((t) => t.artifact)
  const shares = data.shares.filter(
    (s) => !s.revoked && s.expires > data.now && byId.get(s.task)?.artifact,
  )
  const counts: Record<BuiltinId, string> = {
    tasks: active.length + ' 项进行中 · ' + index.artifacts + ' 份成果',
    approvals: approvals.length + ' 项待处理',
    projects: Object.keys(data.projects).length + ' 个项目',
    usage:
      index.known +
      ' 点' +
      (index.unknown ? ' · ' + index.unknown + ' 项未知' : ''),
    results: results.length + ' 份成果',
    shares: shares.length + ' 项有效',
  }
  return { index, tasks, approvals, active, results, shares, counts }
}
export type Summary = ReturnType<typeof summary>

export class ModuleBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <div role="alert" className="tile-blank">
        模块暂不可用
        <button onClick={() => this.setState({ failed: false })}>
          重新加载
        </button>
      </div>
    ) : (
      this.props.children
    )
  }
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="tile-blank">
      <Inbox />
      {children}
    </div>
  )
}

export function TileContent({
  kind,
  data,
  model,
  open,
  labels,
}: {
  kind: BuiltinId
  data: State
  model: Summary
  open: OpenTile
  labels: Record<string, string>
}) {
  const { index, tasks, approvals, results, shares } = model
  function taskRow(t: Task) {
    return (
      <button
        className="tile-line"
        key={t.task_id}
        data-task={t.task_id}
        onClick={() => open('tasks', t.task_id)}
      >
        <span className={'tile-dot ' + t.state} />
        <span className="tile-text">
          <strong>
            {kind === 'results' ? t.artifact?.title : index.text.get(t.task_id)}
          </strong>
          <small>
            {data.projects[t.project].name} ·{' '}
            {kind === 'results' ? 'v' + t.artifact?.version : t.expert} ·{' '}
            {timeLabel(t)}
          </small>
        </span>
        <span className="tile-status" data-state={t.state}>
          {t.cancel_requested && t.state !== 'cancelled'
            ? '取消中'
            : t.route?.blocked && !t.cancel_requested
              ? '等待恢复'
              : labels[t.state]}
        </span>
      </button>
    )
  }
  switch (kind) {
    case 'tasks':
      return tasks.length ? (
        <>{tasks.slice(0, 6).map(taskRow)}</>
      ) : (
        <Empty>暂无任务</Empty>
      )
    case 'results':
      return results.length ? (
        <>{results.slice(0, 6).map(taskRow)}</>
      ) : (
        <Empty>暂无可查看的成果</Empty>
      )
    case 'projects':
      return (
        <>
          {Object.entries(data.projects).map(([key, p]) => {
            const owned = tasks.filter((t) => t.project === key)
            const conversations = data.board.filter(
              (t) => t.project === key,
            ).length
            return (
              <button
                key={key}
                className="tile-line"
                onClick={() => open('projects', key)}
              >
                <span className="tile-folder">
                  <Folder />
                </span>
                <span className="tile-text">
                  <strong>{p.name}</strong>
                  <small>
                    {conversations} 个对话 · {owned.length} 项任务
                  </small>
                </span>
                <ChevronRight />
              </button>
            )
          })}
        </>
      )
    case 'approvals':
      return approvals.length ? (
        <>
          {approvals.map((t) => (
            <button
              className="approval-item"
              data-task={t.task_id}
              key={t.task_id}
              onClick={() => open('tasks', t.task_id)}
            >
              <span className="tile-text">
                <strong>{index.text.get(t.task_id)}</strong>
                <small>
                  {t.approval?.device} · {t.approval?.action} ·{' '}
                  {t.approval?.scope}
                </small>
                <span>
                  核对授权 <ArrowUpRight />
                </span>
              </span>
            </button>
          ))}
        </>
      ) : (
        <div className="tile-blank">
          <Check />
          暂无待审批事项
        </div>
      )
    case 'shares':
      return shares.length ? (
        <>
          {shares.map((s) => (
            <button
              key={s.id}
              className="tile-line"
              onClick={() => open('shares', s.task)}
            >
              <Clock3 />
              <span className="tile-text">
                <strong>{index.text.get(s.task)}</strong>
                <small>
                  v{s.version} ·{' '}
                  {new Date(s.expires * 1000).toLocaleString('zh-CN')} 到期
                </small>
              </span>
              <ChevronRight />
            </button>
          ))}
        </>
      ) : (
        <Empty>暂无有效分享</Empty>
      )
    case 'usage': {
      if (!data.routing) return <Empty>资源数据暂不可用</Empty>
      const paths = new Map<string, number>()
      for (const t of tasks) {
        const route = t.route
        if (!route?.path || route.cost === null) continue
        const name = route.path.kind
        paths.set(name, (paths.get(name) ?? 0) + route.cost)
      }
      const entries = [...paths].sort((a, b) => b[1] - a[1])
      return (
        <div className="tile-meter">
          <div className="meter-top">
            <span>
              已知用量 <b>{index.known}</b> 点
            </span>
            <small>
              {index.unknown ? index.unknown + ' 项用量未知' : '无缺失回执'}
            </small>
          </div>
          {entries.length > 0 ? (
            <>
              <div aria-hidden className="meter-bar">
                {entries.map(([key, cost], i) => (
                  <span
                    key={key}
                    className={'tone-' + i}
                    style={{ flex: cost }}
                  />
                ))}
              </div>
              <div className="meter-key">
                {entries.map(([key, cost], i) => (
                  <span key={key}>
                    <i className={'tone-' + i} />
                    {key} {cost}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <small>暂无已知用量分布</small>
          )}
          <button className="meter-link" onClick={() => open('usage')}>
            分配剩余 {data.routing.remaining} / {data.routing.limit} 次 ·{' '}
            {data.routing.scenes[data.routing.scene]}
            <ChevronRight />
          </button>
        </div>
      )
    }
  }
}
