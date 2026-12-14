import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  Clock3,
  FolderOpen,
  MessageCircle,
  Quote,
  Send,
  UserRound,
  PanelsTopLeft,
  Share2,
  FileText,
} from 'lucide-react'
import { useModel, update, delegate, intent, message, result } from '../mock'
import type { ChatMessage } from '../types/astral'
import { Sources } from './Workbench'
import { PaParticles } from './PaParticles'

export const pages = {
  pa: '个人助手',
  experts: '专家',
  work: '工作台',
  project: '交互研究',
  single: '独立对话',
  temp: '临时对话',
  sharing: '成果分享',
}
export type Page = keyof typeof pages
type ChatPage = Exclude<Page, 'work' | 'sharing'>
export function SpaceNav({
  page,
  go,
  mobile = false,
}: {
  page: Page
  go: (id: Page) => void
  mobile?: boolean
}) {
  const s = useModel()
  const item = (id: Page, Icon: typeof Clock3) => (
    <button aria-pressed={page === id} onClick={() => go(id)}>
      <Icon />
      {pages[id]}
    </button>
  )
  return (
    <nav aria-label="我的空间">
      {item('pa', MessageCircle)}
      {item('experts', UserRound)}
      {item('work', PanelsTopLeft)}
      {mobile && s.tasks[0]?.artifactId && item('sharing', Share2)}
      {s.scene !== 'S02' && (
        <>
          <small>项目对话</small>
          {item('project', FolderOpen)}
          {s.moved && item('single', FolderOpen)}
        </>
      )}
      <small>其他对话</small>
      {!s.moved && item('single', MessageCircle)}
      {item('temp', Clock3)}
      <small>user-a · 本地仿真</small>
    </nav>
  )
}
const topics = {
  pa: ['明天的计划怎么安排？'],
  experts: ['两份资料有什么共识？', '列出核对步骤'],
  project: ['概括研究结论', '下一步怎么验证？'],
  single: ['帮我列一份会议提纲', '如何整理讨论记录？'],
  temp: ['给我一个破冰问题', '想一个讨论主题'],
}
function reply(page: ChatPage, text: string) {
  if (page === 'temp')
    return text.includes('主题')
      ? '可以聊聊「最近一次让工作变简单的小改变」。'
      : '试试问大家：如果今天能省下一小时，你最想用它做什么？'
  if (page === 'single')
    return text.includes('记录')
      ? '把记录分成决定、依据和待办。每条待办补上负责人和截止时间。'
      : '建议用 5 分钟对齐目标，15 分钟讨论分歧，最后 5 分钟确认责任人和下一步。'
  if (text.includes('明天')) return '明天可以先核对资料来源，再安排讨论。'
  if (page === 'pa') return '收到，已记在本次演示对话中。'
  return /验证|核对/.test(text)
    ? '先从手机发起委派，再发送一条普通消息。回到桌面后，检查是否只有一个任务，并逐条打开两份来源。'
    : result
}

