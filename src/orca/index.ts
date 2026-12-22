import { sameTarget } from '../contracts.ts'
import type { ConversationPort, Intent, PortEvent, Submission, Target } from '../contracts.ts'
import { Journal, receipt, type Frame } from './journal.ts'
import type { PairingStore, SavedPair } from './pairing-store.ts'
import { parseOffer, type ConnectionInput, type Resume } from './offer.ts'
import { connectMobile } from './mobile.ts'
import { buildHosts } from './build-hosts.ts'
import { PairingError, explainPairing } from './diagnostics.ts'
import { randomBytes, type Cancel } from './rpc.ts'

// Orca's durable operation ID is deliberately independent of our local turn key.
export function operationId() {
  const timestamp = String(Date.now())
  if (!/^\d{13}$/.test(timestamp)) throw Error('Invalid device clock')
  return timestamp + '-' + Buffer.from(randomBytes(16)).toString('hex')
}

// Local adapter boundary, NOT a wire protocol. The authenticated mobile client must
// check the host key, permissions, capability and Bot ownership before exposing a target.
export interface PairedClient {
  profile?: Resume
  directoryNote?(): string
  writableTargets(): Promise<Target[]>
  subscribe(target: Target, frame: (event: Frame) => void, failed: (error: PairingError) => void): () => void
  // Adapter supplies the official payloadFingerprint and validates the response envelope.
  recorded?(sessionId: string, clientMessageId: string): Promise<boolean | undefined>
  send(input: { active: () => boolean; dispatching: () => void; sessionId: string; clientOperationId: string; expectedRuntimeFence: number;
    body: { kind: 'message'; role: 'user'; blocks: [{ type: 'text'; text: string }] } }): Promise<Parameters<typeof receipt>[0]>
  close(): void
}

type Connect = (offer: ConnectionInput, disconnected: (error?: PairingError) => void, cancel: Cancel) => Promise<PairedClient>

export function createPort(store?: PairingStore): ConversationPort {
  return new MobilePort((offer, disconnect, cancel) => {
    const host = new URL(offer.relay?.cellUrl ?? ('endpoint' in offer ? offer.endpoint : '')).hostname
    if (!buildHosts.includes(host)) throw new PairingError('HOST')
    return connectMobile(offer, disconnect, cancel)
  }, store)
}

export class MobilePort implements ConversationPort {
  private connect: Connect
  private cancellation: Cancel = {}
  private client?: PairedClient
  private emit?: (event: PortEvent) => void
  private targets: Target[] = []
  private journal?: Journal
  private release?: () => void
  private generation = 0
  directoryNote() { return this.client?.directoryNote?.() }
  private relay = false
  private closed = false
  private turns = new Map<string, Promise<Submission>>()
  private pending = new Map<string, { finish: (result: Submission) => void; check: () => void; dispatched: boolean }>()

  private store?: PairingStore
  private saved = false
  private lastTarget?: SavedPair['target']
  private bound?: Target
  private saving = 0
  constructor(connect: Connect = connectMobile, store?: PairingStore) { this.connect = connect; this.store = store }

  remember() {
    if (this.bound && this.journal && !this.closed) this.persist(this.bound)
  }
  private persist(target?: SavedPair['target']) {
    const profile = this.client?.profile
    if (!this.store || !profile || this.closed) return
    const revision = ++this.saving
    this.saved = true
    this.lastTarget = target
    this.emit?.({type:'pairing',state:'saving'})
    // Older writes must not erase a newer target or resurrect a forgotten pairing.
    void this.store.save(profile, target).then(() => {
      if (revision === this.saving) this.emit?.({type:'pairing',state:'saved'})
    }, () => {
      if (revision === this.saving) this.emit?.({type:'pairing',state:'unsaved'})
    })
  }

