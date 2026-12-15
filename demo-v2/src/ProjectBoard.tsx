import { WorkspaceRuntime } from './WorkspaceRuntime'
import { WorkspaceGit } from './WorkspaceGit'
import { layoutKey } from './TaskTabs'
import { Members } from './Collaboration'
import { taskIndex, Pager } from './TaskIndex'
import { useState } from 'react'
import {
  GitBranch,
  ArrowUp,
  Columns2,
  FolderOpen,
  MessageSquarePlus,
} from 'lucide-react'
import { id, type Command, type State } from './localApi'

type Props = {
  initialProject?: string
  data: State
  mobile: boolean
  online: boolean
  manage: (cmd: Command) => Promise<string | undefined>
  openTerminal?: (space: string) => void
  openFiles?: (space: string) => void
  openTask: (key: string) => void
}

export function ProjectBoard({
  initialProject,
  data,
  mobile,
  online,
  manage,
  openTask,
  openFiles,
  openTerminal,
}: Props) {
  const slot = new URLSearchParams(location.search).has('window')
    ? layoutKey(data.chat, mobile) + '.board'
    : 'board.' + data.chat + (mobile ? '.phone' : '.desktop')
  const scopes: Record<string, string> = {
    p1: data.projects.p1.name,
    p2: data.projects.p2.name,
    solo: '独立对话',
    temp: '临时对话',
  }
  const [scope, setScope] = useState(() => {
    const saved = initialProject || localStorage.getItem(slot)
    return saved && Object.keys(scopes).includes(saved) ? saved : 'p1'
  })
  const [runtime, setRuntime] = useState(
    () => new URLSearchParams(location.search).get('runtime') || '',
  )
  const runtimeSpace =
    data.workspaceRuntime &&
    data.fileSpaces?.find((s) => s.id === runtime && s.project === scope)
  function openRuntime(key: string) {
    const url = new URL(location.href)
    if (key) {
      url.searchParams.set('runtime', key)
      localStorage.setItem(slot, scope)
    } else url.searchParams.delete('runtime')
    history.replaceState(null, '', url)
    setRuntime(key)
  }
  const [repo, inspect] = useState('')
  const worktree =
    data.workspaceGit &&
    data.fileSpaces?.find((s) => s.id === repo && s.project === scope)
  const [split, setSplit] = useState(
    () => !mobile && localStorage.getItem(slot + '.split') === 'yes',
  )
  const [selected, select] = useState(() => {
    const saved = localStorage.getItem(slot + '.thread')
    return data.board.some((t) => t.id === saved && t.project === scope)
      ? saved!
      : ''
  })
  const [draft, write] = useState('')
  const [temporary, keep] = useState<string[]>([])
  const [target, choose] = useState('p2')
  const [preview, show] = useState<Command>()
  const [busy, hold] = useState(false)
  const [operation, renew] = useState(id)
  const [search, find] = useState('')
  const rows = data.board.filter((t) => t.project === scope)
  const visible = rows.filter((t) =>
    t.messages.some((m) => m.includes(search.trim())),
  )
  const [taskPage, chooseTask] = useState('')
  const index = taskIndex(data, { project: scope }, taskPage)
  const tasks = index.items
  const current = rows.find((t) => t.id === selected)
  const temp = scope === 'temp'
  const entries = temp ? temporary : current?.messages || []
  const folders = data.workspaces[scope]
  const stale =
    preview &&
    preview.action === 'board_move' &&
    (!current || current.revision !== preview.revision)
  function switchTo(next: string, key = '') {
    inspect('')
    choose('p2')
    setScope(next)
    localStorage.setItem(slot, next)
    localStorage.setItem(slot + '.thread', next === 'temp' ? '' : key)
    select(key)
    find('')
    show(undefined)
    write('')
    renew(id())
  }
  async function save(cmd: Command) {
    hold(true)
    try {
      const key = await manage(cmd)
      if (key) {
        if (temp) keep([])
        switchTo(String(cmd.project), key)
      }
    } finally {
      hold(false)
    }
  }
  function submit() {
    const text = draft.trim()
    if (!text || busy || preview) return
    if (temp) {
      keep([...temporary, text])
      write('')
      renew(id())
      return
    }
    if (selected && !current) return
    void save(
      current
        ? {
            action: 'board_append',
            op: operation,
            thread: current.id,
            revision: current.revision,
            project: scope,
            text,
          }
        : {
            action: 'board_create',
            op: operation,
            thread: operation,
            project: scope,
            text: JSON.stringify([text]),
          },
    )
  }
  const full = JSON.stringify(entries).length > 4000
  if (runtimeSpace)
    return (
      <div className="scroll board" key={runtime}>
        <small>工作台 / 项目与对话 / {scopes[scope]}</small>
        <WorkspaceRuntime
          key={runtime + '.' + runtimeSpace.revision}
          space={runtimeSpace}
          data={data}
          online={online}
          close={() => openRuntime('')}
        />
      </div>
    )
  if (worktree)
    return (
      <div className="scroll board" key={repo}>
        <small>工作台 / 项目与对话 / {scopes[scope]}</small>
        <WorkspaceGit
          key={repo + '.' + worktree.revision}
          space={worktree}
          data={data}
          online={online}
          close={() => inspect('')}
        />
      </div>
    )
  return (
    <div className="scroll board">
      <div className="board-head">
        <div>
          <small>我的空间 / 工作台</small>
          <h2>项目与对话</h2>
        </div>
        {!mobile && (
          <button
            className="chip"
            aria-pressed={split}
            onClick={() => {
              localStorage.setItem(slot + '.split', split ? 'no' : 'yes')
              setSplit(!split)
            }}
          >
            <Columns2 />
            {split ? '收起分屏' : '分屏浏览'}
          </button>
        )}
      </div>
      <div className="board-switch">
        {Object.entries(scopes).map(([k, v]) => (
          <button
            key={k}
            disabled={busy || !!preview}
            aria-pressed={k === scope}
            onClick={() => switchTo(k)}
          >
            {v}
          </button>
        ))}
      </div>
      {data.collaboration?.projects[scope] && (
        <Members
          key={scope}
          data={data}
          project={scope}
          online={online}
          manage={manage}
        />
      )}
      <div className={split ? 'board-grid divided' : 'board-grid'}>
        <div>
          {folders && (
            <section className="sheet">
              <h3>
                <FolderOpen /> {scopes[scope]}{' '}
                <small> · {folders.length} 个工作区</small>
              </h3>
              {folders.length === 0 ? (
                <p>未关联目录，可直接开始对话。</p>
              ) : (
                folders.map((f) => {
                  const binding = data.fileSpaces?.find(
                    (s) =>
                      s.project === scope &&
                      s.device === f.device &&
                      s.workspace === f.workspace &&
                      s.repo === f.repo &&
                      s.branch === f.branch &&
                      s.folder === f.folder,
                  )
                  const runtimeCount =
                    binding && data.workspaceRuntime?.[binding.id]
                  return (
                    <div className="binding" key={f.device + ':' + f.workspace}>
                      <strong>{f.folder}</strong>
                      <small>
                        {f.device} / {f.workspace} · {f.repo} / {f.branch}
                      </small>
                      {runtimeCount &&
                        (runtimeCount.active > 0 ||
                          runtimeCount.pending > 0) && (
                          <small className="runtime-summary">
                            运行中 {runtimeCount.active} · 待处理{' '}
                            {runtimeCount.pending}
                          </small>
                        )}
                      <div
                        className={
                          data.workspaceRuntime ? 'workspace-tools' : undefined
                        }
                      >
                        {openFiles && binding && (
                          <button
                            disabled={busy || !!preview}
                            onClick={() => openFiles(binding.id)}
                          >
                            查看文件
                          </button>
                        )}
                        {data.workspaceGit && binding && (
                          <button
                            disabled={busy || !!preview}
                            aria-label={
                              'Git 变更 · ' + f.device + ' / ' + f.workspace
                            }
                            onClick={() => inspect(binding.id)}
                          >
                            <GitBranch />
                            Git 变更
                          </button>
                        )}
                        {data.workspaceRuntime && binding && (
                          <button
                            disabled={busy || !!preview}
                            aria-label={
                              '进程与服务 · ' + f.device + ' / ' + f.workspace
                            }
                            onClick={() => openRuntime(binding.id)}
                          >
                            进程与服务
                          </button>
                        )}
                        {openTerminal && binding && (
                          <button
                            disabled={busy || !!preview}
                            onClick={() => openTerminal(binding.id)}
                          >
                            终端作业
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
              {!!tasks.length && (
                <small>
                  {index.total} 项任务 · {index.artifacts} 份成果
                </small>
              )}
              {tasks.map((t) => (
                <button
                  disabled={busy || !!preview}
                  key={t.task_id}
                  onClick={() => openTask(t.task_id)}
                >
                  查看任务 · {t.expert} / {t.task_id.slice(0, 6)}
                </button>
              ))}
              <Pager index={index} select={chooseTask} />
            </section>
          )}
          {!temp && (
            <section className="sheet">
              <div className="board-head">
                <h3>对话 · {visible.length}</h3>
                <button
                  disabled={busy || !!preview}
                  onClick={() => switchTo(scope)}
                >
                  <MessageSquarePlus />
                  新建对话
                </button>
              </div>
              <input
                type="search"
                placeholder="搜索当前范围"
                aria-label="搜索当前范围"
                value={search}
                onChange={(e) => find(e.target.value)}
              />
              {visible.map((t) => (
                <button
                  className="local-row"
                  key={t.id}
                  disabled={busy || !!preview}
                  aria-pressed={selected === t.id}
                  onClick={() => switchTo(scope, t.id)}
                >
                  {t.messages[0].slice(0, 30)}
                  <small>{t.messages.length} 条</small>
                </button>
              ))}
              {!visible.length && (
                <p>{search ? '未找到匹配内容' : '这里还没有对话'}</p>
              )}
            </section>
          )}
          {temp && (
            <section className="sheet">
              <h3>仅本页可见</h3>
              <p>
                刷新或离开「项目与对话」会清空临时内容。转存前不会写入历史或长期记忆。
              </p>
              <button
                disabled={busy || !!preview || !temporary.length}
                onClick={() => {
                  keep([])
                  write('')
                  renew(id())
                }}
              >
                清空临时对话
              </button>
            </section>
          )}
        </div>
        <section className="sheet board-chat">
          <small>{scopes[scope]} · 仅自己可见</small>
          <h3>{entries[0]?.slice(0, 32) || '开始新对话'}</h3>
          {selected && !current ? (
            <p role="alert">对话归属已变化，请重新选择。</p>
          ) : (
            <>
              {entries.map((m, i) => (
                <p className="board-message" key={i}>
                  {m}
                </p>
              ))}
              {!entries.length && (
                <p>写下第一条合成消息。此处只记录消息，不调用模型。</p>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  submit()
                }}
              >
                <input
                  aria-label="对话内容"
                  placeholder="输入合成消息…"
                  maxLength={500}
                  value={draft}
                  disabled={busy || !!preview}
                  onChange={(e) => {
                    write(e.target.value)
                    renew(id())
                  }}
                />
                <button
                  className="primary"
                  aria-label="记录消息"
                  disabled={
                    busy || !!preview || !draft.trim() || (!temp && !online)
                  }
                >
                  <ArrowUp />
                </button>
              </form>
              {(temp || scope === 'solo') && entries.length > 0 && !preview && (
                <div className="board-transfer">
                  <select
                    aria-label="转入范围"
                    value={target}
                    onChange={(e) => choose(e.target.value)}
                  >
                    {Object.entries(scopes)
                      .filter(([k]) => k !== 'temp' && (temp || k !== 'solo'))
                      .map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                  </select>
                  <button
                    disabled={!online || busy || !!draft || (temp && full)}
                    onClick={() =>
                      show(
                        temp
                          ? {
                              action: 'board_create',
                              op: operation,
                              thread: operation,
                              project: target,
                              text: JSON.stringify(temporary),
                            }
                          : {
                              action: 'board_move',
                              op: operation,
                              thread: current!.id,
                              project: target,
                              revision: current!.revision,
                            },
                      )
                    }
                  >
                    {temp ? '预览转存' : '预览移入'}
                  </button>
                  {temp && full && <p>内容超过转存上限，仍保留在本页。</p>}
                  {draft && <p>请先记录或清空输入框中的草稿。</p>}
                </div>
              )}
            </>
          )}
          {preview && (
            <div className="board-preview">
              <h3>
                {scopes[scope]} → {scopes[String(preview.project)]}
              </h3>
              {stale ? (
                <p role="alert">对话已更新，请取消后重新预览。</p>
              ) : (
                <p>
                  共 {entries.length}{' '}
                  条，保存到本地历史，仅自己可见。不会共享私人记忆、目录或设备权限。
                  {temp ? '转存后清空临时区。' : '移入后从独立对话移除。'}
                </p>
              )}
              <button disabled={busy} onClick={() => show(undefined)}>
                取消
              </button>
              <button
                className="primary"
                disabled={!online || busy || !!stale}
                onClick={() => save(preview)}
              >
                {temp ? '确认转存' : '确认移入'}
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
