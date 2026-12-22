import type { AssistantUI, ConversationPort, Intent, Message, PortEvent, Preferences, ViewState, VoiceSource } from './contracts.ts'
import { sameTarget, type Target } from './contracts.ts'
import { preferences } from './preferences.ts'

function merge(messages: Message[], incoming: Message): Message[] {
  const index = messages.findIndex(m => m.id === incoming.id)
  if (index < 0) return [...messages.slice(-39), incoming]
  if (messages[index].revision >= incoming.revision) return messages
  return messages.map((m, i) => i === index ? incoming : m)
}

const deliveryLabels = {
  sending: '发送中', sent: '已发送', queued: '已排队', failed: '[SEND] 发送失败', unknown: '[ACK] 结果未知 · 请在 Orca 核对',
  recorded: '[REC] 主机有记录 · 结果待核', noRecord: '[NO-ACK] 暂未查到记录 · 勿重复发送',
  sendTimeout: '[SEND-TIME] 回执超时 · 请核对', sendRpc: '[SEND-RPC] 未确认投递 · 请核对',
  badId: '[SEND-ID] 消息编号或时间无效', stale: '[SEND-SYNC] 请重选会话', conflict: '[SEND-CONFLICT] 会话冲突',
  identity: '[SEND-USER] 需确认会话身份', invalid: '[SEND-INVALID] 主机拒绝发送', busy: '[SEND-BUSY] 会话忙',
  fingerprint: '[SEND-DATA] 消息校验不符'
}

export class Assistant implements AssistantUI {
  private state: ViewState
  private listeners = new Set<(s: Readonly<ViewState>) => void>()
  private link?: ConversationPort
  private visible = false
  private firstEntry = true
  private autoStart = false
  private captureId = 0
  private waiting = false
  private replyCapture = -1
  private turn = 0
  private binding = 0
  private forgetting = false
  private saving = Promise.resolve()
  private readonly voice: VoiceSource
  private readonly createPort: () => ConversationPort
  private readonly persist: (p: Preferences) => Promise<void>

  constructor(voice: VoiceSource, createPort: () => ConversationPort, initial?: unknown,
              persist: (p: Preferences) => Promise<void> = async () => {}) {
    this.voice = voice
    this.createPort = createPort
    this.persist = persist
    this.state = { connection: 'unpaired', targets: [], mic: 'off', draft: '', messages: [], recent: [],
      phase: 'idle', status: '请先在手机配对', settings: preferences(initial) }
  }

  read() { return this.state }
  subscribe(render: (s: Readonly<ViewState>) => void) {
    this.listeners.add(render)
    render(this.state)
    return () => { this.listeners.delete(render) }
  }
  private patch(change: Partial<ViewState>) {
    this.state = { ...this.state, ...change }
    if (this.state.connection !== 'ready') {
      this.state.dialog = undefined
      this.state.recent = []
      this.state.outgoing = undefined
    }
    for (const render of this.listeners) render(this.state)
  }
  configure(change: Partial<Preferences>) {
    const settings = preferences({ ...this.state.settings, ...change })
    const old = this.state.settings
    if (old.idleMs !== settings.idleMs || old.pauseMs !== settings.pauseMs || old.sleepPhrase !== settings.sleepPhrase) {
      if (this.state.mic !== 'off') this.mute('设置已变更 · 请重新开麦')
    }
    this.patch({ settings, settingsNote: '保存中…' })
    this.saving = this.saving.then(() => this.persist(settings)).then(() => {
      if (this.state.settings === settings) this.patch({ settingsNote: '已保存' })
    }).catch(() => {
      if (this.state.settings === settings) this.patch({ settingsNote: '保存失败 · 设置只在本次有效' })
    })
  }

