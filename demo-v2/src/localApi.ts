import { useEffect, useState, useRef, useCallback, useMemo } from 'react'
import { flushSync } from 'react-dom'

export type Artifact = { version: number; title: string; body: string }
export type Preview = Artifact & { preview_id: string }
export type Scope = { expert: string; project: string }
export type Template = {
  version: 1
  capability: 'summarize' | 'compare'
  instruction: 'concise' | 'cited'
}
export type Preference = Scope & {
  revision: number
  rights: number
  text: string | null
  expires: number
  status: string
  history: { revision: number; status: string; changed: number }[]
}
export type Dimensions = Record<
  'provider' | 'model' | 'executor' | 'device',
  string
>
export type Resource = Dimensions & {
  id: string
  kind: string
  writable: boolean
  selectable: boolean
  cost: number
  priceVersion: string
  latency: number
  unavailable: string
}
type Route = {
  policy: Dimensions & { budget: number; reach: string; priority: string }
  path: Resource | null
  blocked: string
  reason: string
  cost: number | null
  missing: string
}
export type Task = Scope & {
  activity: number
  route: Route | null
  revision: number
  used: boolean | null
  preference: string | null
  inputChars: number | null
  firstSource: string | null
  renewal: boolean
  task_id: string
  run_id: string
  seq: number
  state: string
  detail: string
  result: string | null
  sources: string[]
  cancel_requested: boolean
  approval: null | {
    status: string
    request_id: string
    device: string
    action: string
    scope: string
  }
  calls: number | null
  writes: number
  artifact: Artifact | null
}
export type BuiltinId =
  'tasks' | 'approvals' | 'projects' | 'usage' | 'results' | 'shares'
export type TileId = BuiltinId | `app:${string}`
export type Grant =
  | 'tasks'
  | 'projects'
  | 'mail_read'
  | 'mail_state'
  | 'mail_draft'
  | 'work_read'
  | 'work_write'
  | 'personal_read'
  | 'personal_write'
export type Letter = {
  id: string
  sender: string
  subject: string
  body: string
  received: number
  unread: boolean
  draft: string | null
  version: number
}
export type Mailbox = {
  kind: 'mail'
  state: boolean
  draft: boolean
  capacity: number
  items: Letter[]
}
export type Appointment = {
  id: string
  title: string
  start: number
  minutes: number
  version: number
}
export type CalendarBook = {
  id: 'work' | 'personal'
  write: boolean
  items: Appointment[]
}
export type Agenda = { kind: 'calendar'; books: CalendarBook[] }
export type Manifest = {
  id: string
  name: string
  source: string
  version: number
  requires: number
  modules: { id: string; name: string; metric: string }[]
}
export type InstalledApp = Manifest & {
  unavailable?: boolean
  enabled: boolean
  grants: Grant[]
  scopes: Grant[]
  previous: number | null
}
export type Extension = {
  office?: Mailbox | Agenda | null
  app: string
  name: string
  scope: Grant
  metric: string
  status: 'disabled' | 'locked' | 'ready' | 'error'
  lines?: [string, number][]
}
export type TileCatalog = {
  officeVersion?: number
  apps?: InstalledApp[]
  revision?: number
  receipts?: Record<string, string>
  version: number
  columns: { desktop: number; mobile: number }
  heights: number[]
  modules: Record<
    TileId,
    { name: string; width: number; height: number; extension?: Extension }
  >
  defaults: TileId[]
}
export type State = {
  workspaceGit?: boolean
  workspaceRuntime?: Record<string, { active: number; pending: number }> | null
  ssh?: import('./SshPanel').SshCatalog
  terminal?: import('./TerminalPanel').TerminalCatalog | null
  fileSpaces?: import('./FilePanel').FileSpace[] | null
  collaboration?: import('./Collaboration').Collaboration
  tileCatalog?: TileCatalog
  chat: string
  taskIndex: {
    pages: string[][]
    pageSize: number
    total: number
    artifacts: number
  }
  routing: {
    items: Resource[]
    scenes: Record<string, string>
    scene: string
    revision: number
    remaining: number
    limit: number
    cooldown: number
  }
  boardReceipts: Record<string, string>
  board: { id: string; project: string; revision: number; messages: string[] }[]
  workspaces: Record<
    string,
    {
      device: string
      workspace: string
      folder: string
      repo: string
      branch: string
    }[]
  >
  experts: { id: string; template: Template }[]
  projects: Record<string, { name: string; sources: string[] }>
  preferences: Preference[]
  available: boolean
  now: number
  tasks: Task[]
  sources: Record<string, string>
  messages: {
    thread: string
    position: number
    text: string
    time: string
    op: string
    task: string | null
    mode: string | null
  }[]
  shares: {
    id: string
    task: string
    version: number
    expires: number
    revoked: boolean
  }[]
  receipts: { op: string; action: string; target: string; outcome: string }[]
}
export type Command = {
  action: string
  op: string
  [field: string]: string | number
}
export const id = (): string => crypto.randomUUID()
export const channel =
  typeof BroadcastChannel === 'undefined'
    ? null
    : new BroadcastChannel('astral-local-revoke')

