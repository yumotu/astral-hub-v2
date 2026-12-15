import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  X,
  CheckCheck,
  Plus,
  CalendarDays,
  Mail,
  PencilLine,
  ChevronRight,
  Inbox,
} from 'lucide-react'
import {
  api,
  id,
  type Extension,
  type Letter,
  type Mailbox,
  type Appointment,
  type CalendarBook,
  type Command,
} from './localApi'
import type { AppControls } from './AppLibrary'
import './office.css'

type Props = Pick<AppControls, 'manage'> & {
  tile: Extension
  chat: string
  revision: number
  now: number
  book: string
  selectBook: (name: string) => void
  inspect: () => void
}
const labels = { work: '工作', personal: '个人' }
const stamp = (seconds: number, offset = 8) =>
  new Date((seconds + offset * 3600) * 1000).toISOString().slice(0, 16)
const day = (s: number) => stamp(s).slice(0, 10)
const hm = (s: number) => stamp(s).slice(11)
const brief = (s: number) => stamp(s).slice(5).replace('T', ' ')
const instant = (value: string, offset: number) =>
  Date.parse(value + 'Z') / 1000 - offset * 3600
function period(item: Pick<Appointment, 'start' | 'minutes'>) {
  const end = item.start + item.minutes * 60
  return (
    brief(item.start) +
    ' – ' +
    (day(end) === day(item.start) ? hm(end) : brief(end))
  )
}
function today(t: Appointment, now: number) {
  return (
    day(t.start) <= day(now) && day(t.start + t.minutes * 60 - 1) >= day(now)
  )
}
export function officeSummary(tile: Extension, book: string, now: number) {
  const data = tile.office!
  if (data.kind === 'mail')
    return (
      data.items.filter((t) => t.unread).length +
      ' 封未读 · 共 ' +
      data.items.length +
      ' 封'
    )
  const cal = data.books.find((b) => b.id === book) ?? data.books[0]
  return (
    labels[cal.id] +
    '日历 · 今日 ' +
    cal.items.filter((t) => today(t, now)).length +
    ' 项'
  )
}
function Sheet({
  title,
  close,
  children,
}: {
  title: string
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      className="office-sheet"
      ref={ref}
      aria-label={title}
      onCancel={close}
    >
      <div className="between">
        <small>{title} · 本机仿真</small>
        <span data-agent-slot="" />
        <button aria-label="关闭详情" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function OfficeTile(p: Props) {
  const data = p.tile.office!
  if (data.kind === 'mail') return <MailTile {...p} box={data} />
  const book = data.books.find((b) => b.id === p.book) ?? data.books[0]
  return <AgendaTile {...p} key={book.id} calendar={book} books={data.books} />
}
function MailTile({
  tile,
  box,
  inspect,
  manage,
  revision,
}: Props & { box: Mailbox }) {
  const [opened, open] = useState('')
  const [status, say] = useState('')
  const [busy, wait] = useState(false)
  const unread = box.items.filter((item) => item.unread)
  const compact = tile.metric === 'mail_unread'
  const items = compact ? unread : box.items
  const letter = box.items.find((item) => item.id === opened)
  async function receive() {
    wait(true)
    const r = await manage({
      action: 'app_mail_receive',
      app: 'mail',
      revision,
      op: id(),
    })
    say(r ? '' : '未确认来信，请核对收件箱。')
    wait(false)
  }
  return (
    <div className="office-content">
      <div className="office-line">
        {compact ? (
          <span className="mail-number">
            <b>{unread.length}</b>封未读
          </span>
        ) : (
          <small>合成邮箱 · {box.items.length} 封</small>
        )}
        {box.items.length < box.capacity && (
          <button className="office-soft" disabled={busy} onClick={receive}>
            <Plus />
            模拟来信
          </button>
        )}
      </div>
      {status && <small role="alert">{status}</small>}
      {!items.length && (
        <div className="office-empty">
          <Inbox />
          {box.items.length ? '邮件已全部读完' : '收件箱为空'}
        </div>
      )}
      {items.map((t) => (
        <button className="office-row" key={t.id} onClick={() => open(t.id)}>
          <i className={t.unread ? 'unread' : ''} />
          <span>
            <strong>{t.subject}</strong>
            <small>
              {t.sender}
              {t.draft ? ' · 草稿' : ''}
            </small>
          </span>
          <small>{hm(t.received)}</small>
        </button>
      ))}
      {letter && (
        <LetterView
          key={letter.id + ':' + box.draft}
          item={letter}
          box={box}
          close={() => open('')}
          manage={manage}
          revision={revision}
          inspect={inspect}
        />
      )}
    </div>
  )
}
function LetterView({
  item,
  box,
  close,
  manage,
  revision,
  inspect,
}: Pick<Props, 'manage' | 'revision' | 'inspect'> & {
  item: Letter
  box: Mailbox
  close: () => void
}) {
  const [draft, edit] = useState(item.draft ?? '')
  const [base, setBase] = useState(item.draft)
  const [notice, say] = useState('')
  const [busy, wait] = useState(false)
  const stale = base !== item.draft
  async function change(mark: boolean) {
    wait(true)
    const result = await manage({
      app: 'mail',
      op: id(),
      revision,
      entry: item.id,
      version: item.version,
      ...(mark
        ? { action: 'app_mail_read' }
        : { action: 'app_mail_draft', text: draft }),
    })
    wait(false)
    if (!result) {
      say('操作未确认，请核对最新邮件。')
      return
    }
    if (!mark) setBase(draft)
    say(mark ? '已标为已读' : '回复草稿已保存，未发送。')
  }
  return (
    <Sheet title="邮件详情" close={close}>
      <h2>{item.subject}</h2>
      <div className="office-byline">
        <Mail />
        {item.sender} · {brief(item.received)} · {item.unread ? '未读' : '已读'}
      </div>
      <p className="office-body">{item.body}</p>
      {item.unread && box.state && (
        <button
          className="office-soft"
          disabled={busy}
          onClick={() => change(true)}
        >
          <CheckCheck />
          标为已读
        </button>
      )}
      {box.draft && (
        <>
          <label>
            回复草稿
            <textarea
              aria-label="回复草稿"
              placeholder="保存在合成邮箱，不会发送"
              maxLength={1500}
              rows={4}
              value={draft}
              onChange={(e) => {
                edit(e.target.value)
                say('')
              }}
            />
          </label>
          {stale && (
            <p role="alert">另一窗口已修改草稿，请重新打开邮件核对。</p>
          )}
          <button
            className="primary"
            disabled={busy || stale || !draft.trim() || draft === item.draft}
            onClick={() => change(false)}
          >
            <PencilLine />
            保存草稿
          </button>
        </>
      )}
      {(!box.draft || (!box.state && item.unread)) && (
        <button
          className="office-soft"
          onClick={() => {
            close()
            inspect()
          }}
        >
          管理邮件权限
          <ChevronRight />
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
    </Sheet>
  )
}

function AgendaTile({
  calendar,
  books,
  tile,
  selectBook,
  now,
  inspect,
  ...rest
}: Props & { calendar: CalendarBook; books: CalendarBook[] }) {
  const [editor, setEditor] = useState<Appointment | 'new'>()
  const [notice, say] = useState('')
  const [all, toggle] = useState(false)
  const daily = tile.metric === 'calendar_today'
  const entries = calendar.items.filter((t) =>
    daily ? today(t, now) : all || t.start + t.minutes * 60 > now,
  )
  function edit(t: Appointment | 'new') {
    say('')
    setEditor(t)
  }
  return (
    <div className="office-content">
      <div className="office-line">
        <select
          aria-label="选择日历"
          value={calendar.id}
          onChange={(e) => selectBook(e.target.value)}
        >
          {books.map((b) => (
            <option value={b.id} key={b.id}>
              {labels[b.id]}日历
            </option>
          ))}
        </select>
        {!daily && (
          <button className="all-events" onClick={() => toggle(!all)}>
            {all ? '仅看近期' : '全部'}
          </button>
        )}
        {calendar.write ? (
          <button className="office-soft" onClick={() => edit('new')}>
            <Plus />
            新增
          </button>
        ) : (
          <button className="office-soft" onClick={inspect}>
            只读 · 授权
          </button>
        )}
      </div>
      <small className="zone-note">
        {daily ? day(now) + ' · ' : ''}北京时间 UTC+8
      </small>
      {notice && <small role="status">{notice}</small>}
      {!entries.length && (
        <div className="office-empty">
          <CalendarDays />
          {!calendar.items.length
            ? '日历为空'
            : daily
              ? '今天暂无安排'
              : '近期暂无安排'}
        </div>
      )}
      {entries.map((t) => (
        <button
          className="office-row appointment"
          key={t.id}
          onClick={() => edit(t)}
        >
          <span>
            <strong>{t.title}</strong>
            <small>{period(t)}</small>
          </span>
          <ChevronRight />
        </button>
      ))}
      {editor && (
        <EventSheet
          {...rest}
          now={now}
          calendar={calendar}
          original={editor}
          close={(message = '') => {
            setEditor(undefined)
            say(message)
          }}
        />
      )}
    </div>
  )
}

type Preview = { proof: string | null; conflicts: Appointment[] }
function EventSheet({
  original,
  calendar,
  revision,
  chat,
  manage,
  close,
  now,
}: Pick<Props, 'revision' | 'chat' | 'manage' | 'now'> & {
  original: Appointment | 'new'
  calendar: CalendarBook
  close: (message?: string) => void
}) {
  const item = original === 'new' ? undefined : original
  const [title, name] = useState(item?.title ?? '')
  const [offset, zone] = useState(8)
  const [value, when] = useState(
    stamp(item?.start ?? Math.ceil((now + 900) / 1800) * 1800),
  )
  const [minutes, duration] = useState(item?.minutes ?? 30)
  const [preview, show] = useState<{ command: Command; result: Preview }>()
  const [problem, report] = useState('')
  const [busy, wait] = useState(false)
  const seconds = instant(value, offset)
  const stale =
    (item &&
      calendar.items.find((t) => t.id === item.id)?.version !== item.version) ||
    (preview && preview.command.revision !== revision)
  const invalid =
    !title.trim() ||
    !Number.isFinite(seconds) ||
    seconds < 946684800 ||
    seconds >= 4102444800
  async function check() {
    const command = {
      action: 'app_event_preview',
      app: 'calendar',
      revision,
      op: id(),
      entry: item?.id ?? 'new',
      version: item?.version ?? 0,
      book: calendar.id,
      text: title.trim(),
      start: seconds,
      minutes,
    }
    wait(true)
    report('')
    try {
      show({
        command,
        result: await api<Preview>('/api/action', command, chat),
      })
    } catch {
      report('无法核对当前日程，请关闭后重试。')
    } finally {
      wait(false)
    }
  }
  async function confirm() {
    if (!preview?.result.proof || stale || busy || !calendar.write) return
    wait(true)
    const reply = await manage({
      ...preview.command,
      action: 'app_event_save',
      proof: preview.result.proof,
    })
    wait(false)
    if (reply) close(item ? '改期已保存' : '日程已新增')
    else {
      show(undefined)
      report('操作未确认，请先核对时间、版本和最新日程。')
    }
  }
  return (
    <Sheet title={item ? '日程详情' : '新增日程'} close={() => close()}>
      <h2>{labels[calendar.id]}日历</h2>
      <fieldset disabled={busy || !!preview || !calendar.write}>
        <label>
          事项名称
          <input
            aria-label="事项名称"
            placeholder="例如，阅读访谈回顾"
            maxLength={80}
            value={title}
            onChange={(e) => name(e.target.value)}
          />
        </label>
        <label>
          开始时间
          <input
            aria-label="开始时间"
            type="datetime-local"
            value={value}
            onChange={(e) => when(e.target.value)}
          />
        </label>
        <div className="office-line">
          <label>
            时区
            <select
              aria-label="时区"
              value={offset}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (Number.isFinite(seconds)) when(stamp(seconds, next))
                zone(next)
              }}
            >
              <option value={8}>北京 UTC+8</option>
              <option value={0}>UTC</option>
            </select>
          </label>
          <label>
            时长
            <select
              aria-label="时长"
              value={minutes}
              onChange={(e) => duration(Number(e.target.value))}
            >
              {[15, 30, 45, 60, 90, 120].map((n) => (
                <option key={n} value={n}>
                  {n} 分钟
                </option>
              ))}
            </select>
          </label>
        </div>
      </fieldset>
      {stale && <p role="alert">日程或授权已更新，请重新打开核对。</p>}
      {problem && <p role="alert">{problem}</p>}
      {!calendar.write ? (
        <p>此日历仅可查看。</p>
      ) : preview ? (
        <div className="event-review">
          <strong>北京时间 · {period({ start: seconds, minutes })}</strong>
          {preview.result.conflicts.length ? (
            <div role="alert">
              时段冲突，请调整时间。
              {preview.result.conflicts.map((t, i) => (
                <p key={i}>
                  {period(t)} · {t.title}
                </p>
              ))}
            </div>
          ) : (
            <p>未发现冲突，确认后写入合成日历。</p>
          )}
          <div className="office-line">
            <button disabled={busy} onClick={() => show(undefined)}>
              取消预览
            </button>
            {preview.result.proof && (
              <button
                className="primary"
                disabled={busy || !!stale}
                onClick={confirm}
              >
                {item ? '确认改期' : '确认新增'}
              </button>
            )}
          </div>
        </div>
      ) : (
        <button
          className="primary"
          disabled={busy || !!stale || invalid}
          onClick={check}
        >
          预览冲突
        </button>
      )}
    </Sheet>
  )
}