  // A fresh visible launch gets one chance to auto-listen. Reconnection is never a user gesture.
  glassesVisible(visible: boolean) {
    if (this.visible === visible) return
    this.visible = visible
    if (!visible) {
      this.mute(this.state.connection === 'ready' ? '已关麦' : this.state.status)
      return
    }
    if (this.firstEntry) {
      this.firstEntry = false
      this.autoStart = this.state.connection === 'connecting' || this.state.connection === 'ready'
      if (this.autoStart && this.state.connection === 'ready') this.listen()
    }
  }
  start() { this.connect() }
  dispose() { this.listeners.clear(); this.visible = false; this.disconnect() }
  retry() { if (this.state.connection === 'offline') this.connect() }
  pair(invitation: string) { if (invitation.trim()) this.connect(invitation.trim()) }
  private connect(invitation?: string) {
    if (this.forgetting) return
    this.disconnect()
    this.patch({ connection: 'connecting', pairing: undefined, directory: undefined, status: '连接中 · 未开麦', target: undefined, targets: [], messages: [], phase: 'idle' })
    const port = this.createPort()
    this.link = port
    void port.open(event => {
      if (this.link === port) this.receive(event)
    }, invitation).catch(() => {
      if (this.link === port) this.offline('连接失败 · 请检查主机和网络')
    })
  }
  private disconnect() {
    const old = this.link
    this.link = undefined
    this.binding++
    this.mute('已关麦')
    old?.close()
  }
  private offline(reason: string) {
    this.disconnect()
    this.patch({ connection: 'offline', phase: 'idle', status: reason, targets: [], target: undefined, messages: [] })
  }
  remember() { if (this.state.connection === 'ready') this.link?.remember() }
  forget() {
    if (this.forgetting) return
    this.forgetting = true
    const port = this.link ?? this.createPort()
    this.disconnect()
    this.patch({ connection: 'unpaired', phase: 'idle', status: '清理本机配对…', messages: [], target: undefined, targets: [] })
    void port.forget().then(() => this.patch({ pairing: undefined, status: '本机已解绑 · 请在 Orca 撤销授权' }),
      () => this.patch({ connection: 'offline', pairing: 'unreadable', status: '清理失败 · 请在 Orca 撤销授权' })).finally(() => { this.forgetting = false })
  }
  async refreshTargets() {
    const port = this.link
    const binding = this.binding
    if (!port || !['select', 'ready'].includes(this.state.connection)) return '请先配对'
    try {
      const targets = await port.refreshTargets()
      if (port !== this.link || binding !== this.binding) return ''
      const active = this.state.target
      if (active && !targets.some(t => sameTarget(t, active))) {
        this.offline('电脑或会话已变更 · 请重新连接')
        return ''
      }
      this.patch({ targets, directory: port.directoryNote?.() })
      return targets.length ? '已刷新 · ' + new Set(targets.map(t => JSON.stringify([t.executionHost, t.botId]))).size + ' 个 Bot' : '请先在 Orca 打开主会话'
    } catch { return this.link === port && binding === this.binding ? '刷新失败 · 请核对主机' : '' }
  }
  select(sessionId: string, source?: Target) {
    const port = this.link
    const matches = this.state.targets.filter(t => t.sessionId === sessionId && (!source || sameTarget(t, source)))
    if (matches.length !== 1) return
    const selected = matches[0]
    if (!port || !selected || this.state.connection === 'connecting') return
    const firstSelection = this.visible && this.state.connection === 'select'
    this.binding++
    this.mute('切换中')
    this.autoStart = firstSelection
    this.patch({ connection: 'connecting', phase: 'idle', status: '切换会话中', target: undefined, messages: [] })
    void port.select(selected).catch(() => { if (this.link === port) this.offline('会话切换失败') })
  }
  private receive(event: PortEvent) {
    switch (event.type) {
      case 'pairing': this.patch({ pairing: event.state }); return
      case 'unpaired':
        this.disconnect()
        this.patch({ connection: 'unpaired', status: '请在手机配对', target: undefined, targets: [], messages: [], phase: 'idle' })
        return
      case 'offline': this.offline(event.reason); return
      case 'select':
        this.binding++
        this.mute(event.reason ?? '请选择助手')
        this.patch({ connection: 'select', directory: this.link?.directoryNote?.(), targets: event.targets, target: undefined, messages: [], phase: 'idle' })
        return
      case 'ready':
        if (this.state.connection !== 'connecting') return
        this.patch({ connection: 'ready', directory: this.link?.directoryNote?.(), target: event.target, targets: event.targets,
          messages: event.history.reduce<Message[]>(merge, []), dialog: event.dialog,
          status: event.dialog ? '请在 Orca 处理' : '已连接 · 未开麦' })
        if (event.dialog) this.autoStart = false
        if (this.visible && this.autoStart) this.listen()
        return
      case 'activity':
        if (this.state.connection !== 'ready') return
        if (event.dialog !== this.state.dialog) {
          this.mute(event.dialog ? '请在 Orca 处理' : '已处理 · 请手动开麦')
        }
        // An idle frame can be the user's echo, before any Bot text arrived.
        if (this.waiting && this.state.recent.length && event.phase === 'idle') this.wait(false)
        else if (!this.waiting && this.replyCapture === this.captureId && this.state.recent.length &&
                 this.state.phase === 'idle' && event.phase !== 'idle') this.wait(true)
        this.patch({ phase: event.phase, dialog: event.dialog })
        return
      case 'remove': {
        if (this.state.connection !== 'ready') return
        const keep = (m: Message) => !event.ids.includes(m.id)
        this.patch({ messages: this.state.messages.filter(keep), recent: this.state.recent.filter(keep) })
        return
      }
      case 'message':
        if (this.state.connection !== 'ready') return
        // Keep history available to the dial, but a late revision of an older
        // reply must not appear as the answer to a new utterance.
        const { messages, recent } = this.state
        const incoming = event.message
        const old = messages.some(m => m.id === incoming.id) && !recent.some(m => m.id === incoming.id)
        const next = old || incoming.role !== 'assistant' ? recent : merge(recent, incoming)
        // Some versions send revisions without a running marker. For the same
        // capture, restart the grace period from the last actual text change.
        if (this.replyCapture === this.captureId && next !== recent &&
            !recent.some(m => m.id === incoming.id && m.text === incoming.text)) this.wait(true)
        this.patch({ messages: merge(messages, incoming), recent: next })
    }
  }

