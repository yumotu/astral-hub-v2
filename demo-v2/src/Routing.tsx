import { useState } from 'react'
import { Route, SlidersHorizontal } from 'lucide-react'
import {
  id,
  type Command,
  type Dimensions,
  type Resource,
  type State,
  type Task,
} from './localApi'

const labels = {
  provider: '供应商',
  model: '模型',
  executor: '执行器',
  device: '设备',
}
const fields = Object.keys(labels) as (keyof Dimensions)[]
export const localChoices = {
  provider: 'auto',
  model: 'auto',
  executor: 'auto',
  device: 'auto',
  reach: 'local',
}
export const defaults = { ...localChoices, priority: 'cost', budget: 8 }

function name(item: Resource) {
  return [item.provider + ' / ' + item.model, item.executor, item.device].join(
    ' · ',
  )
}

// A preview only. The host checks the full policy again under the claim lock.
export function forecast(data: State, draft: Command) {
  const flexible =
    draft.project === 'p2' && !draft.revision && draft.mode === 'read'
  const extended = flexible && draft.reach === 'extended'
  const pool = data.routing.items.filter(
    (p) =>
      (extended || p.provider === 'Local') &&
      (draft.mode === 'read' || (p.writable && p.device === 'd1')),
  )
  const matching = (p: Resource, except?: keyof Dimensions) =>
    fields.every(
      (k) => k === except || draft[k] === 'auto' || draft[k] === p[k],
    )
  const choices = pool
    .filter((p) => matching(p))
    .sort((a, b) =>
      draft.priority === 'speed'
        ? a.latency - b.latency || a.cost - b.cost
        : a.cost - b.cost || a.latency - b.latency,
    )
  const budget = Number(draft.budget)
  const allowed = choices.filter((p) => p.cost <= budget)
  const first = allowed[0]
  const next = allowed.find((p) => !p.unavailable)
  const error =
    !Number.isInteger(budget) || budget < 0 || budget > 100
      ? '请输入 0 到 100 的整数预算'
      : !choices.length
        ? '当前组合不可用，请检查设备和写入权限'
        : !first
          ? '预算不足，至少需要 ' + choices[0].cost + ' 点'
          : !allowed.some((p) => p.selectable)
            ? first.unavailable
            : ''
  const canWrite =
    !extended && choices.some((p) => p.writable && p.device === 'd1')
  return { flexible, matching, pool, first, next, error, canWrite }
}

