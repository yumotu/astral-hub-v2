import { useState } from 'react'
import {
  BookOpen,
  ChevronRight,
  Copy,
  History,
  NotebookPen,
  UserRound,
} from 'lucide-react'
import {
  id,
  type Command,
  type Preference,
  type Scope,
  type State,
  type Template,
} from './localApi'

export function preference(data: State, scope: Scope) {
  return data.preferences.find(
    (p) => p.expert === scope.expert && p.project === scope.project,
  )
}

export function ScopePicker({
  data,
  scope,
  choose,
}: {
  data: State
  scope: Scope
  choose: (next: Scope) => void
}) {
  return (
    <div className="scope-picker">
      <label>
        执行专家
        <select
          value={scope.expert}
          onChange={(e) => choose({ ...scope, expert: e.target.value })}
        >
          {data.experts.map((e) => (
            <option key={e.id} value={e.id}>
              资料研究员 · {e.id}
            </option>
          ))}
        </select>
      </label>
      <label>
        项目范围
        <select
          value={scope.project}
          onChange={(e) => choose({ ...scope, project: e.target.value })}
        >
          {Object.entries(data.projects).map(([k, v]) => (
            <option key={k} value={k}>
              {v.name} · {k}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}

type Manage = (c: Command) => Promise<string | undefined>
const status: Record<string, string> = {
  active: '生效中',
  replaced: '已更正',
  deleted: '已删除',
  revoked: '已撤销',
  expired: '已过期',
}
const time = (s: number) =>
  new Date(s * 1000).toLocaleString('zh-CN', { hour12: false })

function PreferenceCard({
  item,
  scope,
  data,
  manage,
}: {
  item?: Preference
  scope: Scope
  data: State
  manage: Manage
}) {
  const [editing, edit] = useState(false)
  const [text, type] = useState(item?.text || '')
  const [rights, allow] = useState(item?.rights || 1)
  const [days, retain] = useState(7)
  const [confirm, ask] = useState('')
  const [busy, wait] = useState(false)
  async function submit(action: string) {
    wait(true)
    try {
      const cmd: Command = {
        op: id(),
        action,
        ...scope,
        revision: item?.revision ?? 0,
      }
      if (action === 'preference')
        Object.assign(cmd, {
          rights,
          text: text.trim(),
          expires: data.now + days * 86400,
        })
      await manage(cmd)
    } finally {
      wait(false)
    }
  }
  return (
    <section className="sheet">
      <div className="between">
        <h3>
          <NotebookPen />
          项目偏好
        </h3>
        <small>
          {item ? status[item.status] + ' · v' + item.revision : '尚未记录'}
        </small>
      </div>
      <small>
        来源为本人填写 · 仅 {scope.project} / {scope.expert} · 设备感知关闭
      </small>
      {!editing ? (
        <>
          {item?.text ? (
            <div className="paper">
              <p>{item.text}</p>
              <small>
                {item.rights & 4 ? '委派时可选用' : '仅本人查看'} ·{' '}
                {time(item.expires)} 到期
              </small>
            </div>
          ) : (
            <p>未使用偏好时，专家只整理本次确认的两份摘要。</p>
          )}
          {!confirm && (
            <>
              <button className="primary" onClick={() => edit(true)}>
                {item?.text ? '更正偏好' : '添加偏好'}
              </button>
              {item?.text && (
                <button onClick={() => ask('revoke')}>撤销偏好</button>
              )}
              {item && item.status !== 'deleted' && (
                <button onClick={() => ask('delete')}>删除偏好</button>
              )}
            </>
          )}
          {confirm && (
            <div className="paper">
              <p>
                {scope.project} · {scope.expert} 的偏好正文将移除，已关联的{' '}
                {
                  data.tasks.filter(
                    (t) =>
                      t.project === scope.project &&
                      t.expert === scope.expert &&
                      t.revision > 0,
                  ).length
                }{' '}
                项任务不再显示此偏好。仅保留版本和操作记录。
              </p>
              <button onClick={() => ask('')}>返回</button>
              <button
                className="primary"
                disabled={busy}
                onClick={() => submit(confirm)}
              >
                {confirm === 'delete' ? '确认删除' : '确认撤销'}
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <textarea
            aria-label="偏好内容"
            placeholder="例如，先核对桌面端的访谈结论"
            rows={2}
            maxLength={300}
            value={text}
            onChange={(e) => type(e.target.value)}
          />
          <div className="rights">
            {['允许读取', '允许留存', '交给本专家', '发送给模型'].map(
              (name, i) => (
                <label key={name}>
                  <input
                    type="checkbox"
                    checked={!!(rights & (1 << i))}
                    onChange={() => allow(rights ^ (1 << i))}
                  />
                  {name}
                </label>
              ),
            )}
          </div>
          <small>
            仅记录许可，本机不会外发。保存需读取和留存许可，更正后旧版本失效。
          </small>
          <label className="between">
            保留期限
            <select
              value={days}
              onChange={(e) => retain(Number(e.target.value))}
            >
              {[1, 7, 30].map((n) => (
                <option key={n} value={n}>
                  {n} 天
                </option>
              ))}
            </select>
          </label>
          <button
            onClick={() => {
              edit(false)
              type(item?.text || '')
              allow(item?.rights || 1)
              retain(7)
            }}
          >
            取消
          </button>
          <button
            className="primary"
            disabled={busy || !text.trim() || (rights & 3) !== 3}
            onClick={() => submit('preference')}
          >
            保存偏好
          </button>
        </>
      )}
      {item && (
        <details>
          <summary>
            <History />
            修订记录
          </summary>
          {item.history.map((h) => (
            <p key={h.revision}>
              v{h.revision} · {status[h.status]} · {time(h.changed)}
            </p>
          ))}
        </details>
      )}
    </section>
  )
}

function TemplateCard({
  template,
  manage,
  pick,
}: {
  template: Template
  manage: Manage
  pick: (expert: string) => void
}) {
  const [raw, set] = useState(JSON.stringify(template, null, 2))
  const [op, reset] = useState(id)
  const [busy, wait] = useState(false)
  let parsed: Template | undefined
  try {
    const value = JSON.parse(raw)
    if (
      Object.keys(value).sort().join() === 'capability,instruction,version' &&
      value.version === 1 &&
      ['compare', 'summarize'].includes(value.capability) &&
      ['concise', 'cited'].includes(value.instruction)
    )
      parsed = value
  } catch {
    /* Show invalid input without applying it. */
  }
  function change(value: string) {
    set(value)
    reset(id())
  }
  async function create() {
    wait(true)
    try {
      const target = await manage({ action: 'import', op, template: raw })
      if (target) pick(target)
    } finally {
      wait(false)
    }
  }
  return (
    <details className="sheet">
      <summary>
        <Copy />
        导出模板与创建副本
      </summary>
      <p>
        复制框内的模板，或粘贴其他模板。导入会创建独立专家，不带入记忆、文件和授权。
      </p>
      <textarea
        aria-label="模板 JSON"
        rows={5}
        value={raw}
        maxLength={4000}
        onChange={(e) => change(e.target.value)}
      />
      <button onClick={() => change(JSON.stringify(template, null, 2))}>
        恢复当前模板
      </button>
      {parsed ? (
        <>
          <div className="scope-picker">
            <label>
              能力
              <select
                value={parsed.capability}
                onChange={(e) =>
                  change(
                    JSON.stringify(
                      { ...parsed, capability: e.target.value },
                      null,
                      2,
                    ),
                  )
                }
              >
                <option value="summarize">整理摘要</option>
                <option value="compare">分项对照</option>
              </select>
            </label>
            <label>
              指令
              <select
                value={parsed.instruction}
                onChange={(e) =>
                  change(
                    JSON.stringify(
                      { ...parsed, instruction: e.target.value },
                      null,
                      2,
                    ),
                  )
                }
              >
                <option value="concise">简洁表述</option>
                <option value="cited">标注来源</option>
              </select>
            </label>
          </div>
          <button className="primary" disabled={busy} onClick={create}>
            导入为新专家
          </button>
        </>
      ) : (
        <p role="alert">模板无效，仅接受版本 1 的能力和指令。</p>
      )}
    </details>
  )
}

export function ExpertPanel({
  data,
  scope,
  choose,
  manage,
  open,
  online,
}: {
  data: State
  scope: Scope
  choose: (s: Scope) => void
  manage: Manage
  open: () => void
  online: boolean
}) {
  const item = preference(data, scope)
  const current = data.experts.find((e) => e.id === scope.expert)
  if (!current || !online)
    return <div className="sheet">正在核对专家与授权范围…</div>
  const template = current.template
  return (
    <div className="scroll">
      <div className="reading expert-panel">
        <section className="sheet">
          <h2>
            <UserRound />
            资料研究员 · {scope.expert}
          </h2>
          <small>
            模板 v{template.version} ·{' '}
            {template.capability === 'compare' ? '分项对照' : '整理摘要'} ·{' '}
            {template.instruction === 'cited' ? '标注来源' : '简洁表述'}
          </small>
          <ScopePicker data={data} scope={scope} choose={choose} />
          <p>
            <BookOpen />
            此处管理偏好，不改变对话专家
          </p>
          <button onClick={open}>
            查看获准任务
            <ChevronRight />
          </button>
        </section>
        <PreferenceCard
          key={[scope.expert, scope.project, item?.revision, item?.status].join(
            ':',
          )}
          item={item}
          scope={scope}
          data={data}
          manage={manage}
        />
        <TemplateCard
          key={scope.expert}
          template={template}
          manage={manage}
          pick={(expert) => choose({ ...scope, expert })}
        />
      </div>
    </div>
  )
}
