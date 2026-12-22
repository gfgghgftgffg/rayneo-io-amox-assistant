// Stable boundary between the host UI, speech recognition and paired Orca transport.
export interface Preferences {
  idleMs: number
  pauseMs: number
  sleepPhrase: string
  fontSize: number
  follow: boolean
}
export type Binding = { executionHost?: string; installationId?: string; botId: string; sessionId: string; home: boolean }
export type Target = Binding & { hostLabel?: string; botName: string; title: string }
export function sameTarget(a: Binding | undefined, b: Binding) {
  return !!a && a.executionHost === b.executionHost && a.installationId === b.installationId &&
    a.botId === b.botId && a.sessionId === b.sessionId && a.home === b.home
}
export type Message = { id: string; role: 'user' | 'assistant'; text: string; revision: number }
export type Connection = 'unpaired' | 'connecting' | 'select' | 'ready' | 'offline'
export type Mic = 'off' | 'starting' | 'listening'
export type Submission = 'sent' | 'queued' | 'failed' | 'unknown' | 'recorded' | 'noRecord' | 'sendTimeout' | 'sendRpc' | 'badId' | 'stale' | 'conflict' | 'identity' | 'invalid' | 'busy' | 'fingerprint'
export type Intent = 'normal' | 'interrupt' | 'steer' | 'append'
export type PairingState = 'temporary' | 'saving' | 'saved' | 'unsaved' | 'unreadable'
export type PortEvent =
  | { type: 'pairing'; state: PairingState }
  | { type: 'select'; targets: Target[]; reason?: string }
  | { type: 'ready'; target: Target; targets: Target[]; history: Message[]; dialog?: string }
  | { type: 'remove'; ids: string[] }
  | { type: 'message'; message: Message } // absolute text snapshot, including streaming revisions
  | { type: 'activity'; phase: 'idle' | 'answer' | 'tool' | 'busy'; dialog?: string }
  | { type: 'offline'; reason: string }
  | { type: 'unpaired' }
export interface ConversationPort {
  // One open per instance. invitation is present only after explicit pairing. Never log it.
  open(emit: (event: PortEvent) => void, invitation?: string, target?: Target): Promise<void>
  // Can be called following 'select'. Replace subscription and issue 'ready' only when usable.
  select(target: Target): Promise<void>
  remember(): void
  directoryNote?(): string | undefined
  refreshTargets(): Promise<Target[]>
  send(turnId: string, text: string, intent: Intent): Promise<Submission>
  close(): void
  forget(): Promise<void>
}
export type VoiceStop = 'idle' | 'unavailable' | 'error' | 'permission' | 'busy' | 'config' | 'timeout' | 'cancelled'
export type VoiceTiming = { kind: 'pause' | 'idle'; until: number } | { kind: 'speech' | 'waiting' | 'finishing' }
export interface VoiceSink {
  timing?(value: VoiceTiming): void
  listening(): void
  draft(text: string): void
  // One final utterance, sleep=true for stripped closing phrase (possibly empty text).
  submit(text: string, sleep: boolean): void
  stopped(reason: VoiceStop): void
}
export interface VoiceSource {
  // Own ASR lifecycles and both timers until stopped, muted by phrase, or cancelled.
  start(settings: Readonly<Preferences>, sink: VoiceSink): void
  waitForReply(waiting: boolean): void
  stop(): void
}
export interface ViewState {
  connection: Connection
  target?: Target
  targets: Target[]
  mic: Mic
  timing?: VoiceTiming
  settingsNote?: string
  draft: string
  messages: Message[]
  recent: Message[]
  outgoing?: { text: string; delivery: Submission | 'sending'; label: string }
  phase: 'idle' | 'answer' | 'tool' | 'busy'
  status: string
  dialog?: string
  pairing?: PairingState
  directory?: string
  settings: Preferences
}
export interface AssistantUI {
  read(): Readonly<ViewState>
  subscribe(render: (s: Readonly<ViewState>) => void): () => void
  configure(patch: Partial<Preferences>): void
  pair(invitation: string): void
  select(sessionId: string, source?: Target): void
  refreshTargets(): Promise<string>
  remember(): void
  forget(): void
  retry(): void
  toggleMic(): void
}