export function ResourcePicker({
  data,
  draft,
  update,
  quote,
}: {
  data: State
  draft: Command
  update: (next: Command) => void
  quote: ReturnType<typeof forecast>
}) {
  const { flexible, matching, pool, first, next, error } = quote
  const change = (patch: Partial<typeof defaults>) =>
    update({ ...draft, ...patch, op: id() })
  return (
    <div className="route-picker">
      <details>
        <summary>
          <SlidersHorizontal />
          资源与路由{' '}
          <small>
            {draft.reach === 'local' ? '仅本地' : '含模拟外部资源'} ·{' '}
            {draft.budget} 点
          </small>
        </summary>
        <div className="resource-grid">
          <label>
            资源范围
            <select
              aria-label="资源范围"
              value={draft.reach}
              disabled={!flexible}
              onChange={(e) =>
                change({ ...localChoices, reach: e.target.value })
              }
            >
              <option value="local">仅本地</option>
              {flexible && <option value="extended">允许模拟外部资源</option>}
            </select>
          </label>
          <label>
            路由策略
            <select
              aria-label="路由策略"
              value={draft.priority}
              onChange={(e) => change({ priority: e.target.value })}
            >
              <option value="cost">成本优先</option>
              <option value="speed">速度优先</option>
            </select>
          </label>
          {fields.map((field) => (
            <label key={field}>
              {labels[field]}
              <select
                aria-label={labels[field]}
                value={draft[field]}
                onChange={(e) => change({ [field]: e.target.value })}
              >
                <option value="auto">自动</option>
                {[
                  ...new Set(
                    pool
                      .map((p) => p[field])
                      .concat(
                        draft[field] === 'auto' ? [] : [String(draft[field])],
                      ),
                  ),
                ].map((value) => {
                  const options = pool.filter(
                    (p) => matching(p, field) && p[field] === value,
                  )
                  const disabled = !options.some((p) => p.selectable)
                  return (
                    <option key={value} value={value} disabled={disabled}>
                      {value}
                      {field === 'provider'
                        ? ' · ' + pool.find((p) => p.provider === value)?.kind
                        : ''}
                      {disabled ? ' · 不可用' : ''}
                    </option>
                  )
                })}
              </select>
            </label>
          ))}
          <label>
            单次预算（点）
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              aria-label="单次预算"
              value={draft.budget}
              onChange={(e) => change({ budget: Number(e.target.value) })}
            />
          </label>
          <button onClick={() => change(defaults)}>恢复默认</button>
        </div>
        <small>
          {flexible
            ? '外部资源仅在本机模拟，实际外发 0 次。'
            : '此项目、偏好或写入动作仅允许本地资源。'}{' '}
          手选项固定，自动项可在预算内切换。
        </small>
      </details>
      <div className="route-note" aria-live="polite">
        {error ? (
          <span role="alert">{error}</span>
        ) : (
          <>
            {next && (
              <div>
                预计 {name(next)}
                <small>
                  {next.kind} · {next.writable ? '写入需审批' : '只读'} ·{' '}
                  {next.cost} 点 · 约 {next.latency} ms
                </small>
              </div>
            )}
            {first.unavailable && (
              <span className="hold">
                {first.unavailable} ·{' '}
                {next ? '预计切换至可用资源' : '确认后排队等待'}
              </span>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export function RouteReceipt({ task }: { task: Task }) {
  const r = task.route
  if (!r) return <p>缺少路由记录，用量未知</p>
  const p = r.path,
    policy = r.policy
  const pinned = fields
    .filter((k) => policy[k] !== 'auto')
    .map((k) => policy[k])
  const held =
    r.blocked &&
    !task.cancel_requested &&
    ['queued', 'running', 'waiting'].includes(task.state)
  return (
    <section className="route-note" aria-label="实际路由">
      <div className="route-title">
        <Route />
        {p ? name(p) : '尚未分派'}
      </div>
      <small>
        {p && p.kind + ' · '}
        {policy.reach === 'local' ? '仅本地' : '允许模拟外部资源'} ·{' '}
        {policy.priority === 'cost' ? '成本优先' : '速度优先'}
        {pinned.length ? ' · 固定 ' + pinned.join(' / ') : ''}
      </small>
      <small>
        调用{' '}
        {p && task.calls === 0 && r.missing ? '未知' : (task.calls ?? '未知')}{' '}
        次 · 用量{' '}
        {r.cost === null ? '未知（' + r.missing + '）' : r.cost + ' 点'} · 预算{' '}
        {policy.budget} 点 · 外发 0 次{p && ' · 计价 ' + p.priceVersion}
      </small>
      {held && <div className="hold">等待恢复 · {r.blocked}</div>}
      {r.reason && <div>切换原因 · {r.reason}</div>}
    </section>
  )
}

export function Scenario({
  ctx,
  manage,
}: {
  ctx: { data: State; online: boolean }
  manage: (c: Command) => Promise<string | undefined>
}) {
  const { scene, scenes, revision, items, limit, remaining, cooldown } =
    ctx.data.routing
  const [busy, setBusy] = useState(false)
  return (
    <details className="scenarios">
      <summary>
        <Route />
        资源仿真 · {scenes[scene]}
      </summary>
      <div className="resource-grid">
        <label>
          本机双端共用
          <select
            aria-label="仿真场景"
            value={scene}
            disabled={!ctx.online || busy}
            onChange={async (e) => {
              setBusy(true)
              try {
                await manage({
                  action: 'route_scene',
                  op: id(),
                  scene: e.target.value,
                  revision,
                })
              } finally {
                setBusy(false)
              }
            }}
          >
            {Object.entries(scenes).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <small>
          分配剩余 {remaining} / {limit} 次 · 间隔 {cooldown} 秒<br />
          所有价格、延迟和能力均为合成值
        </small>
      </div>
      {items.map((p) => (
        <div className="resource-item" key={p.id}>
          <span>{name(p)}</span>
          <small>
            {p.kind} · {p.cost} 点 ·{' '}
            {p.unavailable || (p.writable ? '写入需审批' : '只读')}
          </small>
        </div>
      ))}
    </details>
  )
}
