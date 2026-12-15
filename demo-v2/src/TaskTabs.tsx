import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppWindow, RotateCcw, X } from 'lucide-react'
import type { State } from './localApi'

const query = new URLSearchParams(location.search)
const detached = query.get('window') === 'task'
export function layoutKey(chat: string, mobile: boolean) {
  return (
    'local.layout.' +
    chat +
    (mobile ? '.phone' : detached ? '.window.' + query.get('task') : '.desktop')
  )
}
export function restoreTask(data: State, mobile: boolean) {
  const recent = localStorage.getItem(layoutKey(data.chat, mobile) + '.current')
  const key =
    detached && query.has('restore')
      ? recent || query.get('task')
      : query.get('task') || recent
  return data.tasks.some((t) => t.task_id === key) ? key! : ''
}

export function TaskTabs({
  data,
  current,
  mobile,
  activate,
}: {
  data: State
  current: string
  mobile: boolean
  activate: (id: string) => void
}) {
  const slot = layoutKey(data.chat, mobile)
  const strip = useRef<HTMLDivElement>(null)
  const tasks = new Map(
    data.messages.filter((m) => m.task).map((m) => [m.task!, m.text]),
  )
  const [tabs, update] = useState(() =>
    (localStorage.getItem(slot + '.tabs') || '')
      .split(',')
      .filter((k) => tasks.has(k))
      .slice(-12),
  )
  const [last, remember] = useState(() =>
    localStorage.getItem(slot + '.window'),
  )
  const [blocked, warn] = useState(false)
  const valid = tabs.filter((k) => tasks.has(k))
  const shown =
    current && !valid.includes(current) ? [...valid, current].slice(-12) : valid
  const saved = shown.join(',')
  useLayoutEffect(() => {
    if (current) localStorage.setItem(slot + '.current', current)
    if (tabs.join(',') !== saved) update(shown)
    localStorage.setItem(slot + '.tabs', saved)
    const bar = strip.current
    const active = bar?.querySelector<HTMLElement>('[aria-pressed=true]')
    if (bar && active) {
      const offset = Number(localStorage.getItem(slot + '.offset'))
      bar.scrollLeft = offset
      const delta =
        active.getBoundingClientRect().left - bar.getBoundingClientRect().left
      if (delta < 0 || delta + active.offsetWidth > bar.clientWidth)
        bar.scrollLeft += delta
    }
  }, [slot, current, saved])
  useEffect(() => {
    if (!detached || mobile) return
    function save() {
      localStorage.setItem(
        slot + '.size',
        [outerWidth, outerHeight, screenX, screenY].join(','),
      )
    }
    save()
    window.addEventListener('pagehide', save)
    window.addEventListener('resize', save)
    return () => {
      window.removeEventListener('pagehide', save)
      window.removeEventListener('resize', save)
    }
  }, [slot, mobile])
  function popup(key: string, restore = false) {
    const [w, h, x, y] = (
      localStorage.getItem(
        'local.layout.' + data.chat + '.window.' + key + '.size',
      ) || '930,780,60,60'
    )
      .split(',')
      .map(Number)
    const width = Math.min(screen.availWidth, Math.max(w || 930, 500))
    const height = Math.min(screen.availHeight, Math.max(h || 780, 440))
    const left = Math.max(0, Math.min(x || 0, screen.availWidth - width))
    const top = Math.max(0, Math.min(y || 0, screen.availHeight - height))
    const opened = window.open(
      '/?view=desktop&window=task&task=' +
        encodeURIComponent(key) +
        (restore ? '&restore=1' : '') +
        '#tasks',
      'task_' + key,
      'popup,width=' +
        width +
        ',height=' +
        height +
        ',left=' +
        left +
        ',top=' +
        top,
    )
    warn(!opened)
    if (opened) {
      remember(key)
      localStorage.setItem(slot + '.window', key)
      opened.focus()
    }
  }
  if (!shown.length) return null
  return (
    <div className="task-switcher">
      <small>{mobile ? '快切' : detached ? '独立窗口' : '标签'}</small>
      <div
        ref={strip}
        className="task-strip"
        aria-label={mobile ? '手机快切' : '任务标签'}
        onScroll={(e) =>
          localStorage.setItem(
            slot + '.offset',
            String(e.currentTarget.scrollLeft),
          )
        }
      >
        {shown.map((k) => (
          <div className="task-tab" key={k}>
            <button
              aria-pressed={current === k}
              onClick={() => activate(k)}
              aria-label={'切换任务 ' + k.slice(0, 6)}
              title={tasks.get(k)}
            >
              {tasks.get(k)?.slice(0, 12)}
            </button>
            {shown.length > 1 && (
              <button
                aria-label={'关闭标签 ' + k.slice(0, 6)}
                onClick={() => {
                  const next = shown.filter((id) => id !== k)
                  update(next)
                  if (current === k) activate(next[next.length - 1])
                }}
              >
                <X />
              </button>
            )}
          </div>
        ))}
      </div>
      {!mobile && !detached && (
        <>
          <button
            disabled={!current}
            aria-label="独立窗口打开"
            title="独立窗口打开"
            onClick={() => popup(current)}
          >
            <AppWindow />
          </button>
          {last && tasks.has(last) && (
            <button
              aria-label="恢复上次窗口"
              title="恢复上次窗口及其活动标签"
              onClick={() => popup(last, true)}
            >
              <RotateCcw />
            </button>
          )}
        </>
      )}
      {blocked && <small role="alert">弹窗未打开</small>}
    </div>
  )
}
