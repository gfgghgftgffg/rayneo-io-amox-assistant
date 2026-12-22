import type { Message, Submission } from '../contracts.ts'
import { PairingError } from './diagnostics.ts'

// Subset after wire validation by the paired client. Items are absolute revisions, not text deltas.
type Row = {
  itemId: string; revision: number; sequence: number; agentId?: string
  body: { kind: string; resolution?: { state: string }; question?: string; role?: string; state?: string; from?: unknown; origin?: string; command?: { idle?: boolean }; blocks?: { type: string; text?: string }[] }
}
type Latest = { working?: boolean; latestTurn?: { turn: { state: string } } | null }
type Dispatch = { clientMessageId: string; dispatchState: string; fence?: number; keptAsQueuedMessageId?: string; reason?: string }
type Rows = { items: Row[]; removedItemIds: string[]; submissions?: Dispatch[] }
type Cursor = { epoch: string; sequence: number }
export type Snapshot = { type: 'snapshot' | 'reset'; sessionId: string; fence: number;
  page: Rows & Latest & { sessionId: string; epoch: string; fence?: number; hasNewer: boolean;
    liveCursor?: Cursor; window?: { nextCursor: Cursor } } }
export type Frame = Snapshot | (Latest & { type: 'batch'; sessionId: string; fence?: number;
  batch: Rows & { cursor: Cursor } }) | { type: 'end' }

export class Journal {
  private revisions = new Map<string, number>()
  private active = new Map<string, 'tool' | 'answer'>()
  private dialogs = new Map<string, string>()
  private sequence = -1
  private working?: boolean
  private running?: boolean
  readonly sessionId: string
  readonly epoch: string
  private runtimeFence: number
  get fence() { return this.runtimeFence }
  readonly history: Message[]

  constructor(id: string, snapshot: Snapshot) {
    const { page, fence } = snapshot
    if (snapshot.sessionId !== id || page.sessionId !== id ||
        page.hasNewer !== false || !page.epoch || !Number.isSafeInteger(fence) || fence < 0 ||
        (page.fence !== undefined && page.fence !== fence)) throw Error('Invalid checkpoint')
    this.sessionId = id
    this.epoch = page.epoch
    this.runtimeFence = fence
    const head = page.liveCursor ?? page.window?.nextCursor
    if (head && (head.epoch !== page.epoch || !Number.isSafeInteger(head.sequence) || head.sequence < 0)) throw Error('Invalid head')
    this.sequence = head?.sequence ?? -1
    this.workState(page)
    this.history = this.fold(page).slice(-40)
  }

  apply(frame: Frame, settle?: (id: string, state: Submission) => void, remove?: (ids: string[]) => void) {
    if (frame.type === 'end' || frame.sessionId !== this.sessionId) throw new PairingError('BIND')
    const epoch = frame.type === 'batch' ? frame.batch.cursor.epoch : frame.page.epoch
    if (epoch !== this.epoch) throw new PairingError('EPOCH')
    const fence = frame.fence ?? this.fence
    if (!Number.isSafeInteger(fence) || fence < 0) throw Error('Invalid fence')
    if (fence < this.fence) return []
    let changes: Message[]
    let rows: Rows
    if (frame.type === 'batch') {
      const seq = frame.batch.cursor.sequence
      if (!Number.isSafeInteger(seq) || seq < 0) throw Error('Invalid cursor')
      if (seq < this.sequence) return []
      // Orca publishes a new runtime fence when an idle agent starts. Even
      // an empty checkpoint at the same cursor can advance it on this stream.
      this.sequence = seq
      this.runtimeFence = fence
      rows = frame.batch
      this.workState(frame, !!(rows.items.length || rows.removedItemIds.length || rows.submissions?.length))
      if (rows.removedItemIds.length) {
        for (const id of rows.removedItemIds) {
          this.revisions.delete(id)
          this.active.delete(id)
          this.dialogs.delete(id)
        }
        remove?.(rows.removedItemIds)
      }
      changes = this.fold(rows)
    } else {
      // Same-session, same-epoch rehydration is not another UI entry. Do not
      // reopen the mic, replay history as a reply, or lose the pending turn.
      const next = new Journal(this.sessionId, frame)
      if (next.sequence < 0) throw new PairingError('CHECKPOINT')
      if (next.sequence < this.sequence) return []
      const liveIds = new Set(frame.page.items.filter(r => r.sequence > this.sequence).map(r => r.itemId))
      changes = next.history.filter(m => this.revisions.has(m.id) || liveIds.has(m.id))
      const removed = [...this.revisions.keys()].filter(id => !next.revisions.has(id))
      if (removed.length) remove?.(removed)
      this.runtimeFence = next.fence
      this.sequence = next.sequence
      this.revisions = next.revisions
      this.active = next.active
      this.running = next.running
      this.working = next.working
      this.dialogs = next.dialogs
      rows = frame.page
    }
    for (const entry of rows.submissions ?? []) {
      // Journal rows can settle an in-flight send, but never infer delivery
      // from conversation text, another session, or an older ownership fence.
      if (!entry.clientMessageId || entry.fence !== this.fence) continue
      const result = dispatch(entry)
      if (result !== 'unknown') settle?.(entry.clientMessageId, result)
    }
    return changes
  }