export function Conversation({
  page,
  desktop = false,
  viewTask,
}: {
  page: ChatPage
  desktop?: boolean
  viewTask: () => void
}) {
  const s = useModel()
  const temporary = page === 'temp'
  const slot = s.epoch + (desktop ? '-desktop-' : '-mobile-') + page
  const [input, setInput] = useState(() =>
    temporary ? '' : (sessionStorage.getItem(slot) ?? ''),
  )
  const [temp, setTemp] = useState<ChatMessage[]>([])
  const [move, ask] = useState(false)
  const [request, preview] = useState('')
  const [files, show] = useState(false)
  const flow = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const thread = temporary ? temp : (s.messages[page] ?? [])
  const pa = page === 'pa'
  const empty = s.scene === 'S02'
  const scoped = (page === 'project' || page === 'experts') && !empty
  const canDelegate = pa && !s.tasks.length
  const details = {
    pa: '个人空间',
    project: '项目 p1 · 交互研究',
    experts: '资料研究员 · e1 / p1',
    temp: '离开对话后清空',
    single: s.moved ? '已移入项目 p2' : '仅自己可见',
  }
  const edit = (value: string) => {
    setInput(value)
    if (!temporary) sessionStorage.setItem(slot, value)
  }
  useLayoutEffect(() => {
    if (flow.current) flow.current.scrollTop = flow.current.scrollHeight
  }, [thread.length, request, files, move])
  function send(text: string) {
    text = text.trim()
    if (!text) return
    if (canDelegate && /委派|整理.*摘要/.test(text)) {
      preview(text)
      return
    }
    const pair = [message(text, 'user'), message(reply(page, text))]
    if (temporary) setTemp((items) => [...items, ...pair])
    else
      update((m) => {
        const history = (m.messages[page] ??= [])
        history.push(...pair)
      })
    if (text === input.trim()) edit('')
  }
  if (page === 'experts' && empty)
    return <div className="scroll">暂无专家或偏好</div>
  return (
    <div className="conversation column">
      <div ref={flow} className="scroll chatflow">
        <div className="reading">
          {thread.length === 0 && (
            <div className="welcome">
              <PaParticles size={50} />
              <h2>{page === 'experts' ? '资料研究员' : pages[page]}</h2>
              <p>{details[page]}</p>
            </div>
          )}
          {thread.map((m, i) => (
            <div className={'turn ' + m.role} key={m.id}>
              <small>
                {m.role === 'user'
                  ? '我'
                  : page === 'experts'
                    ? '资料研究员'
                    : '星屿'}
                　{m.time}
              </small>
              <div className="bubble">{m.text}</div>
              {pa && i === 0 && s.tasks.length > 0 && (
                <div className="receipt" tabIndex={-1} id="desk-receipt">
                  <button className="chip" onClick={viewTask}>
                    {s.lost ? '核对回执' : '查看任务'}
                    <ArrowUpRight />
                  </button>
                </div>
              )}
              {m.role === 'assistant' && (
                <button
                  aria-label="引用回复"
                  className="quote"
                  onClick={() => {
                    edit('> ' + m.text + '\n' + input)
                    editor.current?.focus()
                  }}
                >
                  <Quote />
                  引用
                </button>
              )}
            </div>
          ))}
          {files && (
            <div className="sheet">
              <h3>项目资料 · 只读</h3>
              <Sources />
            </div>
          )}
          {move && !s.moved && (
            <div className="sheet">
              <h3>移入项目 p2？</h3>
              <p>
                当前 {thread.length} 条消息将对项目成员可见，草稿保留在本机。
              </p>
              <button onClick={() => ask(false)}>返回</button>
              <button
                className="primary"
                onClick={() =>
                  update((m) => {
                    m.moved = true
                  })
                }
              >
                确认移入
              </button>
            </div>
          )}
          {request && canDelegate && (
            <div className="sheet">
              <h3>
                <Send />
                委派范围确认
              </h3>
              {empty ? (
                <p>尚未连接电脑，仍可继续对话。</p>
              ) : (
                <>
                  <p>{request}</p>
                  <small>资料研究员 · 交互研究 p1 · 成果仅自己可见</small>
                  <Sources />
                </>
              )}
              <button
                onClick={() => {
                  edit(request)
                  preview('')
                  editor.current?.focus()
                }}
              >
                退回草稿
              </button>
              {!empty && (
                <button
                  className="primary"
                  onClick={() => {
                    delegate(request)
                    preview('')
                    if (request === input.trim()) edit('')
                  }}
                >
                  确认委派
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="reading composer">
        <div className="tools">
          {topics[page].map((text) => (
            <button key={text} className="chip" onClick={() => send(text)}>
              {text}
            </button>
          ))}
          {canDelegate && !request && (
            <button
              className="chip"
              onClick={() => preview(input.trim() || intent)}
            >
              <Send />
              委派专家
            </button>
          )}
          {scoped && (
            <button
              className="chip"
              aria-pressed={files}
              onClick={() => show(!files)}
            >
              <FileText />
              {files ? '收起资料' : '查看资料'}
            </button>
          )}
          {page === 'single' && !s.moved && (
            <button className="chip" onClick={() => ask(true)}>
              <FolderOpen />
              移入项目
            </button>
          )}
        </div>
        <div className="writebox">
          <textarea
            ref={editor}
            aria-label="对话内容"
            rows={2}
            value={input}
            placeholder={
              '发消息给' + (page === 'experts' ? '资料研究员' : '星屿') + '…'
            }
            onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault()
                send(input)
              }
            }}
          />
          <div className="between">
            <small>{details[page]} · 模拟回复</small>
            <button
              aria-label="发送"
              disabled={!input.trim()}
              className="primary"
              onClick={() => send(input)}
            >
              <ArrowUp />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
