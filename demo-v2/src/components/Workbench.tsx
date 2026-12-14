import React, { useState } from 'react'
import {
  ArrowUpRight,
  Check,
  FileText,
  ListChecks,
  Inbox,
  Users,
  Share2,
  Terminal,
  Clock3,
  FolderOpen,
} from 'lucide-react'
import {
  useModel,
  labels,
  sources,
  originals,
  result,
  template,
  update,
  control,
  checkReceipt,
  delegate,
  inject,
  share,
} from '../mock'
import type { TaskItem } from '../types/astral'

export function Sources() {
  return (
    <div className="sources">
      {sources.map((source, i) => (
        <details key={source}>
          <summary>
            <FileText />
            {source}
          </summary>
          <p>{originals[i]}</p>
        </details>
      ))}
    </div>
  )
}

export function Experts() {
  const s = useModel()
  const [scope, select] = useState('e1/p1')
  const [exported, show] = useState(false)
  if (s.scene === 'S02') return <p>暂无专家或偏好</p>
  const pref = scope === 'e1/p1' && s.preference
  return (
    <div className="sheet">
      <h3>
        <Users />
        资料研究员
      </h3>
      <p>同一模板 · 两个独立专家</p>
      <div className="tools">
        {['e1/p1', 'e1/p2', 'e2/p1'].map((id) => (
          <button
            key={id}
            aria-pressed={scope === id}
            onClick={() => select(id)}
          >
            {id}
          </button>
        ))}
      </div>
      <div className="paper">
        {pref ? (
          <details>
            <summary>{pref} · 查看来源</summary>user-a 在项目 p1 为 e1
            保存的偏好
          </details>
        ) : (
          '暂无项目偏好'
        )}
      </div>
      {scope === 'e1/p1' && !pref && (
        <button
          className="primary"
          onClick={() =>
            update((m) => {
              m.preference = '先列结论，再列依据'
            })
          }
        >
          仅为 e1 / p1 保存偏好
        </button>
      )}
      <button onClick={() => show(!exported)}>导出模板</button>
      {exported && (
        <div className="paper">
          <p>{JSON.stringify(template)}</p>
          <a
            download="研究员.json"
            href={
              'data:application/json;charset=utf-8,' +
              encodeURIComponent(JSON.stringify(template))
            }
          >
            下载 JSON
          </a>
        </div>
      )}
    </div>
  )
}
export function Share() {
  const s = useModel()
  const [confirm, ask] = useState<boolean | null>(null)
  if (!s.tasks[0]?.artifactId) return <p>暂无可分享的成果</p>
  const active = !!s.share?.active
  return (
    <div className="sheet">
      <h3>
        <Share2 />
        成果分享
      </h3>
      <p>{active ? '已分享给 user-b · 版本 1' : '仅自己可见'}</p>
      {confirm === null || confirm === active ? (
        <button onClick={() => ask(!active)}>
          {active ? '撤销分享' : '预览分享'}
        </button>
      ) : (
        <div className="paper">
          <b>
            {confirm
              ? '分享给 user-b · 版本 1 · 10 分钟有效'
              : '撤销 user-b 对此版本的访问？'}
          </b>
          {confirm && <p>{result}</p>}
          <button onClick={() => ask(null)}>返回</button>
          <button
            className="primary"
            onClick={() => {
              share(confirm)
              ask(null)
            }}
          >
            {confirm ? '确认分享' : '确认撤销'}
          </button>
        </div>
      )}
      {s.share && (
        <a target="_blank" rel="noopener" href={'#share=' + s.share.id}>
          以 user-b 打开{active ? '分享' : '旧'}链接 <ArrowUpRight />
        </a>
      )}
    </div>
  )
}

export function Viewer({ id }: { id: string }) {
  const s = useModel()
  const [blocked, set] = useState(false)
  const [, redraw] = useState(0)
  React.useEffect(() => {
    if (!s.share?.active) return
    const timer = setTimeout(
      () => redraw((x) => x + 1),
      Math.max(0, s.share.expires - Date.now() + 1),
    )
    return () => clearTimeout(timer)
  }, [s.share])
  return (
    <main className="viewer sheet">
      <small>星屿　/　user-b</small>
      {s.share?.active && s.share.id === id && s.share.expires > Date.now() ? (
        <>
          <h2>研究摘要</h2>
          <p>{result}</p>
          <button onClick={() => set(true)}>尝试查看其他文件</button>
          {blocked && <p>无权访问其他文件</p>}
        </>
      ) : (
        <h2>分享不可用</h2>
      )}
    </main>
  )
}

