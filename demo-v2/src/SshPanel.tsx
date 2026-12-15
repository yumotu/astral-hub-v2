import { useLayoutEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import {
  ArrowUp,
  Keyboard,
  LockKeyhole,
  Plug,
  PlugZap,
  SquareTerminal,
} from 'lucide-react'
import { api, id, Refused } from './localApi'
import '@xterm/xterm/css/xterm.css'
import './ssh.css'

export type SshCatalog = {
  active: number
  demo: boolean
  profiles: {
    id: string
    name: string
    user: string
    host: string
    port: number
  }[]
}
const labels = {
  idle: '未连接',
  connecting: '正在连接',
  online: '已连接',
  offline: '连接中断 · 正在恢复',
  ended: '已退出',
  lost: 'SSH 连接中断',
  denied: '公钥认证失败',
  hostKey: '主机密钥未通过核验',
  gone: '原会话已结束',
}
type Status = keyof typeof labels
type Packet = {
  status: Status
  start: number
  end: number
  more: boolean
  output: string
  exit: number | null
  ack: number
}
type Link = { session: string; target: string }
const shortcuts = [
  ['Esc', '\x1b'],
  ['Tab', '\t'],
  ['Ctrl+C', '\x03'],
  ['Ctrl+D', '\x04'],
  ['↑', '\x1b[A'],
  ['↓', '\x1b[B'],
  ['←', '\x1b[D'],
  ['→', '\x1b[C'],
]
export function SshPanel({
  chat,
  catalog,
}: {
  chat: string
  catalog: SshCatalog
}) {
  const slot = 'ssh.' + chat
  const [link, bind] = useState<Link | undefined>(() => {
    try {
      const prior = JSON.parse(sessionStorage.getItem(slot) || 'null')
      if (prior?.session && catalog.profiles.some((p) => p.id === prior.target))
        return prior
    } catch {}
  })
  const [target, pick] = useState(link?.target || catalog.profiles[0].id)
  const host =
    catalog.profiles.find((h) => h.id === target) || catalog.profiles[0]
  const [status, show] = useState<Status>(link ? 'connecting' : 'idle')
  const [code, exit] = useState<number | null>(null)
  const [notice, warn] = useState('')
  const [busy, hold] = useState(false)
  const [draft, edit] = useState('')
  const [pin, unlock] = useState('')
  const screen = useRef<HTMLDivElement>(null)
  const term = useRef<Terminal>()
  const write = useRef<(text: string) => boolean>()
  const active = status === 'online'
  const ended = !['online', 'connecting', 'offline', 'idle'].includes(status)
  useLayoutEffect(() => {
    if (!link || !screen.current) return
    const x = new Terminal({
      cursorBlink: true,
      fontSize: innerWidth < 550 ? 12 : 14,
      lineHeight: 1.22,
      fontFamily: 'Menlo, Consolas, monospace',
      scrollback: 1500,
      disableStdin: true,
      allowProposedApi: false,
      theme: {
        background: '#1d211f',
        foreground: '#eeeee8',
        cursor: '#a8dec3',
        selectionBackground: '#476154',
      },
    })
    const fit = new FitAddon()
    x.loadAddon(fit)
    x.open(screen.current)
    fit.fit()
    term.current = x
    let stopped = false,
      ready = false,
      writing = false,
      seq = 0,
      offset = 0,
      timer = 0,
      resizeTimer = 0
    let queued = ''
    const request = <T,>(
      action: string,
      fields: Record<string, string | number> = {},
    ) => api<T>('/api/ssh', { action, session: link.session, ...fields }, chat)
    function pause() {
      ready = false
      x.options.disableStdin = true
      if (queued || writing)
        warn('部分输入未确认，请先核对屏幕。不会自动重发。')
      queued = ''
    }
    async function flush() {
      if (writing || !ready || stopped || !queued) return
      writing = true
      let limit = 2048
      if (/[\uD800-\uDBFF]/.test(queued.charAt(limit - 1))) limit--
      const text = queued.slice(0, limit)
      queued = queued.slice(text.length)
      try {
        const sent = await request<{ ack: number }>('input', {
          seq: seq + 1,
          text,
        })
        seq = sent.ack
      } catch {
        if (!stopped) {
          pause()
          show('offline')
        }
      } finally {
        writing = false
        if (!stopped && queued) void flush()
      }
    }
    const send = (text: string) => {
      if (!ready || stopped) return false
      if (queued.length + text.length > 32768) {
        warn('输入超过 32 KiB，请分段发送。')
        return false
      }
      queued += text
      void flush()
      return true
    }
    write.current = send
    x.onData(send)
    function resize() {
      clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(() => {
        if (stopped || !screen.current?.clientWidth) return
        fit.fit()
        if (ready)
          void request('resize', { cols: x.cols, rows: x.rows }).catch(() => {})
      }, 90)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(screen.current)
    async function read() {
      if (stopped) return
      try {
        const packet = await request<Packet>('read', { offset })
        if (stopped) return
        if (packet.start !== offset) {
          x.reset()
          warn('较早的回显已超过缓冲区，仅恢复最近 256 KiB。')
        }
        const bytes = Uint8Array.from(atob(packet.output), (c) =>
          c.charCodeAt(0),
        )
        if (bytes.length)
          await new Promise<void>((done) => x.write(bytes, done))
        if (stopped) return
        offset = packet.end
        if (!ready && !writing) seq = packet.ack
        show(packet.status)
        exit(packet.exit)
        if (packet.more) {
          void read()
          return
        }
        if (packet.status === 'online' && !ready && !writing) {
          ready = true
          x.options.disableStdin = false
          resize()
          x.focus()
        } else if (packet.exit !== null) {
          pause()
          return
        }
        timer = window.setTimeout(read, 10)
      } catch (e) {
        if (stopped) return
        pause()
        if (e instanceof Refused) {
          show('gone')
          sessionStorage.removeItem(slot)
          return
        }
        show('offline')
        timer = window.setTimeout(read, 700)
      }
    }
    void read()
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(resizeTimer)
      observer.disconnect()
      term.current = undefined
      write.current = undefined
      x.dispose()
    }
  }, [link, chat, slot])
  async function connect() {
    if (busy || link) return
    const next = { session: id(), target: host.id }
    warn('')
    hold(true)
    show('connecting')
    try {
      await api(
        '/api/ssh',
        { action: 'connect', ...next, cols: 80, rows: 24, pin },
        chat,
      )
    } catch (e) {
      if (e instanceof Refused) {
        show('idle')
        warn('无法连接，请核对解锁码、主机配置和活动会话数。')
        return
      }
      warn('连接回执未收到，按原编号核对。')
    } finally {
      hold(false)
      unlock('')
    }
    sessionStorage.setItem(slot, JSON.stringify(next))
    bind(next)
  }
  async function disconnect() {
    if (!link || busy) return
    hold(true)
    try {
      await api('/api/ssh', { action: 'close', session: link.session }, chat)
    } catch (e) {
      if (!(e instanceof Refused)) {
        warn('未收到断开回执，请重试。')
        return
      }
    } finally {
      hold(false)
    }
    sessionStorage.removeItem(slot)
    bind(undefined)
    show('idle')
    edit('')
    warn('')
    exit(null)
  }
  return (
    <div className="ssh-view">
      <div className="ssh-head" data-human-only="">
        <h2>
          <SquareTerminal />
          SSH 终端
        </h2>
        <span data-ssh={status} role="status">
          {labels[status]}
          {code !== null ? ' · ' + code : ''}
        </span>
        {link && (
          <button
            disabled={busy}
            onClick={(e) => {
              if (e.isTrusted) void disconnect()
            }}
          >
            {ended ? '关闭会话' : '断开连接'}
          </button>
        )}
      </div>
      {notice && (
        <div className="file-notice" role="alert">
          {notice}
        </div>
      )}
      {!link ? (
        <section className="sheet ssh-start" data-human-only="">
          <PlugZap />
          <h3>连接主机</h3>
          <label>
            SSH 主机
            <select
              value={host.id}
              onChange={(e) => {
                pick(e.target.value)
                unlock('')
              }}
              disabled={busy}
            >
              {catalog.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <p data-private="">
            {host.user} @ {host.host} · {host.port}
          </p>
          {!catalog.demo && (
            <label>
              本机解锁码
              <input
                type="password"
                autoComplete="off"
                value={pin}
                onChange={(e) => unlock(e.target.value)}
              />
            </label>
          )}
          <small>
            <LockKeyhole />
            {catalog.demo
              ? '临时密钥 · 本机 OpenSSH · 隔离目录'
              : '使用已登记的公钥认证与主机密钥'}
          </small>
          <button
            className="primary"
            disabled={busy || (!catalog.demo && !pin)}
            onClick={(e) => {
              if (e.isTrusted) void connect()
            }}
          >
            <Plug />
            连接 SSH
          </button>
          <small>
            连接后可直接输入命令。离开页面后保留连接 3 分钟，断开后不自动登录。
          </small>
        </section>
      ) : (
        <>
          <div className="ssh-caption" data-private="">
            {host.name} · {host.host}:{host.port} · OpenSSH
          </div>
          <div
            className="ssh-screen"
            data-human-only=""
            data-private=""
            ref={screen}
            onClick={() => term.current?.focus()}
          />
          <div className="ssh-keys" data-human-only="">
            {shortcuts.map(([k, v]) => (
              <button
                key={k}
                disabled={!active}
                onClick={(e) => {
                  if (e.isTrusted) {
                    write.current?.(v)
                    term.current?.focus()
                  }
                }}
              >
                {k}
              </button>
            ))}
          </div>
          <div className="ssh-line" role="group" aria-label="SSH 单行命令">
            <Keyboard />
            <input
              aria-label="命令草稿"
              placeholder="输入命令，按 Enter 发送"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              disabled={!active}
              value={draft}
              onChange={(e) => edit(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.isTrusted &&
                  e.key === 'Enter' &&
                  !e.nativeEvent.isComposing &&
                  write.current?.(draft + '\r')
                )
                  edit('')
              }}
            />
            <button
              className="primary"
              data-human-only=""
              disabled={!active}
              aria-label="发送命令"
              onClick={(e) => {
                if (e.isTrusted && write.current?.(draft + '\r')) edit('')
              }}
            >
              <ArrowUp />
            </button>
          </div>
          <small>
            直接在终端输入，或在下方编辑。Agent 仅可提议草稿，无法读取终端回显。
          </small>
        </>
      )}
    </div>
  )
}