  async open(emit: (event: PortEvent) => void, invitation?: string, preferred?: Target) {
    if (this.closed || this.emit) throw Error('Port already used')
    this.emit = emit
    let record: SavedPair | undefined
    if (this.store) {
      try { record = await this.store.load() }
      catch {
        if (this.closed) return
        emit({type:'pairing',state:'unreadable'})
        return this.offline('本机配对读取失败 · 请重试或解除配对')
      }
      if (this.closed) return
      if (record) {
        this.saved = true
        emit({type:'pairing',state:'saved'})
        if (invitation) return this.offline('请先解除本机已保存的配对')
      }
    }
    if (!invitation && !record) return emit({ type: 'unpaired' })
    const offer = record?.profile ?? parseOffer(invitation ?? '')
    if (!offer) return this.offline('无效或已过期 · 请扫 Orca 手机配对码')
    this.relay = !!offer.relay
    try {
      const client = await this.connect(offer, error => this.offline(explainPairing(error, 'LINK', this.relay)), this.cancellation)
      if (this.closed) return client.close()
      this.client = client
      if (record && client.profile) {
        this.lastTarget = record.target
        if (client.profile.resume.expiresAt !== record.profile.resume.expiresAt) this.persist(record.target)
      }
      else if (this.store && client.profile) emit({type:'pairing',state:'temporary'})
      const targets = await this.refreshTargets()
      if (this.closed) return
      if (!targets.length) return emit({ type:'select', targets:[], reason:'请在 Orca 打开主会话后刷新 Bot 列表' })
      const wanted = record ? record.target : preferred
      const exact = wanted && targets.find(t => sameTarget(t, wanted))
      if (exact && (!record || !exact.executionHost || exact.installationId)) return this.select(exact)
      emit({ type: 'select', targets, reason: wanted ? '上次的电脑或会话未确认 · 请手动选择' : undefined })
    } catch (error) {
      this.offline(explainPairing(error, this.client ? 'BOTS' : 'INIT', !!offer.relay))
    }
  }

  async refreshTargets() {
    if (!this.client || this.closed) throw Error('Not connected')
    const generation = this.generation
    const targets = await this.client.writableTargets()
    if (this.closed || generation !== this.generation || targets.some(t => !t.botId || !t.sessionId) ||
        new Set(targets.map(t => JSON.stringify([t.executionHost, t.sessionId]))).size !== targets.length) throw new PairingError('BIND')
    this.targets = targets.map(t => ({ ...t }))
    return this.targets.map(t => ({ ...t }))
  }

  async select(input: Target) {
    const target = this.targets.find(t => sameTarget(t, input))
    if (!target || !this.client || this.closed) return this.offline('会话不可用')
    this.unbind()
    // If the new subscription never settles, do not automatically open the previous Bot on restart.
    if (this.saved && this.lastTarget && !sameTarget(this.lastTarget, target)) this.persist()
    const generation = this.generation
    // A stream refusal does not invalidate the authenticated transport. Drop the
    // selected target and microphone state, then let the user choose again.
    const failed = (error: PairingError) => {
      if (this.closed || this.generation !== generation) return
      const reason = this.withDeliveryWarning(explainPairing(error, 'SUB', this.relay))
      this.unbind()
      this.emit?.({ type: 'select', targets: this.targets.map(t => ({ ...t })), reason })
    }
    const timer = setTimeout(() => failed(new PairingError('SUB', 'timeout')), 30000)
    this.release = () => clearTimeout(timer)
    try {
      const stop = this.client.subscribe({ ...target }, frame => {
        if (this.generation !== generation) return
        try {
          if (!this.journal) {
            if (frame.type !== 'snapshot') throw Error('Missing checkpoint')
            this.journal = new Journal(target.sessionId, frame)
            clearTimeout(timer)
            this.bound = target
            if (this.saved && !sameTarget(this.lastTarget, target)) this.persist(target)
            this.emit?.({ type: 'ready', target: { ...target }, targets: this.targets.map(t => ({ ...t })), history: this.journal.history, dialog: this.journal.dialog() })
          } else {
            const changes = this.journal.apply(frame, (id, result) => this.pending.get(id)?.finish(result),
              ids => this.emit?.({ type: 'remove', ids }))
            for (const turn of this.pending.values()) turn.check()
            for (const message of changes) {
              if (this.generation !== generation) return
              this.emit?.({ type: 'message', message })
            }
          }
          if (generation === this.generation) this.emit?.({ type: 'activity', phase: this.journal.phase(), dialog: this.journal.dialog() })
        } catch (error) {
          failed(error instanceof PairingError ? error : new PairingError(frame?.type === 'batch' ? 'BATCH' : 'CHECKPOINT', 'invalid'))
        }
      }, failed)
      if (generation !== this.generation) stop()
      else this.release = () => { clearTimeout(timer); stop() }
    } catch { failed(new PairingError('SUB', 'error')) }
  }