export class Refused extends Error {}
export async function api<T>(
  path: string,
  command?:
    Command | { action: string; session: string; [k: string]: string | number },
  chat?: string,
): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 3500)
  try {
    const response = await fetch(path, {
      cache: 'no-store',
      signal: controller.signal,
      ...(command
        ? {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(chat ? { 'X-Astral-Chat': chat } : {}),
            },
            body: JSON.stringify(command),
          }
        : {}),
    })
    const data = await response.json()
    if (response.status >= 400 && response.status < 500)
      throw new Refused(data.error)
    if (!response.ok) throw new Error()
    return data
  } finally {
    clearTimeout(timeout)
  }
}

// A newer read, page hide or explicit invalidation supersedes every in-flight response.
export function useRead<T>(path: string, recipient = false) {
  const [data, set] = useState<T>()
  const [status, report] = useState('连接中')
  const generation = useRef(0)
  const active = useRef(false)
  const closed = useRef(false)
  const suspended = useRef(false)
  const refresh = useCallback(async () => {
    if (closed.current || suspended.current) return
    const n = ++generation.current
    active.current = true
    try {
      const value = await api<T>(path)
      if (n === generation.current) {
        set(value)
        report('已连接')
        return value
      }
    } catch (e) {
      if (n !== generation.current) return
      if (recipient && e instanceof Refused) closed.current = true
      if (recipient) set(undefined)
      report(e instanceof Refused ? '分享不可用' : '未连接 · 正在重试')
    } finally {
      if (n === generation.current) active.current = false
    }
  }, [path, recipient])
  useEffect(() => {
    function clear() {
      generation.current++
      active.current = false
      if (recipient && !closed.current) {
        set(undefined)
        report('正在核对分享')
      }
    }
    function visible() {
      if (!document.hidden) suspended.current = false
      if (document.hidden && recipient) clear()
      else refresh()
    }
    function suspend() {
      if (suspended.current) return
      // Freeze may stop rendering immediately. Mask private content before
      // the browser snapshots the page, without dropping the PA draft.
      suspended.current = true
      flushSync(() => {
        clear()
        if (!recipient) report('正在核对授权')
      })
    }
    function resume() {
      // A restore can fire resume, visibilitychange and pageshow in sequence.
      // Wait for the visible page and let just one of them restart polling.
      if (suspended.current && !document.hidden) visible()
    }
    function revoked(e: MessageEvent) {
      if (
        e.data?.kind === 'files' &&
        (path === e.data.path ||
          (path.startsWith('/api/runtime/') &&
            path === e.data.path?.replace('/api/files/', '/api/runtime/')) ||
          (path.startsWith('/api/git/') &&
            path === e.data.path?.replace('/api/files/', '/api/git/')) ||
          (path.startsWith('/api/terminal/') &&
            path.split('/').slice(0, 5).join('/') ===
              e.data.path?.replace('/api/files/', '/api/terminal/')))
      ) {
        if (e.data.mask) clear()
        if (!document.hidden) void refresh()
        return
      }
      if (
        recipient &&
        (path === '/api/inbox/' + e.data ||
          (e.data?.kind === 'member' &&
            path === '/api/member/' + e.data.invite))
      ) {
        clear()
        closed.current = true
        report('分享不可用')
      }
    }
    visible()
    const timer = setInterval(() => {
      if (!active.current && (!recipient || !document.hidden)) refresh()
    }, 850)
    document.addEventListener('visibilitychange', visible)
    document.addEventListener('freeze', suspend)
    document.addEventListener('resume', resume)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('pageshow', resume)
    channel?.addEventListener('message', revoked)
    return () => {
      clearInterval(timer)
      generation.current++
      document.removeEventListener('visibilitychange', visible)
      document.removeEventListener('freeze', suspend)
      document.removeEventListener('resume', resume)
      window.removeEventListener('pagehide', suspend)
      window.removeEventListener('pageshow', resume)
      channel?.removeEventListener('message', revoked)
    }
  }, [refresh, path, recipient])
  return { data, status, refresh }
}

