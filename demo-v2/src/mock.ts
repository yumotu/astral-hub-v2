import { useSyncExternalStore } from 'react'
import type { ChatMessage, TaskItem } from './types/astral'

export const scenes = {
  S01: '委派与对话',
  S02: '新账号',
  S03: '回执丢失',
  S04: '事件乱序',
  S05: '抽屉与权限',
  S06: '专家记忆',
  S07: '分享撤销',
  B01: '审批与取消',
}
export type Scene = keyof typeof scenes
export const sources = ['用户访谈 · 摘要 A', '交互测试 · 摘要 B']
export const originals = [
  '参与者希望在手机上发出委派后，仍可以继续讨论其他问题。',
  '参与者核对成果时，需要从桌面返回原始资料，确认每条结论的依据。',
]
export const result =
  '用户希望委派后仍能继续聊天，也希望在桌面直接核对每条结论的出处。建议保留原对话的输入状态，并在成果旁提供逐条来源。'
export const intent = '请对照两份摘要，整理出用户最关心的问题。'
export const template = {
  name: '资料研究员',
  version: 1,
  skills: ['摘要对照', '来源标注'],
}
const now = () => new Date().toTimeString().slice(0, 8)
export function message(
  text: string,
  role: ChatMessage['role'] = 'assistant',
): ChatMessage {
  return { id: crypto.randomUUID(), role, text, time: now() }
}
export function task(status: TaskItem['status'], second = false): TaskItem {
  const n = second ? 2 : 1
  return {
    id: 't' + n,
    runId: 'r' + n,
    operationId: 'o' + n,
    projectId: 'p' + n,
    expertId: 'e' + n,
    expertName: second ? '项目助理' : '资料研究员',
    title: second ? '整理项目笔记' : '用户访谈与交互测试对照',
    status,
    seq: status === 'completed' ? 6 : status === 'queued' ? 1 : 2,
    updatedAt: now(),
    citations: second ? [] : sources,
    artifactId: status === 'completed' ? 'result-1' : undefined,
  }
}
type Control = '批准' | '拒绝' | '取消任务'
type RecordLine = { time: string; text: string; seq: number; op: string }
export interface Model {
  epoch: string
  scene: Scene
  tasks: TaskItem[]
  messages: Record<string, ChatMessage[]>
  logs: RecordLine[]
  request: string
  lost: boolean
  executions: number
  start?: number
  pending?: { kind: Control; id: string }
  moved?: boolean
  preference?: string
  share?: { id: string; expires: number; active: boolean }
}
function seed(scene: Scene): Model {
  const tasks: TaskItem[] = []
  if (scene === 'S04' || scene === 'S07') tasks.push(task('completed'))
  if (['S03', 'S05', 'S06'].includes(scene)) tasks.push(task('running'))
  if (scene === 'B01') tasks.push(task('waiting_approval'))
  if (scene === 'S05' || scene === 'S06') {
    const second = task('running', true)
    if (scene === 'S06') {
      second.expertId = 'e1'
      second.expertName = '资料研究员'
    }
    tasks.push(second)
  }
  const state: Model = {
    epoch: crypto.randomUUID(),
    scene,
    tasks,
    request: intent,
    lost: scene === 'S03',
    executions: tasks.length ? 1 : 0,
    messages: {
      pa:
        scene === 'S02'
          ? []
          : [
              message(intent, 'user'),
              message(
                '我会请资料研究员对照「交互研究」里的两份摘要，并附上原文出处。',
              ),
            ],
    },
    logs: [],
  }
  if (tasks.length)
    log(state, state.lost ? '首个回执丢失，等待核对' : '已载入合成快照')
  return state
}
function log(s: Model, text: string, op = 'o1') {
  s.logs.unshift({ text, op, time: now(), seq: s.tasks[0]?.seq ?? 0 })
}
function advance(s: Model, status: TaskItem['status'], seq: number) {
  const t = s.tasks[0]
  if (seq <= t.seq || t.status === 'completed' || t.status === 'cancelled') {
    log(s, '忽略事件 ' + seq + '，保留原状态')
    return
  }
  Object.assign(t, { status, seq, updatedAt: now() })
  if (status === 'completed') {
    t.artifactId = 'result-1'
    delete s.start
  }
  log(s, labels[status])
}
export const labels = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '等待审批',
  completed: '已完成',
  cancelled: '已取消',
}
const key = 'astral-v2-demo-2'
const lifetime = 600000
const remainingKey = (id: string) => key + '.remaining.' + id
const expiredKey = (id: string) => key + '.expired.' + id
// A closing document cannot await a lock. Keep its writes separate so a
// delayed checkpoint cannot replace a shorter one from another window.
const documentId = crypto.randomUUID()
function checkpoints(id: string) {
  const base = remainingKey(id)
  // Include the single shared key used by earlier demos.
  return Object.keys(localStorage).filter(
    (k) => k === base || k.startsWith(base + '.'),
  )
}
function clearCheckpoints(id: string) {
  for (const k of checkpoints(id)) localStorage.removeItem(k)
}
let expiryTimer: number | undefined
let deadline: { id: string; end: number } | undefined
function read(): Model {
  const model: Model = JSON.parse(localStorage.getItem(key)!)
  if (model?.share?.active && localStorage.getItem(expiredKey(model.share.id)))
    model.share.active = false
  return model
}
let current = read() || seed('S01')
if (!localStorage.getItem(key))
  localStorage.setItem(key, JSON.stringify(current))