  send(id: string, text: string, _intent: Intent): Promise<Submission> {
    const { journal, client } = this
    if (!client || !journal || journal.dialog() || !id || !text.trim()) return Promise.resolve('failed')
    const previous = this.turns.get(id)
    if (previous) return previous
    // No proven cancel/steer capability: ordinary append, exactly one attempt.
    let wireId: string
    try { wireId = operationId() } catch { return Promise.resolve('badId') }
    const issued = journal.fence
    const operation = new Promise<Submission>(resolve => {
      let ack: Parameters<typeof receipt>[0] | undefined
      let fallback: Submission = 'sendTimeout'
      let queried = false
      const finish = (result: Submission) => {
        if (!this.pending.delete(wireId)) return
        clearTimeout(timer)
        clearTimeout(probe)
        resolve(result)
      }
      const check = () => {
        if (!ack || !this.pending.has(wireId)) return
        // An acknowledgement may arrive before or after the matching live
        // checkpoint. Only the authenticated stream advances the write fence.
        if (ack.ok && ack.fence !== issued && ack.fence !== journal.fence) return
        const result = receipt(ack, wireId, ack.ok ? ack.fence : issued)
        if (result !== 'unknown') finish(result)
      }
      const entry = { finish, check, dispatched: false }
      const lookup = async () => {
        if (queried || !entry.dispatched || !client.recorded || !this.pending.has(wireId)) return
        queried = true
        try {
          const recorded = await client.recorded(journal.sessionId, wireId)
          // Orca records rejections too. This is not a successful delivery.
          if (recorded !== undefined) fallback = recorded ? 'recorded' : 'noRecord'
        } catch { /* Retain the original failure category. Never repeat a mutation. */ }
      }
      const timer = setTimeout(() => finish(entry.dispatched ? fallback : 'failed'), 15000)
      const probe = setTimeout(() => { void lookup() }, 10000)
      this.pending.set(wireId, entry)
      const failed = (error: unknown) => {
        if (!this.pending.has(wireId)) return
        if (!entry.dispatched) {
          finish('failed')
          if (error instanceof PairingError) this.offline(explainPairing(error, 'BIND', this.relay) + ' · 未发送')
          return
        }
        if (!queried && error instanceof PairingError && error.kind === 'refused') fallback = 'sendRpc'
        void lookup()
      }
      try {
        client.send({ active: () => this.pending.has(wireId) && !journal.dialog(), dispatching: () => { entry.dispatched = true },
          sessionId: journal.sessionId, expectedRuntimeFence: issued, clientOperationId: wireId,
          body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] }
        }).then(result => {
          if (!this.pending.has(wireId)) return
          ack = result
          check()
          if (this.pending.has(wireId) && !queried) {
            fallback = 'unknown'
            if (!result.ok || result.value?.submission?.dispatchState !== 'pending') void lookup()
          }
        }).catch(failed)
      } catch (error) { failed(error) }
    })
    this.turns.set(id, operation)
    return operation
  }

  private withDeliveryWarning(reason: string) {
    return [...this.pending.values()].some(t => t.dispatched) ? reason + ' · 发送结果未知，请在 Orca 核对' : reason
  }
  private offline(reason: string) {
    if (this.closed) return
    const emit = this.emit
    reason = this.withDeliveryWarning(reason)
    this.close()
    emit?.({ type: 'offline', reason })
  }
  private unbind() {
    this.generation++
    this.bound = undefined
    this.journal = undefined
    for (const turn of this.pending.values()) turn.finish(turn.dispatched ? 'unknown' : 'failed')
    const stop = this.release
    this.release = undefined
    stop?.()
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.emit = undefined
    this.targets = []
    this.turns.clear()
    this.unbind()
    this.cancellation.cancelled = true
    this.cancellation.stop?.()
    this.cancellation.stop = undefined
    this.client?.close()
    this.client = undefined
  }
  async forget() { this.close(); await this.store?.forget() }
}
