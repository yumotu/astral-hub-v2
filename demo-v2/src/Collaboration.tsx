import { PageAgent } from './PageAgent'
import { useState } from 'react'
import { UsersRound, ArrowUpRight, CopyPlus } from 'lucide-react'
import {
  api,
  id,
  useRead,
  type Artifact,
  type State,
  type Task,
  type Command,
} from './localApi'

type Role = 'read' | 'comment'
type Grant = {
  id: string
  project: string
  name: string
  state: 'active' | 'pending'
  role: Role
  items: Artifact[]
  total: number
  notes: { author: string; text: string }[]
}
export type Collaboration = {
  projects: Record<string, { tasks: string[]; proofs: Record<Role, string> }>
  members: Grant[]
  links: Record<
    string,
    {
      native: boolean
      origin: string | null
      copy: string | null
      proof: string | null
    }
  >
  receipts: Record<string, string>
}
type Manage = (cmd: Command) => Promise<string | undefined>
function Artifacts({ items }: { items: Artifact[] }) {
  return (
    <>
      {items.map((a, i) => (
        <section className="collab-result" key={i}>
          <strong>
            {items.length > 1 && <small>第 {i + 1} 份　</small>}
            {a.title} · v{a.version}
          </strong>
          <p>{a.body}</p>
        </section>
      ))}
    </>
  )
}
function Discussion({
  grant,
  submit,
  disabled,
  owner = false,
}: {
  grant: Grant
  submit: Manage
  disabled: boolean
  owner?: boolean
}) {
  const [text, write] = useState('')
  const [op, renew] = useState(id)
  const [busy, hold] = useState(false)
  if (grant.role === 'read' || !grant.items.length) return null
  return (
    <div className="discussion">
      <h3>项目讨论 · {grant.notes.length}</h3>
      {grant.notes.map((note, i) => (
        <p key={i}>
          <strong>合成 {note.author}　</strong>
          {note.text}
        </p>
      ))}
      <textarea
        aria-label="讨论内容"
        placeholder="仅此邀请的双方可见"
        disabled={busy || disabled}
        maxLength={4000}
        value={text}
        onChange={(e) => {
          write(e.target.value)
          renew(id())
        }}
      />
      <button
        className="primary"
        disabled={busy || disabled || !text.trim()}
        onClick={async () => {
          hold(true)
          try {
            if (
              await submit({
                action: owner ? 'member_reply' : 'member_comment',
                op,
                invite: grant.id,
                text,
              })
            ) {
              write('')
              renew(id())
            }
          } finally {
            hold(false)
          }
        }}
      >
        发布讨论
      </button>
    </div>
  )
}
export function Members({
  data,
  project,
  online,
  manage,
}: {
  data: State
  project: string
  online: boolean
  manage: Manage
}) {
  const [role, change] = useState<Role>('read')
  const [proof, preview] = useState('')
  const [revoking, revoke] = useState('')
  const [busy, hold] = useState(false)
  const state = data.collaboration!
  const scope = state.projects[project]
  const member = state.members.find((m) => m.project === project)
  const items = data.tasks
    .filter((t) => scope.tasks.includes(t.task_id))
    .map((t) => t.artifact!)
  async function save(c: Command) {
    hold(true)
    try {
      if (await manage(c)) {
        preview('')
        revoke('')
      }
    } finally {
      hold(false)
    }
  }
  const valid = online && proof === scope.proofs[role]
  return (
    <details className="members sheet">
      <summary>
        <UsersRound />
        成员与协作{' '}
        <small>
          {member
            ? member.state === 'active'
              ? '合成 B 已加入'
              : '等待合成 B 接受'
            : '仅自己'}
        </small>
      </summary>
      <p>
        仅邀请同一实例的合成 B
        查看已选版本。对话、偏好、设备、来源及新增成果保持私有。单项分享在「分享与撤销」中管理。
      </p>
      {member ? (
        <div>
          <strong>
            合成 B · {member.role === 'read' ? '只读' : '可讨论'} ·{' '}
            {member.total} 份授权
          </strong>
          <div>
            <a href={'/?member=' + member.id} target="_blank" rel="noopener">
              打开 B 的协作页 <ArrowUpRight />
            </a>
            <button
              disabled={!online || busy}
              onClick={() => revoke(member.id)}
            >
              撤销邀请或权限
            </button>
          </div>
          {revoking === member.id && (
            <div className="paper">
              <p>
                将关闭 B 的旧链接并移除双方讨论。独立的单项分享仍按原授权有效。
              </p>
              <button onClick={() => revoke('')}>保留权限</button>
              <button
                className="primary"
                disabled={!online || busy}
                onClick={() =>
                  save({ action: 'member_revoke', op: id(), invite: member.id })
                }
              >
                确认撤销成员
              </button>
            </div>
          )}
          {online && member.state === 'active' && (
            <>
              <small>
                当前可见 {member.items.length} 份 · 失效版本不再显示
              </small>
              <Discussion
                key={member.id}
                owner
                grant={member}
                submit={manage}
                disabled={busy}
              />
            </>
          )}
        </div>
      ) : !items.length ? (
        <small>还没有可邀请查看的成果</small>
      ) : (
        <>
          <select
            aria-label="成员权限"
            value={role}
            disabled={busy}
            onChange={(e) => {
              change(e.target.value as Role)
              preview('')
            }}
          >
            <option value="read">只读</option>
            <option value="comment">可讨论</option>
          </select>
          <button
            disabled={!online || busy}
            onClick={() => preview(scope.proofs[role])}
          >
            预览邀请 · {items.length} 份
          </button>
          {proof &&
            (valid ? (
              <div>
                <Artifacts items={items} />
                <button onClick={() => preview('')}>取消邀请</button>
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    save({
                      action: 'member_invite',
                      op: id(),
                      project,
                      role,
                      proof,
                    })
                  }
                >
                  确认邀请合成 B
                </button>
              </div>
            ) : (
              <p role="status">版本或连接已变化，请重新预览</p>
            ))}
        </>
      )}
    </details>
  )
}

