import { useState } from 'react'
import { ListFilter } from 'lucide-react'
import type { State, Task } from './localApi'

export const emptyFilters = {
  project: '',
  device: '',
  executor: '',
  expert: '',
  state: '',
  recent: '',
  kind: '',
  search: '',
}
type Filters = typeof emptyFilters
export const timeLabel = (task: Task) =>
  new Date(task.activity * 1000).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })

// Project, share and task views page the same authorized rows, never individual versions.
export function taskIndex(
  data: State,
  filters: Partial<Filters>,
  selected = '',
  accept: (t: Task) => boolean = () => true,
) {
  const { project, device, executor, expert, state, recent, kind, search } = {
    ...emptyFilters,
    ...filters,
  }
  const text = new Map(
    data.messages.filter((m) => m.task).map((m) => [m.task, m.text]),
  )
  const needle = search.trim().toLowerCase()
  // A first-batch host can still serve the same local bundle after a rebuild.
  const { pageSize, pages, total, artifacts } = data.taskIndex ?? {
    pageSize: Math.max(data.tasks.length, 1),
    pages: [data.tasks.map((t) => t.task_id).reverse()],
    total: data.tasks.length,
    artifacts: data.tasks.filter((t) => t.artifact).length,
  }
  const tasks = new Map(data.tasks.map((t) => [t.task_id, t]))
  const rows = pages
    .flat()
    .map((id) => tasks.get(id)!)
    .filter((t) => {
      const path = t.route?.path
      return (
        accept(t) &&
        (!project || project === t.project) &&
        (!expert || expert === t.expert) &&
        (!device || device === path?.device) &&
        (!executor || executor === path?.executor) &&
        (!state || state === t.state) &&
        (!recent || t.activity >= data.now - Number(recent)) &&
        (!kind || !!t.artifact) &&
        (!needle ||
          [
            t.task_id,
            text.get(t.task_id),
            t.artifact?.title,
            t.artifact?.body,
          ].some((v) => v?.toLowerCase().includes(needle)))
      )
    })

  const current = selected ? rows.find((t) => t.task_id === selected) : rows[0]
  const page = current ? Math.floor(rows.indexOf(current) / pageSize) : 0
  return {
    current,
    page,
    text,
    total: rows.length,
    artifacts:
      rows.length === total ? artifacts : rows.filter((t) => t.artifact).length,
    known: rows.reduce((sum, t) => sum + (t.route?.cost ?? 0), 0),
    unknown: rows.filter((t) => t.route?.cost == null).length,
    pages: Math.ceil(rows.length / pageSize),
    items: rows.slice(page * pageSize, (page + 1) * pageSize),
    prev: rows[(page - 1) * pageSize]?.task_id,
    next: rows[(page + 1) * pageSize]?.task_id,
  }
}

export function Pager({
  index,
  select,
}: {
  index: ReturnType<typeof taskIndex>
  select: (id: string) => void
}) {
  return index.pages > 1 ? (
    <div className="between pager">
      <button disabled={!index.prev} onClick={() => select(index.prev)}>
        上一页
      </button>
      <small>
        第 {index.page + 1} / {index.pages} 页
      </small>
      <button disabled={!index.next} onClick={() => select(index.next)}>
        下一页
      </button>
    </div>
  ) : null
}

export function FiltersPanel({
  value,
  data,
  change,
  labels,
  sharing,
}: {
  data: State
  value: Filters
  change: (next: Filters) => void
  labels: Record<string, string>
  sharing: boolean
}) {
  const [opened, open] = useState(false)
  const { items } = data.routing
  const selected = Object.values(value).filter(Boolean).length
  function field(
    key: keyof Filters,
    title: string,
    options: string[],
    names?: Record<string, string>,
  ) {
    return (
      <label>
        {title}
        <select
          aria-label={'筛选' + title}
          value={value[key]}
          onChange={(e) => change({ ...value, [key]: e.target.value })}
        >
          <option value="">
            {key === 'recent' ? '不限时间' : '全部' + title}
          </option>
          {[...new Set(options)].map((v) => (
            <option key={v} value={v}>
              {names?.[v] || v}
            </option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <details
      className="index-filters"
      onToggle={(e) => open(e.currentTarget.open)}
    >
      <summary>
        <ListFilter />
        筛选任务与成果 {selected > 0 && ' · ' + selected + ' 项'}
      </summary>
      {opened && (
        <>
          {' '}
          <input
            type="search"
            aria-label="搜索任务与成果"
            placeholder="搜索委派内容、任务编号、成果标题或正文"
            value={value.search}
            onChange={(e) => change({ ...value, search: e.target.value })}
          />
          <div className="resource-grid">
            {field(
              'project',
              '项目',
              Object.keys(data.projects),
              Object.fromEntries(
                Object.entries(data.projects).map(([k, p]) => [k, p.name]),
              ),
            )}
            {field(
              'expert',
              '专家',
              data.experts.map((e) => e.id),
            )}
            {field(
              'device',
              '设备',
              items.map((p) => p.device),
            )}
            {field(
              'executor',
              '执行器',
              items.map((p) => p.executor),
            )}
            {field(
              'state',
              '状态',
              [
                'queued',
                'running',
                'waiting',
                'unknown',
                'completed',
                'cancelled',
                'failed',
                'conflict',
              ],
              labels,
            )}
            {field('recent', '最近活动', ['3600', '86400', '604800'], {
              '3600': '近 1 小时',
              '86400': '近 24 小时',
              '604800': '近 7 天',
            })}
            {!sharing &&
              field('kind', '内容', ['artifact'], { artifact: '仅有成果' })}
            <button onClick={() => change(emptyFilters)}>清空筛选</button>
          </div>
          <small>按最近活动排序，设备和执行器以实际分派为准。</small>
        </>
      )}
    </details>
  )
}
