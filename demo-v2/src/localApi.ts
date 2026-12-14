import { useEffect, useState, useRef, useCallback } from 'react'

export type Artifact = { version: number; title: string; body: string }
export type Preview = Artifact & { preview_id: string }
export type Task = {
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
  calls: number
  writes: number
  artifact: Artifact | null
}
export type State = {
  chat: string
  now: number
  tasks: Task[]
  sources: Record<string, string>
  messages: {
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

class Refused extends Error {}
async function api<T>(path: string, command?: Command): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 3500)
  try {
    const response = await fetch(path, {
      cache: 'no-store',
      signal: controller.signal,
      ...(command
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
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
  const refresh = useCallback(async () => {
    if (closed.current) return
    const n = ++generation.current
    active.current = true
    try {
      const value = await api<T>(path)
      if (n === generation.current) {
        set(value)
        report('已连接')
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
      if (document.hidden && recipient) clear()
      else refresh()
    }
    function revoked(e: MessageEvent) {
      if (recipient && path === '/api/inbox/' + e.data) {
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
    window.addEventListener('pagehide', clear)
    window.addEventListener('pageshow', visible)
    channel?.addEventListener('message', revoked)
    return () => {
      clearInterval(timer)
      generation.current++
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('pageshow', visible)
      channel?.removeEventListener('message', revoked)
    }
  }, [refresh, path, recipient])
  return { data, status, refresh }
}

export function useOwner() {
  const { data, status, refresh } = useRead<State>('/api/state')
  const [error, warn] = useState('')
  type Pending = Command
  const slot = 'local.pending.' + data?.chat
  const [pending, save] = useState<Pending[]>([])
  useEffect(() => {
    try {
      save(JSON.parse(sessionStorage.getItem(slot) || '[]'))
    } catch {
      save([])
    }
  }, [slot])
  const sending = useRef(false)
  const loaded = useRef(slot)
  function persist(items: Pending[]) {
    sessionStorage.setItem(slot, JSON.stringify(items))
    save(items)
  }
  useEffect(() => {
    if (loaded.current !== slot) {
      loaded.current = slot
      return
    }
    if (!data || !pending.length) return
    const left = pending.filter(
      (c) =>
        !data.messages.some((m) => m.op === c.op) &&
        !data.receipts.some((r) => r.op === c.op),
    )
    if (left.length !== pending.length) {
      try {
        persist(left)
        warn('')
      } catch {
        warn('无法保存回执')
      }
    }
  }, [data, pending, slot])
  async function send(c: Command) {
    if (sending.current || status !== '已连接') return
    const tracked = c.action !== 'preview'
    const rest = pending.filter((p) => p.op !== c.op)
    if (tracked) {
      try {
        persist([...rest, c])
      } catch {
        warn('无法保存操作标识，尚未发送')
        return
      }
    }
    sending.current = true
    warn('')
    try {
      const reply = await api<Preview>('/api/action', c)
      if (c.action === 'unshare') channel?.postMessage(c.share)
      await refresh()
      return reply
    } catch (e) {
      if (e instanceof Refused) {
        if (tracked) persist(rest)
        warn(e.message)
      } else {
        warn(tracked ? '未收到回执，请核对原操作' : '预览失败，请重新核对')
        refresh()
      }
    } finally {
      sending.current = false
    }
  }
  return { data, status, refresh, error, pending, send }
}