// /api/state currently serves only Principal("local", "user-a").
function prefix(chat: string) {
  return 'local.pending.local.user-a.' + encodeURIComponent(chat) + '.'
}
function received(data: State, op: string) {
  return (
    data.messages.some((m) => m.op === op) ||
    data.receipts.some((r) => r.op === op)
  )
}

// Each confirmed intent has its own immutable record. Never write back a
// filtered array from a potentially older snapshot in another window.
function reconcile(data: State) {
  const scope = prefix(data.chat)
  const legacy = 'local.pending.' + data.chat
  const saved = sessionStorage.getItem(legacy)
  if (saved) {
    for (const c of JSON.parse(saved) as Command[]) {
      if (!received(data, c.op) && !localStorage.getItem(scope + c.op))
        localStorage.setItem(scope + c.op, JSON.stringify(c))
    }
    sessionStorage.removeItem(legacy)
  }
  const left: Command[] = []
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(scope)) continue
    const op = key.slice(scope.length)
    if (received(data, op)) {
      localStorage.removeItem(key)
      continue
    }
    const raw = localStorage.getItem(key)
    if (!raw) continue
    try {
      const c = JSON.parse(raw)
      if (c?.op === op && typeof c.action === 'string') left.push(c)
    } catch {
      // Keep a damaged record separate from recoverable operations.
      continue
    }
  }
  return left
}

