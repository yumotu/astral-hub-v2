import React from 'react'
import { ArrowUp, Send, ShieldCheck } from 'lucide-react'
import { ChatMessage, DelegationDraft } from '../types/astral'

interface MobilePaViewProps {
  messages: ChatMessage[]
  draft: DelegationDraft | null
  onSendMessage: (text: string) => void
  onConfirmDelegation: () => void
  onRejectDelegation: () => void
  request: string
  receipt: React.ReactNode
  input: string
  setInput: (value: string) => void
  children: React.ReactNode
  canDelegate: boolean
  onDelegate: () => void
}

export const MobilePaView: React.FC<MobilePaViewProps> = ({
  messages,
  draft,
  onSendMessage,
  onConfirmDelegation,
  onRejectDelegation,
  request,
  receipt,
  input,
  setInput,
  children,
  canDelegate,
  onDelegate,
}) => {
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = input.trim()
    if (!trimmed) return
    onSendMessage(trimmed)
  }

  const flow = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (flow.current) flow.current.scrollTop = flow.current.scrollHeight
  }, [messages.length, draft?.confirmed])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-[#E8E6DF] bg-[#F8F7F4]/80 px-4 py-1.5 text-[10px] text-[#6E6B64]">
        <span className="flex items-center gap-1">
          <ShieldCheck className="h-3 w-3" /> 仅限 PA 获准范围
        </span>
        <span>右滑导航 · 左滑通知台</span>
      </div>

      <div
        ref={flow}
        className="custom-scroll flex-1 space-y-3 overflow-y-auto px-3.5 py-3"
      >
        {children}
        {messages.map((m) => (
          <div
            key={m.id}
            className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            <div
              className={`max-w-[86%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${
                m.role === 'user'
                  ? 'bg-[#1C1B18] text-white'
                  : 'border border-[#E8E6DF] bg-white text-[#1C1B18]'
              }`}
            >
              <div>{m.text}</div>
              <div
                className={`font-mono-num mt-1 text-[10px] ${
                  m.role === 'user'
                    ? 'text-white/50 text-right'
                    : 'text-[#6E6B64]'
                }`}
              >
                {m.time}
              </div>
            </div>
          </div>
        ))}

        {receipt}
        {draft && !draft.confirmed && (
          <div className="rounded-2xl border border-[#E8E6DF] bg-white p-3.5 shadow-sm">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-[#1C1B18]">
                <Send className="h-3.5 w-3.5" /> 委派范围确认
              </span>
              <span className="font-mono-num rounded-full border border-[#E8E6DF] bg-[#F8F7F4] px-2 py-0.5 text-[10px] text-[#6E6B64]">
                {draft.operationId}
              </span>
            </div>
            <p className="mb-2 text-sm">{request}</p>
            <div className="space-y-2 rounded-xl bg-[#F8F7F4] p-2.5 text-[11px]">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="text-[10px] text-[#6E6B64]">执行专家</div>
                  <div className="font-medium text-[#1C1B18]">
                    {draft.expertName}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[#6E6B64]">归属项目</div>
                  <div className="font-mono-num font-medium text-[#1C1B18]">
                    {draft.projectId}
                  </div>
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#6E6B64]">只读资料范围</div>
                <div className="font-medium text-[#1C1B18]">
                  {draft.sources.join('、')}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#6E6B64]">成果可见人</div>
                <div className="font-medium text-[#1C1B18]">
                  {draft.visibleTo}
                </div>
              </div>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                onClick={onRejectDelegation}
                className="rounded-full border border-[#E8E6DF] bg-white py-2 text-xs font-medium text-[#6E6B64] hover:text-[#1C1B18]"
              >
                退回草稿
              </button>
              <button
                onClick={onConfirmDelegation}
                className="rounded-full bg-[#1C1B18] py-2 text-xs font-medium text-white hover:bg-black"
              >
                确认委派
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 纯粹底部对话栏：无 4 Tab 底栏 */}
      <div className="border-t border-[#E8E6DF] bg-[#F8F7F4] px-3 pb-3 pt-2">
        <div className="mb-2 flex flex-wrap gap-1.5">
          <button
            onClick={() => onSendMessage('明天的计划怎么安排？')}
            className="rounded-full border border-[#E8E6DF] bg-white px-2.5 py-1 text-[11px] text-[#1C1B18] hover:bg-[#EFECE4]"
          >
            另问：明天的计划？
          </button>
          {canDelegate && (
            <button className="chip" onClick={onDelegate}>
              委派专家
            </button>
          )}
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex items-center gap-2 rounded-full border border-[#E8E6DF] bg-white py-1.5 pl-3.5 pr-1.5 shadow-sm focus-within:border-[#1C1B18]"
        >
          <input
            aria-label="PA 消息"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="发消息给星屿…"
            className="min-w-0 flex-1 bg-transparent text-xs text-[#1C1B18] placeholder-[#6E6B64] outline-none"
          />
          <button
            type="submit"
            aria-label="发送"
            className="flex h-7 w-7 items-center justify-center rounded-full bg-[#1C1B18] text-white hover:bg-black"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
        </form>
      </div>
    </div>
  )
}