  dialog(): string | undefined { return this.dialogs.values().next().value }

  // Match Orca Mobile's host-work precedence. Empty notifications preserve
  // omitted fields; row-bearing batches from older hosts fall back to rows.
  private workState(frame: Latest, carriesRows = true) {
    if (carriesRows || frame.working !== undefined) this.working = frame.working
    if (carriesRows || frame.latestTurn !== undefined) {
      this.running = frame.latestTurn === undefined ? undefined : frame.latestTurn?.turn.state === 'running'
    }
  }

  phase(): 'idle' | 'tool' | 'answer' | 'busy' {
    if ((this.working ?? this.running) === false) return 'idle'
    for (const phase of this.active.values()) if (phase === 'tool') return phase
    return this.active.size ? 'answer' : (this.working ?? this.running) ? 'busy' : 'idle'
  }

  private fold(rows: Rows) {
    const changes = new Map<string, Message>()
    for (const { itemId, revision, body, agentId } of rows.items) {
      const prompt = body.kind === 'approval' || body.kind === 'question'
      if (agentId !== undefined || (!prompt && body.kind !== 'message' && body.kind !== 'tool-call')) continue
      if (!itemId || !Number.isSafeInteger(revision) || revision < 0) throw Error('Invalid revision')
      if ((this.revisions.get(itemId) ?? -1) >= revision) continue
      this.revisions.set(itemId, revision)
      this.active.delete(itemId)
      this.dialogs.delete(itemId)
      if (prompt) {
        if (body.resolution?.state === 'pending') {
          // No tool arguments, answers, option payloads or approval actions on the glasses.
          const question = typeof body.question === 'string' ? body.question.trim().slice(0, 180) : ''
          this.dialogs.set(itemId, body.kind === 'approval' ? '有待审批操作，请在 Orca 处理' :
            '请在 Orca 回答' + (question ? '：' + question : '助手的提问'))
        }
        continue
      }
      if (body.kind === 'tool-call') {
        if (body.state === 'running') this.active.set(itemId, 'tool')
        continue
      }
      const { role } = body
      if ((role !== 'user' && role !== 'assistant') || body.from !== undefined || body.origin || body.command?.idle) continue
      const text = body.blocks?.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
      if (role === 'assistant' && body.state === 'running') this.active.set(itemId, 'answer')
      if (text) changes.set(itemId, { id: itemId, revision, role, text })
    }
    return [...changes.values()]
  }
}

type Receipt = { ok: false; refusal: { code: string; details?: { reason?: string } } } | { ok: true; fence: number; value: {
  clientMessageId: string; queued?: { state: string }; submission?: Dispatch
} }
export function receipt(result: Receipt, id: string, fence: number): Submission {
  if (result.ok === false) {
    const why = result.refusal?.details?.reason
    switch (result.refusal?.code) {
      case 'agent_session_operation_invalid':
        if (why === 'operationIdInvalid') return 'badId'
        if (why === 'turnActive' || why === 'handoffInFlight') return 'busy'
        return 'invalid'
      case 'agent_session_operation_conflict': return why === 'fingerprintMismatch' ? 'fingerprint' : 'conflict'
      case 'agent_session_checkpoint_stale': return 'stale'
      case 'agent_session_conflict': return 'conflict'
      case 'agent_session_identity_required': return 'identity'
      default: return 'unknown'
    }
  }
  if (result.ok !== true || result.fence !== fence || result.value?.clientMessageId !== id) return 'unknown'
  const { queued, submission } = result.value
  if (queued) return queued.state === 'waiting' ? 'queued' : 'unknown'
  if (submission?.clientMessageId !== id || (submission.fence !== undefined && submission.fence !== fence)) return 'unknown'
  return dispatch(submission)
}

function dispatch(submission: Dispatch): Submission {
  if (submission.reason === 'durable_send_submission_missing') return 'unknown'
  if (submission.dispatchState === 'accepted') return 'sent'
  if (submission.dispatchState === 'rejected') return submission.keptAsQueuedMessageId ? 'queued' : 'failed'
  return 'unknown'
}