  toggleMic() {
    if (!this.visible && this.state.connection === 'ready') {
      this.patch({ status: '眼镜界面不可见 · 请重新加载眼镜界面' })
      return
    }
    if (this.state.mic === 'off') this.listen()
    else this.mute('已关麦')
  }
  private wait(value: boolean) {
    if (this.state.mic === 'off') return
    this.waiting = value
    this.voice.waitForReply(value)
  }
  private mute(status: string) {
    this.waiting = false
    this.autoStart = false
    this.captureId++
    if (this.state.mic !== 'off') this.voice.stop()
    this.patch({ mic: 'off', timing: undefined, draft: '', status })
  }
  private listen() {
    if (!this.visible || this.state.connection !== 'ready' || this.state.mic !== 'off' || this.state.dialog) return
    this.autoStart = false
    const id = ++this.captureId
    this.patch({ mic: 'starting', draft: '', status: '准备听写' })
    try {
      this.voice.start(this.state.settings, {
        timing: timing => { if (id === this.captureId) this.patch({ timing }) },
        listening: () => { if (id === this.captureId) this.patch({ mic: 'listening', status: '正在听' }) },
        draft: text => { if (id === this.captureId) this.patch({ draft: text }) },
        submit: (text, sleep) => {
          if (id !== this.captureId) return
          if (sleep) this.mute('已关麦')
          if (text.trim()) void this.send(text.trim())
          else if (!sleep) this.patch({ draft: '' })
        },
        stopped: reason => {
          if (id === this.captureId) this.mute({
            idle: '静默关麦', unavailable: '[ASR-MIC] 眼镜麦不可用', error: '[ASR] 听写中断',
            permission: '[ASR-AUTH] 请允许麦克风权限', busy: '[ASR-BUSY] 麦克风忙',
            config: '[ASR-CFG] 宿主未配置听写', timeout: '[ASR-TIME] 听写超时 · 请重新开麦',
            cancelled: '[ASR-STOP] 宿主已停止听写'
          }[reason])
        }
      })
    } catch { if (id === this.captureId) this.mute('无法启动听写') }
  }
  private async send(text: string) {
    const port = this.link
    if (!port || this.state.connection !== 'ready' || !this.visible || this.state.dialog) return
    const binding = this.binding
    const turn = ++this.turn
    const intent: Intent = ({ idle: 'normal', answer: 'interrupt', tool: 'steer', busy: 'append' } as const)[this.state.phase]
    this.replyCapture = this.state.mic === 'off' ? -1 : this.captureId
    this.wait(true)
    this.patch({ draft: '', recent: [], status: deliveryLabels.sending,
      outgoing: { text, delivery: 'sending', label: deliveryLabels.sending } })
    let result
    try { result = await port.send('turn-' + turn, text, intent) }
    catch { result = 'unknown' as const }
    if (this.binding !== binding || turn !== this.turn || this.link !== port) return
    if (!['sent','queued','recorded','unknown','sendTimeout','sendRpc','noRecord'].includes(result)) {
      this.replyCapture = -1
      if (this.waiting) this.wait(false)
    } else if (this.waiting && !['sent','queued','recorded'].includes(result) && this.state.phase === 'idle') this.wait(false)
    const label = deliveryLabels[result]
    this.patch({ status: this.state.dialog ? this.state.status : label, outgoing: { text, delivery: result, label } })
  }
}