export function Guest({ invite }: { invite: string }) {
  const path = '/api/member/' + encodeURIComponent(invite)
  const { data, status, refresh } = useRead<Grant>(path, true)
  const [error, warn] = useState('')
  const [search, find] = useState('')
  async function submit(command: Command) {
    try {
      const result = await api<{ target: string }>(path, command)
      warn('')
      await refresh()
      return result.target
    } catch {
      warn('未收到回执，请核对权限和最新讨论')
      await refresh()
    }
  }
  const visible = data?.items.filter((a) =>
    (a.title + a.body).includes(search.trim()),
  )
  return (
    <main className="viewer sheet collab-view">
      <div className="between">
        <small>星屿 · 合成 B · 项目协作</small>
        {data && <PageAgent scope={invite} />}
      </div>
      {!data ? (
        <p role="status">
          {status === '分享不可用' ? '邀请已失效或权限已撤销' : status}
        </p>
      ) : (
        <>
          <h2>{data.name}</h2>
          <small>
            {data.role === 'read' ? '只读' : '可讨论'} · 指定的 {data.total}{' '}
            份成果
          </small>
          {data.state === 'pending' ? (
            <div>
              <p>接受后只显示获准版本，项目中的其他资料保持私有。</p>
              <button
                className="primary"
                onClick={() =>
                  submit({ action: 'member_accept', op: id(), invite })
                }
              >
                接受邀请
              </button>
            </div>
          ) : (
            <>
              <p role="status">
                协作动态 · {data.items.length} 份可见成果 · {data.notes.length}{' '}
                条讨论
              </p>
              <input
                type="search"
                placeholder="搜索已授权成果"
                aria-label="搜索已授权成果"
                value={search}
                onChange={(e) => find(e.target.value)}
              />
              {visible?.length ? (
                <Artifacts items={visible} />
              ) : (
                <p>没有匹配的可见成果</p>
              )}
              <Discussion grant={data} submit={submit} disabled={false} />
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </main>
  )
}

function nativeUrl(key: string) {
  return '/?native=' + encodeURIComponent(key)
}
export function Trace({
  task,
  data,
  online,
  manage,
}: {
  task: Task
  data: State
  online: boolean
  manage?: Manage
}) {
  const link = data.collaboration?.links[task.task_id]
  const [proof, preview] = useState('')
  const [busy, hold] = useState(false)
  if (!link) return null
  return (
    <div className="trace">
      {online && link.origin ? (
        <a target="_blank" rel="noopener" href={nativeUrl(link.origin)}>
          回查原生会话 <ArrowUpRight />
        </a>
      ) : (
        <small>
          {link.native ? '原端不可用，已隐藏入口' : '此执行器不提供原生会话'}
        </small>
      )}
      {online && link.copy ? (
        <a target="_blank" rel="noopener" href={nativeUrl(link.copy)}>
          打开交接副本 <ArrowUpRight />
        </a>
      ) : (
        manage &&
        task.artifact &&
        link.proof && (
          <button disabled={!online} onClick={() => preview(link.proof!)}>
            <CopyPlus />
            预览交接副本
          </button>
        )
      )}
      {proof &&
        !link.copy &&
        manage &&
        (proof === link.proof && online && task.artifact ? (
          <section className="paper">
            <small>
              仅复制本版成果摘要，生成独立编号。不会续接原会话或重新执行。
            </small>
            <Artifacts items={[task.artifact]} />
            <button onClick={() => preview('')}>取消交接</button>
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                hold(true)
                try {
                  if (
                    await manage({
                      action: 'native_copy',
                      op: id(),
                      task: task.task_id,
                      version: task.artifact!.version,
                      proof,
                    })
                  )
                    preview('')
                } finally {
                  hold(false)
                }
              }}
            >
              确认创建副本
            </button>
          </section>
        ) : (
          <p>成果已变化，请重新核对</p>
        ))}
    </div>
  )
}

type RecordView = {
  id: string
  task: string
  project: string
  original: boolean
  artifact: Artifact | null
  text?: string
  time?: string
  device?: string
  sources?: string[]
  created: number
  origin?: string
}
export function Native({ session }: { session: string }) {
  const { data, status } = useRead<RecordView>(
    '/api/native/' + encodeURIComponent(session),
    true,
  )
  return (
    <main className="viewer sheet collab-view">
      <div className="between">
        <small>星屿 · 合成 A · 本机只读回查</small>
        {data && <PageAgent scope={session} />}
      </div>
      {!data ? (
        <p role="status">
          {status === '分享不可用'
            ? '原端或该版本已不可用，请返回任务重新核对'
            : status}
        </p>
      ) : (
        <>
          <h2>{data.original ? '原生会话' : '交接副本'}</h2>
          <small>
            {data.project} ·{' '}
            {data.original ? 'Native / ' + data.device : '新编号 · 非原生续接'}{' '}
            · {data.id}
          </small>
          {data.original ? (
            <>
              <section className="collab-result">
                <small>原始委派 · {data.time}</small>
                <p>{data.text}</p>
              </section>
              {data.sources?.length ? (
                data.sources.map((v, i) => <p key={i}>{v}</p>)
              ) : (
                <p>来源已失效</p>
              )}
            </>
          ) : (
            <>
              <p>复制于 {new Date(data.created * 1000).toLocaleString()}</p>
              {data.origin ? (
                <a href={nativeUrl(data.origin)}>查看原端</a>
              ) : (
                <p>原端不可用，仅展示获准摘要</p>
              )}
            </>
          )}
          {data.artifact ? (
            <Artifacts items={[data.artifact]} />
          ) : (
            <p>成果已失效</p>
          )}
          <a href={'/?task=' + data.task + '#tasks'}>返回对应任务</a>
        </>
      )}
    </main>
  )
}
