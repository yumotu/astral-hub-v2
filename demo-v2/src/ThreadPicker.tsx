import { useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  LockKeyhole,
  MessageSquarePlus,
  UserRound,
} from 'lucide-react'
import { id, type State } from './localApi'

export type Thread = { key: string; title: string; expert: string }

// Only a leading command is special. Keep addresses and filesystem paths as PA text.
export function expertMention(
  text: string,
  data: State,
  locked: string,
  pending: boolean,
) {
  const match = text
    .trimStart()
    .match(
      /^(?:[/／]?[＠@]|[/／](?=e\d*(?:\s|$)|\s|$))([^\s:：]*)(?:[\s:：]+([\s\S]*))?$/i,
    )
  if (!match) return
  const query = match[1].toLowerCase()
  const task = (match[2] || '').trim()
  const exact = data.experts.some((e) => e.id === query)
  const options = data.experts.filter(
    (e) =>
      (!locked || e.id === locked) &&
      (exact
        ? e.id === query
        : e.id.startsWith(query) || '资料研究员'.includes(query)),
  )
  const issue = pending
    ? '请先确认当前委派或退回草稿。'
    : locked === 'mixed'
      ? '历史对话含多位专家，请新建对话。'
      : options.length
        ? ''
        : locked
          ? '本对话已固定 ' + locked + '，更换专家请新建对话。'
          : '没有匹配的专家，请检查编号。'
  return { task, options, issue }
}

function ExpertLabel({ expert }: { expert: State['experts'][number] }) {
  const { id, template } = expert
  return (
    <>
      <UserRound />
      <span>
        资料研究员 · {id}
        <small>
          {template.capability === 'compare' ? '分项对照' : '整理摘要'} ·{' '}
          {template.instruction === 'cited' ? '标注来源' : '简洁表述'}
        </small>
      </span>
    </>
  )
}

export function MentionList({
  mention,
  active,
  choose,
  create,
}: {
  mention: NonNullable<ReturnType<typeof expertMention>>
  active: number
  choose: (id: string) => void
  create?: () => void
}) {
  const selected = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <div
      className="expert-menu mentions"
      onMouseDown={(e) => e.preventDefault()}
    >
      {mention.issue ? (
        <>
          <p role="alert">{mention.issue}</p>
          {create && (
            <button onClick={create}>
              <MessageSquarePlus />
              新建对话
            </button>
          )}
        </>
      ) : (
        <>
          <strong>委派给专家</strong>
          <p>
            {mention.task
              ? '选中后确认项目和资料范围。'
              : '选择专家后，输入要委派的任务。'}
          </p>
          <div role="listbox" id="expert-options" aria-label="专家候选">
            {mention.options.map((e, index) => (
              <button
                key={e.id}
                id={'mention-' + e.id}
                ref={index === active ? selected : null}
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                onClick={() => choose(e.id)}
              >
                <ExpertLabel expert={e} />
                {index === active && <Check />}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function read(key: string) {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}
function save(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value)
  } catch {
    /* In-memory navigation remains available. */
  }
}

// Derive the binding from accepted tasks, never from an unconfirmed picker value.
export function useThreads(data?: State) {
  const slot = 'threads.' + data?.chat
  const [local, set] = useState<{
    slot: string
    current: string
    drafts: string[]
  }>()
  const current = local?.slot === slot ? local.current : read(slot) || 'main'
  const drafts =
    local?.slot === slot
      ? local.drafts
      : (read(slot + '.drafts') || '').split(',').filter(Boolean)
  const threads = new Map<string, Thread>()
  const add = (key: string, title: string) => {
    if (!threads.has(key)) threads.set(key, { key, title, expert: '' })
    return threads.get(key)!
  }
  add('main', '主对话')
  const experts = new Map(data?.tasks.map((t) => [t.task_id, t.expert]))
  for (const m of data?.messages || []) {
    const t = add(m.thread, m.text.slice(0, 26))
    const expert = m.task && experts.get(m.task)
    if (expert) t.expert = t.expert && t.expert !== expert ? 'mixed' : expert
  }
  const unsent = drafts.filter((key) => !threads.has(key))
  unsent.forEach((key) => add(key, '新对话 · 草稿'))
  const active = add(current, '新对话')
  function switchTo(next: string) {
    const pending = threads.has(next) ? unsent : [...unsent, next]
    set({ slot, current: next, drafts: pending })
    save(slot, next)
    save(slot + '.drafts', pending.join(','))
  }
  return {
    active,
    threads: Array.from(threads.values()),
    switchTo,
    create: () => switchTo(id()),
  }
}

export function ExpertPicker({
  data,
  selected,
  locked,
  choose,
  create,
}: {
  data: State
  selected: string
  locked: string
  choose: (expert: string) => void
  create: () => void
}) {
  const [open, toggle] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) toggle(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return (
    <div
      className="expert-picker"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          toggle(false)
          trigger.current?.focus()
        }
      }}
    >
      <button
        className="expert-trigger"
        ref={trigger}
        aria-expanded={open}
        aria-label={locked ? '查看固定专家' : '选择专家'}
        onClick={() => toggle(!open)}
      >
        {locked ? <LockKeyhole /> : <UserRound />}
        {locked === 'mixed'
          ? '历史对话'
          : selected
            ? '资料研究员 ' + selected
            : '选择专家'}
        <ChevronDown />
      </button>
      {open && (
        <div role="group" aria-label="对话专家" className="expert-menu">
          {locked ? (
            <>
              <strong>
                {locked === 'mixed'
                  ? '保留原有专家记录'
                  : '本对话已固定 · ' + locked}
              </strong>
              <p>更换专家需要新建对话。原消息和任务会保留。</p>
              <button onClick={create}>
                <MessageSquarePlus />
                新建对话
              </button>
            </>
          ) : (
            <>
              <strong>选择本对话的专家</strong>
              <p>首次确认委派后固定，后续任务可选择不同项目。</p>
              {data.experts.map((e) => (
                <button
                  key={e.id}
                  aria-label={'选择 ' + e.id}
                  aria-pressed={selected === e.id}
                  onClick={() => {
                    choose(e.id)
                    toggle(false)
                    trigger.current?.focus()
                  }}
                >
                  <ExpertLabel expert={e} />
                  {selected === e.id && <Check />}
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  )
}