export function Recovery() {
  const s = useModel()
  if (s.scene !== 'S03' && s.scene !== 'S04') return null
  return (
    <div className="sheet">
      <h3>
        <Terminal />
        {s.scene === 'S03' ? '操作核对' : '乱序回放'}
      </h3>
      {s.scene === 'S03' ? (
        <>
          <p>
            {s.lost ? '待核对 · 首个回执丢失' : '已找回原任务 t1'} · 模拟执行{' '}
            {s.executions} 次
          </p>
          {s.lost ? (
            <button onClick={checkReceipt}>核对回执</button>
          ) : (
            <>
              <button onClick={() => delegate(s.request)}>重复提交 o1</button>
              <button onClick={() => delegate('更改内容')}>
                修改内容重用 o1
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <button onClick={() => inject(5)}>注入迟到 5</button>
          <button onClick={() => inject(6)}>重复完成 6</button>
        </>
      )}
      <p role="status">{s.logs[0]?.text}</p>
    </div>
  )
}
function Approval({ t }: { t: TaskItem }) {
  const s = useModel()
  const [choice, ask] = useState<Parameters<typeof control>[0] | null>(null)
  if (s.pending)
    return (
      <div className="paper">
        <p>{s.pending.kind}请求已发出 · 待核对</p>
        <button onClick={checkReceipt}>核对回执</button>
        {s.pending.kind === '取消任务' && t.status === 'running' && (
          <button onClick={() => inject(6)}>模拟完成先到</button>
        )}
      </div>
    )
  if (t.status === 'completed' || t.status === 'cancelled') return null
  if (choice)
    return (
      <div className="paper">
        <p>
          确认{choice}？
          {choice === '批准' ? '本次允许写入共享笔记。' : '将停止后续动作。'}
        </p>
        <button onClick={() => ask(null)}>关闭确认</button>
        <button
          className="primary"
          onClick={() => {
            control(choice)
            ask(null)
          }}
        >
          确认{choice}
        </button>
      </div>
    )
  return (
    <div>
      {t.status === 'waiting_approval' && (
        <>
          <p>请求写入 p1 共享笔记，项目成员可见。</p>
          <button className="primary" onClick={() => ask('批准')}>
            批准
          </button>
          <button onClick={() => ask('拒绝')}>拒绝</button>
        </>
      )}
      <button onClick={() => ask('取消任务')}>取消任务</button>
    </div>
  )
}

export function TaskCard({ t, back }: { t: TaskItem; back: () => void }) {
  const s = useModel()
  return (
    <section className="sheet task" data-task={t.id}>
      <div className="between">
        <small>
          {t.projectId}　/　{t.expertName}
        </small>
        <span className="badge" data-status={t.status}>
          {labels[t.status]}
        </span>
      </div>
      <h2>{t.title}</h2>
      <small className="font-mono-num">
        {t.id} · {t.runId} · seq {t.seq} · {t.updatedAt}
      </small>
      {t.id === 't1' && (
        <>
          <p>{s.request}</p>
          {t.artifactId && (
            <div className="paper">
              <h3>
                <Check />
                对照结论 · {t.artifactId}
              </h3>
              <p>{result}</p>
              <Sources />
            </div>
          )}
          <Approval t={t} />
          <button onClick={back}>
            回到对话 <ArrowUpRight />
          </button>
        </>
      )}
    </section>
  )
}
export function Tasks({ back }: { back: () => void }) {
  const s = useModel()
  return (
    <>
      <Recovery />
      {s.lost ? null : s.tasks.length ? (
        s.tasks.map((t) => <TaskCard t={t} key={t.id} back={back} />)
      ) : (
        <>
          <div className="sheet empty">
            <Inbox size={36} />
            <h2>暂无任务</h2>
            <p>
              {s.scene === 'S02'
                ? '尚未连接设备'
                : '在个人助手中确认委派后，任务会出现在这里。'}
            </p>
            <button onClick={back}>
              前往个人助手 <ArrowUpRight />
            </button>
          </div>
          {s.scene === 'S01' && (
            <div className="sheet">
              <h3>
                <FolderOpen />
                交互研究 · 项目资料
              </h3>
              <Sources />
            </div>
          )}
        </>
      )}
    </>
  )
}
export function DesktopWorkbench({
  tab,
  setTab,
  back,
}: {
  tab: number
  setTab: (tab: number) => void
  back: () => void
}) {
  const s = useModel()
  const tabs = ['任务与成果', '专家与记忆', '分享与撤销']
  const icons = [ListChecks, Users, Share2]
  return (
    <div className="column">
      <div className="worktabs">
        {tabs.map((name, i) => {
          const Icon = icons[i]
          return (
            <button
              key={name}
              aria-pressed={tab === i}
              onClick={() => setTab(i)}
            >
              <Icon />
              {name}
            </button>
          )
        })}
      </div>
      <div className="scroll">
        {tab === 0 ? (
          <Tasks back={back} />
        ) : tab === 1 ? (
          <Experts />
        ) : (
          <Share />
        )}
      </div>
      <details className="audit" open>
        <summary>
          <Clock3 />
          事件与回执 <small>{s.logs.length} 条</small>
        </summary>
        <div>
          {!s.logs.length && <p>等待首次操作</p>}
          {s.logs.map((l, i) => (
            <p key={i}>
              <code>
                {l.time}　{l.op} · t1 / r1 · {l.seq}
              </code>
              　{l.text}
            </p>
          ))}
        </div>
      </details>
    </div>
  )
}