export function useOwner() {
  const { data: snapshot, status, refresh } = useRead<State>('/api/state')
  // Mask the old revision immediately, including while a stale poll is in flight.
  const [checkingApps, checkApps] = useState<Record<string, number>>({})
  // A calendar change must not unmount the editor for a different app.
  function invalidateApp(
    chat: string,
    target: string | undefined,
    revision: number,
  ) {
    const key = chat + ':' + (target ?? '*')
    checkApps((previous) => ({
      ...previous,
      [key]: Math.max(previous[key] ?? 0, revision),
    }))
  }
  const [changes, changed] = useState<Record<string, number>>({})
  useEffect(() => {
    function invalidate(event: MessageEvent) {
      const update = event.data
      if (update?.kind === 'apps' && update.chat === snapshot?.chat) {
        invalidateApp(update.chat, update.target, update.revision)
        void refresh()
        return
      }
      if (update?.kind !== 'preference' || update.chat !== snapshot?.chat)
        return
      const key = [update.chat, update.project, update.expert].join(':')
      changed((prev) => ({
        ...prev,
        [key]: Math.max(prev[key] || 0, update.revision),
      }))
      void refresh()
    }
    channel?.addEventListener('message', invalidate)
    return () => channel?.removeEventListener('message', invalidate)
  }, [snapshot?.chat, refresh])
  const data = useMemo(() => {
    if (!snapshot) return
    const invalid = (item: Scope & { revision: number }) =>
      item.revision <=
      (changes[[snapshot.chat, item.project, item.expert].join(':')] || 0)
    return {
      ...snapshot,
      preferences: snapshot.preferences.filter((item) => !invalid(item)),
      tasks: snapshot.tasks.map((t) =>
        t.preference && invalid(t)
          ? { ...t, preference: null, firstSource: null }
          : t,
      ),
    }
  }, [snapshot, changes])
  const [error, warn] = useState('')
  const [queue, save] = useState<{ chat: string; items: Command[] }>()
  const pending = data && queue?.chat === data.chat ? queue.items : []
  const sync = useCallback(() => {
    if (!data) return
    try {
      const items = reconcile(data)
      save({ chat: data.chat, items })
      if (!items.length)
        warn((msg) => (msg.startsWith('未收到回执') ? '' : msg))
    } catch {
      warn('无法读取或保存待核对操作')
    }
  }, [data])
  useEffect(() => {
    sync()
    function changed(e: StorageEvent) {
      if (data && (!e.key || e.key.startsWith(prefix(data.chat)))) sync()
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [data, sync])

  const sending = useRef(new Set<string>())
  async function send(c: Command, retry = false) {
    if (sending.current.has(c.op) || !data || status !== '已连接') return
    sending.current.add(c.op)
    warn('')
    try {
      if (c.action === 'preview')
        return await api<Preview>('/api/action', c, data.chat)
      const key = prefix(data.chat) + c.op
      const existing = localStorage.getItem(key)
      if (received(data, c.op) || (retry && !existing)) return
      // Persist before yielding, even if this tab closes while acquiring the lock.
      if (!existing) localStorage.setItem(key, JSON.stringify(c))
      sync()
      return await navigator.locks.request(
        key,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return
          const raw = localStorage.getItem(key)
          if (!raw) return
          const command: Command = JSON.parse(raw)
          // A polling response may be stale, and another tab may already have
          // received this operation. Check under the lock even on first submit.
          let latest: State
          try {
            latest = await api<State>('/api/state')
          } catch {
            warn('未收到回执，请核对原操作')
            void refresh()
            return
          }
          if (latest.chat !== data.chat || received(latest, c.op)) {
            await refresh()
            return
          }
          if (localStorage.getItem(key) !== raw) return
          try {
            const reply = await api<Preview>('/api/action', command, data.chat)
            if (command.action === 'unshare')
              channel?.postMessage(command.share)
            await refresh()
            return reply
          } catch (e) {
            if (e instanceof Refused) {
              localStorage.removeItem(key)
              sync()
              warn(e.message)
            } else {
              warn('未收到回执，请核对原操作')
              refresh()
            }
          }
        },
      )
    } catch (e) {
      warn(
        c.action === 'preview'
          ? '预览失败，请重新核对'
          : '无法保存或锁定操作，尚未发送',
      )
    } finally {
      sending.current.delete(c.op)
    }
  }
  // Never persist private preference bodies in the cross-window retry queue.
  // A lost reply is reconciled by its opaque receipt, not by repeating the edit.
  async function manage(c: Command) {
    if (!data || status !== '已连接' || sending.current.has(c.op)) return
    sending.current.add(c.op)
    warn('')
    try {
      const reply = await api<{ target: string; revision?: number }>(
        '/api/action',
        c,
        data.chat,
      )
      if (c.action.startsWith('member_') || c.action === 'native_copy') {
        if (c.action === 'member_revoke')
          channel?.postMessage({ kind: 'member', invite: c.invite })
        await refresh()
        return reply.target
      }
      if (c.action.startsWith('app_')) {
        // Hide stale projections in this window and peers before the next snapshot.
        const revision = reply.revision ?? Number(c.revision)
        invalidateApp(data.chat, reply.target, revision)
        channel?.postMessage({
          kind: 'apps',
          chat: data.chat,
          target: reply.target,
          revision,
        })
        await refresh()
        return reply.target
      }
      if (
        !['import', 'route_scene'].includes(c.action) &&
        !c.action.startsWith('board_')
      )
        channel?.postMessage({
          kind: 'preference',
          chat: data.chat,
          project: c.project,
          expert: c.expert,
          revision: c.revision,
        })
      await refresh()
      return reply.target
    } catch (e) {
      const latest = await refresh()
      if (
        !(e instanceof Refused) &&
        latest?.chat === data.chat &&
        (c.action.startsWith('member_') || c.action === 'native_copy')
      ) {
        const target = latest.collaboration?.receipts[c.op]
        if (target) {
          if (c.action === 'member_revoke')
            channel?.postMessage({ kind: 'member', invite: target })
          return target
        }
      }
      if (
        c.action.startsWith('app_') &&
        !(e instanceof Refused) &&
        latest?.chat === data.chat
      ) {
        const target = latest.tileCatalog?.receipts?.[c.op]
        if (target) {
          channel?.postMessage({
            kind: 'apps',
            target,
            chat: data.chat,
            revision: latest.tileCatalog?.revision,
          })
          return target
        }
      }
      if (
        !(e instanceof Refused) &&
        c.action.startsWith('board_') &&
        latest?.chat === data.chat &&
        latest.boardReceipts[c.op] === c.thread
      )
        return String(c.thread)
      warn(
        e instanceof Refused ? e.message : '保存结果待核对，请先查看最新版本',
      )
    } finally {
      sending.current.delete(c.op)
    }
  }
  function appsCurrent(app: string) {
    const prefix = data?.chat + ':'
    return (
      (data?.tileCatalog?.revision ?? 0) >=
      Math.max(checkingApps[prefix + app] ?? 0, checkingApps[prefix + '*'] ?? 0)
    )
  }
  return { data, status, refresh, error, pending, send, manage, appsCurrent }
}
