export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  time: string
  citations?: string[]
}

export interface DelegationDraft {
  operationId: string
  expertId: string
  expertName: string
  projectId: string
  sources: string[]
  visibleTo: string
  confirmed: boolean
}

export interface TaskItem {
  id: string
  operationId: string
  title: string
  expertId: string
  expertName: string
  projectId: string
  runId: string
  status: 'queued' | 'running' | 'waiting_approval' | 'cancelled' | 'completed'
  seq: number
  artifactId?: string
  artifactSummary?: string
  citations: string[]
  updatedAt: string
}
