import { useRef, useState } from 'react'
import {
  ChevronDown,
  FolderOpen,
  Package,
  ShieldCheck,
  Check,
  CircleAlert,
  Mail,
  CalendarDays,
} from 'lucide-react'
import {
  api,
  id,
  type Extension,
  type Command,
  type Manifest,
  type InstalledApp,
  type Grant,
  type TileCatalog,
} from './localApi'
import sampleOne from '../../fixtures/apps/brief-v1.json'
import sampleTwo from '../../fixtures/apps/brief-v2.json'
import mailPack from '../../fixtures/apps/mail-v1.json'
import calendarPack from '../../fixtures/apps/calendar-v1.json'
import './appLibrary.css'

export type AppControls = {
  online: boolean
  manage: (command: Command) => Promise<string | undefined>
}
type Inspection = {
  manifest: Manifest
  kind: 'install' | 'upgrade' | 'duplicate'
  revision: number
  sha256: string
  scopes: Grant[]
  added: Grant[]
  previous: number | null
}
type Decision = {
  command: Command
  title: string
  description: string
  label: string
  success: string
}
const permission = {
  mail_read: '邮箱读取',
  mail_state: '已读标记',
  mail_draft: '回复草稿',
  work_read: '工作日历读取',
  work_write: '工作日历编辑',
  personal_read: '个人日历读取',
  personal_write: '个人日历编辑',
  tasks: '任务统计',
  projects: '项目对话数',
}
const parent: Partial<Record<Grant, Grant>> = {
  mail_state: 'mail_read',
  mail_draft: 'mail_read',
  work_write: 'work_read',
  personal_write: 'personal_read',
}
const scopeDetail = {
  mail_read: '读取合成邮箱的未读数、标题、发件人和正文。',
  mail_state: '允许将合成邮件标为已读。',
  mail_draft: '允许查看和保存本机回复草稿。没有发送功能。',
  work_read: '允许读取合成工作日历的事项和时间。',
  work_write: '允许预览冲突、确认新增和改期工作日历事项。',
  personal_read: '允许读取合成个人日历的事项和时间。',
  personal_write: '允许预览冲突、确认新增和改期个人日历事项。',
  tasks: '允许读取任务总数、状态和成果数量，不含正文。',
  projects: '允许读取项目名称和项目内的对话数量，不含消息内容。',
}
const metrics: Record<string, string> = {
  projects: '各项目对话数',
  results: '成果数量',
  progress: '任务状态',
}

export function appStatus(tile: Extension, online: boolean) {
  if (!online) return '等待连接后核对授权'
  if (tile.status === 'disabled') return '已停用'
  if (tile.status === 'locked' && tile.app === 'calendar')
    return '未授权 · 日历读取'
  if (tile.status === 'locked') return '未授权 · ' + permission[tile.scope]
  if (tile.status === 'error' || !tile.lines?.length) return '模块暂不可用'
  return tile.lines.map(([key, n]) => key + ' ' + n).join(' · ')
}

export function AppTile({
  tile,
  online,
  inspect,
}: {
  tile: Extension
  online: boolean
  inspect: () => void
}) {
  const ready = online && tile.status === 'ready' && tile.lines?.length
  return (
    <div className="app-projection">
      <small>
        <Package />
        {tile.name} · {metrics[tile.metric]}
      </small>
      {ready ? (
        <div className="app-stats">
          {tile.lines!.map(([name, count], n) => (
            <div key={n}>
              <strong>{count}</strong>
              <span>{name}</span>
            </div>
          ))}
        </div>
      ) : (
        <p>{appStatus(tile, online)}</p>
      )}
      {!ready && online && <button onClick={inspect}>管理应用</button>}
    </div>
  )
}