const listeners = new Set<() => void>()
// A wall-clock correction or a storage refresh must never extend a live grant.
function checkExpiry() {
  const grant = current.share
  if (!grant?.active) return
  const now = performance.now()
  let cap = lifetime
  for (const k of checkpoints(grant.id))
    cap = Math.min(cap, Number(localStorage.getItem(k) ?? lifetime))
  const end = now + Math.min(cap, grant.expires - Date.now())
  if (deadline?.id !== grant.id) deadline = { id: grant.id, end }
  else deadline.end = Math.min(deadline.end, end)
  window.clearTimeout(expiryTimer)
  if (now < deadline.end) {
    expiryTimer = window.setTimeout(checkExpiry, Math.ceil(deadline.end - now))
    return
  }
  // Persist synchronously before a reload can interrupt the locked model update.
  localStorage.setItem(expiredKey(grant.id), '1')
  current = read()
  listeners.forEach((fn) => fn())
  void update((s) => {
    if (s.share?.id === grant.id) s.share.active = false
  }).then(() => {
    localStorage.removeItem(expiredKey(grant.id))
    clearCheckpoints(grant.id)
  })
}
function refresh() {
  current = read()
  checkExpiry()
  listeners.forEach((fn) => fn())
}
checkExpiry()
window.addEventListener('storage', (e) => {
  if (
    e.key === key ||
    (current.share && e.key === expiredKey(current.share.id))
  )
    refresh()
})
// performance.now() resets on navigation. Carry only a tighter upper bound
// into the next document, keeping the original absolute expiry in force.
function saveRemaining() {
  const grant = current.share
  if (!grant?.active || deadline?.id !== grant.id) return
  const left = Math.max(0, deadline.end - performance.now())
  const k = remainingKey(grant.id) + '.' + documentId
  localStorage.setItem(k, String(left))
}
function checkpoint() {
  refresh()
  saveRemaining()
}
window.addEventListener('pagehide', checkpoint)
window.addEventListener('pageshow', refresh)
document.addEventListener('visibilitychange', checkpoint)
export function useModel() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    () => current,
  )
}
// Serialize both windows' synthetic operations against the latest snapshot.
export async function update(change: (s: Model) => void) {
  const epoch = current.epoch
  await navigator.locks.request(key, () => {
    const s = read()
    if (epoch !== s.epoch) return
    const previous = s.share?.id
    change(s)
    localStorage.setItem(key, JSON.stringify(s))
    if (previous && (!s.share?.active || s.share.id !== previous))
      clearCheckpoints(previous)
    refresh()
  })
}
export function reset(scene: Scene) {
  return update((s) => {
    for (const field of Object.keys(s)) Reflect.deleteProperty(s, field)
    Object.assign(s, seed(scene))
  })
}
export function delegate(text: string) {
  return update((s) => {
    if (s.scene === 'S02') return
    if (s.tasks.length) {
      log(
        s,
        text === s.request
          ? '返回原回执 t1，未重复执行'
          : '内容冲突，拒绝复用 o1',
      )
      return
    }
    s.request = text
    s.tasks.push(task('queued'))
    s.messages.pa = [message(text, 'user'), ...s.messages.pa.slice(2)]
    s.start = Date.now()
    log(s, '已受理委派')
  })
}
export function checkReceipt() {
  return update((s) => {
    if (s.lost) {
      s.lost = false
      log(s, '已找回原任务 t1')
      return
    }
    const op = s.pending
    if (!op) return
    delete s.pending
    const t = s.tasks[0]
    if (t.status === 'completed') {
      log(s, '已先完成，保留成果', op.id)
      return
    }
    const approved = op.kind === '批准'
    advance(s, approved ? 'running' : 'cancelled', t.seq + 1)
    if (!approved) delete s.start
    log(s, op.kind + '回执已确认', op.id)
  })
}
export function control(kind: Control) {
  return update((s) => {
    const t = s.tasks[0]
    if (s.pending || !t || ['completed', 'cancelled'].includes(t.status)) return
    if (kind !== '取消任务' && t.status !== 'waiting_approval') return
    s.pending = { kind, id: 'op-' + crypto.randomUUID().slice(0, 8) }
    log(s, kind + '请求已发出，待核对', s.pending.id)
  })
}
export function inject(seq: number) {
  return update((s) => advance(s, seq === 5 ? 'running' : 'completed', seq))
}
export function share(active: boolean) {
  return update((s) => {
    if (active && !s.share?.active)
      s.share = {
        active,
        id: crypto.randomUUID(),
        expires: Date.now() + lifetime,
      }
    if (!active && s.share) s.share.active = false
    log(s, active ? '已分享版本 1' : '已撤销分享', 'share')
  })
}
setInterval(() => {
  checkExpiry()
  // Renderer crashes can skip both pagehide and visibilitychange.
  saveRemaining()
  if (location.hash.startsWith('#share=')) return
  if (!current.start) return
  const elapsed = Date.now() - current.start
  if (
    elapsed < 1800 ||
    (current.tasks[0].status === 'running' && elapsed < 12000)
  )
    return
  update((s) => {
    if (!s.start) return
    if (s.tasks[0].status === 'queued') {
      s.executions++
      advance(s, 'running', 2)
    } else if (Date.now() - s.start >= 12000) advance(s, 'completed', 6)
  })
}, 400)