export function AppLibrary({
  chat,
  catalog,
  online,
  manage,
  selected,
  select,
}: AppControls & {
  chat: string
  catalog: TileCatalog
  selected: string
  select: (key: string) => void
}) {
  const file = useRef<HTMLInputElement>(null)
  const [busy, wait] = useState(false)
  const [preview, show] = useState<Inspection & { text: string }>()
  const [decision, ask] = useState<Decision>()
  const [error, report] = useState('')
  const [notice, say] = useState('')
  const revision = catalog.revision!
  const stale =
    (preview && preview.revision !== revision) ||
    (decision && decision.command.revision !== revision)
  const locked = busy || !online
  function clear() {
    show(undefined)
    ask(undefined)
    report('')
    say('')
  }
  async function inspect(source: File | typeof sampleOne) {
    clear()
    select('')
    wait(true)
    try {
      if (source instanceof File && source.size > 4000)
        throw Error('应用包超过 4000 字节')
      const text =
        source instanceof File
          ? new TextDecoder('utf-8', { fatal: true }).decode(
              await source.arrayBuffer(),
            )
          : JSON.stringify(source)
      if (!text.trim()) throw Error('应用包为空')
      const result = await api<Inspection>(
        '/api/action',
        { action: 'app_preview', text, op: id() },
        chat,
      )
      show({ ...result, text })
    } catch (e) {
      report(
        e instanceof Error && e.message && !(e instanceof TypeError)
          ? e.message
          : '预览失败，请检查文件和本机连接',
      )
    } finally {
      wait(false)
    }
  }
  async function apply(change: Pick<Decision, 'command' | 'success'>) {
    if (locked || stale) return
    wait(true)
    try {
      const result = await manage(change.command)
      if (!result) {
        report('操作未确认，请核对当前应用状态。')
        return
      }
      clear()
      say(change.success)
      select(change.command.action === 'app_remove' ? '' : result)
    } finally {
      wait(false)
    }
  }
  function propose(
    app: InstalledApp,
    action: string,
    label: string,
    description: string,
    success: string,
    scope?: Grant,
  ) {
    clear()
    ask({
      command: {
        action: 'app_' + action,
        op: id(),
        app: app.id,
        revision,
        ...(scope ? { scope } : {}),
      },
      title: app.name + ' · ' + label,
      description,
      label,
      success,
    })
  }
  const apps = catalog.apps!
  return (
    <div className="app-library">
      <div className="app-pick">
        <input
          hidden
          type="file"
          ref={file}
          aria-label="选择应用包"
          accept=".json,application/json"
          onChange={(e) => {
            const picked = e.target.files?.[0]
            e.target.value = ''
            if (picked) void inspect(picked)
          }}
        />
        <button
          className="tb-secondary"
          disabled={locked}
          onClick={() => file.current?.click()}
        >
          <FolderOpen />
          从本地安装
        </button>
        <span>工作简报</span>
        <button disabled={locked} onClick={() => inspect(sampleOne)}>
          样例 v1
        </button>
        <button disabled={locked} onClick={() => inspect(sampleTwo)}>
          样例 v2
        </button>
      </div>
      {catalog.officeVersion && (
        <div className="office-packs">
          <button
            className="tb-secondary"
            disabled={locked}
            onClick={() => inspect(mailPack)}
          >
            <Mail />
            邮件管理
          </button>
          <button
            className="tb-secondary"
            disabled={locked}
            onClick={() => inspect(calendarPack)}
          >
            <CalendarDays />
            日程管理
          </button>
        </div>
      )}
      {!online && <p role="status">未连接，暂时无法管理应用。</p>}
      {error && (
        <p role="alert">
          <CircleAlert />
          {error}
        </p>
      )}
      {notice && (
        <p role="status">
          <Check />
          {notice}
        </p>
      )}
      {stale && <p role="alert">应用状态已变，请取消后重新核对。</p>}
      {preview && (
        <div className="app-card" aria-label="安装预览">
          <h3>
            <Package />
            {preview.manifest.name}{' '}
            <small>
              {preview.previous ? 'v' + preview.previous + ' → ' : ''}v
              {preview.manifest.version}
            </small>
          </h3>
          <p>声明来源 · {preview.manifest.source}</p>
          <p>
            星屿模块接口 v{preview.manifest.requires} · 仅本机合成数据 ·
            无后台程序
          </p>
          <div className="app-chips">
            {preview.manifest.modules.map((t) => (
              <span key={t.id}>{t.name}</span>
            ))}
          </div>
          <p>
            <ShieldCheck />
            校验值一致，未验证发布者身份。
          </p>
          <details>
            <summary>应用编号与 SHA-256</summary>
            <code>
              {preview.manifest.id} · {preview.sha256}
            </code>
          </details>
          {preview.scopes.map((scope) => (
            <p key={scope}>
              {preview.previous && preview.added.includes(scope)
                ? '新增 · '
                : ''}
              {scopeDetail[scope]}
            </p>
          ))}
          <strong>
            {preview.kind === 'duplicate'
              ? '已安装相同版本，无需重复添加。'
              : preview.kind === 'upgrade'
                ? '保留现有授权，新增权限默认关闭。'
                : '安装后需单独授权。应用两端可用，布局分别保存。'}
          </strong>
          <div className="app-actions">
            <button disabled={busy} onClick={clear}>
              取消预览
            </button>
            {preview.kind !== 'duplicate' && (
              <button
                className="primary"
                disabled={locked || !!stale}
                onClick={() =>
                  apply({
                    command: {
                      action: 'app_install',
                      op: id(),
                      revision: preview.revision,
                      text: preview.text,
                    },
                    success:
                      preview.kind === 'upgrade'
                        ? '升级完成，请核对新增权限。'
                        : '安装完成。可在下方授权或添加模块。',
                  })
                }
              >
                {preview.kind === 'upgrade' ? '确认升级' : '确认安装'}
              </button>
            )}
          </div>
        </div>
      )}
      {decision && (
        <div className="app-card" role="group" aria-label="确认应用操作">
          <h3>{decision.title}</h3>
          <p>{decision.description}</p>
          <div className="app-actions">
            <button disabled={busy} onClick={clear}>
              取消操作
            </button>
            <button
              className="primary"
              disabled={locked || !!stale}
              onClick={() => apply(decision)}
            >
              确认{decision.label}
            </button>
          </div>
        </div>
      )}
      {!preview && !decision && (
        <>
          {!apps.length && (
            <small>尚未安装应用。选择本地 JSON 包或预览样例。</small>
          )}
          {apps.map((app) => (
            <div className="app-entry" key={app.id}>
              <button
                className="app-toggle"
                aria-label={'管理' + app.name}
                aria-expanded={selected === app.id}
                disabled={busy}
                onClick={() => {
                  clear()
                  select(selected === app.id ? '' : app.id)
                }}
              >
                <Package />
                <strong>{app.name}</strong>
                <small>
                  {app.unavailable ? (
                    '记录异常'
                  ) : (
                    <>
                      v{app.version} · {app.modules.length} 个模块 ·{' '}
                      {!app.enabled
                        ? '已停用'
                        : app.grants.length
                          ? app.grants.length +
                            '/' +
                            app.scopes.length +
                            ' 已授权'
                          : '未授权'}
                    </>
                  )}
                </small>
                <ChevronDown />
              </button>
              {selected === app.id && (
                <div className="app-manage">
                  <p>
                    {app.source} · {app.id} · 应用变更对两端生效
                  </p>
                  {app.enabled &&
                    app.scopes.map((scope) => {
                      const granted = app.grants.includes(scope)
                      const required = parent[scope]
                      const unavailable =
                        required && !app.grants.includes(required)
                      const label =
                        (granted ? '撤销' : '授权') + permission[scope]
                      return (
                        <button
                          key={scope}
                          disabled={locked || unavailable}
                          title={
                            unavailable
                              ? '请先授权' + permission[required!]
                              : undefined
                          }
                          className="tb-secondary"
                          onClick={() =>
                            propose(
                              app,
                              granted ? 'revoke' : 'grant',
                              label,
                              granted
                                ? '停止提供这项能力。撤销读取会同时撤销关联写入权限，磁贴保留位置。'
                                : scopeDetail[scope],
                              granted
                                ? '已撤销，相关内容已隐藏。'
                                : '已授权，可从下方添加模块。',
                              scope,
                            )
                          }
                        >
                          {label}
                        </button>
                      )
                    })}
                  {!app.unavailable && (
                    <button
                      disabled={locked}
                      onClick={() =>
                        app.enabled
                          ? propose(
                              app,
                              'disable',
                              '停用',
                              '撤销所有授权并隐藏内容，保留原布局。',
                              '已停用，磁贴位置保留。',
                            )
                          : propose(
                              app,
                              'enable',
                              '启用',
                              '恢复模块，数据需要重新授权。',
                              '已启用，请重新授权。',
                            )
                      }
                    >
                      {app.enabled ? '停用' : '启用'}
                    </button>
                  )}
                  {app.previous && (
                    <button
                      disabled={locked}
                      onClick={() =>
                        propose(
                          app,
                          'rollback',
                          '回退',
                          '退回 v' +
                            app.previous +
                            '，移除新版本独有的模块与授权。保留原有磁贴位置。',
                          '已恢复上一版本。',
                        )
                      }
                    >
                      回退至 v{app.previous}
                    </button>
                  )}
                  <button
                    disabled={locked}
                    className="remove-app"
                    onClick={() =>
                      propose(
                        app,
                        'remove',
                        '卸载',
                        app.unavailable
                          ? '移除异常的应用包、历史版本及授权，保留任务、成果及操作回执。'
                          : '两端移除「' +
                              app.modules.map((t) => t.name).join('、') +
                              '」及本地应用包、历史版本和授权。保留任务、成果及操作回执。' +
                              (['mail', 'calendar'].includes(app.id)
                                ? '合成邮箱、草稿和日历记录保留在本机数据源。'
                                : ''),
                        '已卸载，其他磁贴保持原状。',
                      )
                    }
                  >
                    卸载
                  </button>
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  )
}
