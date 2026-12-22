import { Button, Column, Dimension, ForEach, Row, Scroll, Space, Text, TextField, UIScene, scanner, state, type UI } from 'rapp'
import { describePairingHost } from '../orca/offer.ts'
import type { DisplayControl } from '../display.ts'
import { sameTarget, type AssistantUI, type Target, type VoiceTiming } from '../contracts.ts'

const full = Dimension.percent(1)
const noTargets: Target[] = []
const link = { unpaired: '未配对', connecting: '连接中', select: '请选择会话', ready: '已连接', offline: '已断开' }
const mic = { off: '已关麦', starting: '启动中', listening: '正在听' }
function title(str: string) {
  return Text({ str }).style({ fontSize: 20, textColor: 0xffeeeeee })
}
function action(label: string, run: () => void) {
  return Button({ label }).design({ kind: 'secondary' }).style({ width: full }).onClick(run)
}

export function phoneScene(ui: AssistantUI, display: DisplayControl) {
  return class PhoneScene extends UIScene {
    private hud = state('')
    private timerText = state('')
    private settingsNote = state('')
    private timer?: ReturnType<typeof setTimeout>
    private timing?: VoiceTiming
    private micAction = state('开启眼镜麦克风')
    private ready = state(false)
    private status = state('')
    private diagnostic = state('')
    private current = state('')
    private directory = state('')
    private computers = state<{ id: string; name: string }>([])
    private filter = state('')
    private computer?: string
    private choices = state<Target>([])
    private canChoose = state(false)
    private refreshNote = state('')
    private refreshing = false
    private canScan = state(false)
    private offline = state(false)
    private pairing = state('')
    private canRemember = state(false)
    private paired = state(false)
    private confirming = state(false)
    private scanNote = state('')
    private phrase = state(ui.read().settings.sleepPhrase)
    private phraseNote = state('')
    private follow = state('')
    private scanning = false
    private disposed = false
    private lastTargets?: Target[]

    protected override onCreate() {
      super.onCreate()
      this.container.registerSceneCleanup(display.subscribe(label => this.hud.set(label)))
      const unsubscribe = ui.subscribe(s => {
        this.status.set(`${link[s.connection]}  ·  ${mic[s.mic]}`)
        this.settingsNote.set(s.settingsNote ?? '')
        if (s.timing !== this.timing) {
          this.timing = s.timing
          this.showTimer()
        }
        this.diagnostic.set(s.dialog ?? (s.draft ? '正在听写：' + s.draft :
          s.outgoing && (s.mic !== 'off' || s.status === s.outgoing.label) ? s.outgoing.label + ' · ' + s.outgoing.text : s.status))
        this.ready.set(s.connection === 'ready' && !s.dialog)
        this.micAction.set(s.mic === 'off' ? '开启眼镜麦克风' : '关闭眼镜麦克风')
        this.canChoose.set(s.connection === 'ready' || s.connection === 'select')
        this.directory.set(s.directory ?? '')
        this.current.set(s.target ? `${s.target.hostLabel ?? '配对电脑'}  /  ${s.target.botName}  /  ${s.target.title || '未命名会话'}${s.target.home ? '（主会话）' : ''}` : '尚未选定会话')
        const targets = s.connection === 'ready' || s.connection === 'select' ? s.targets : noTargets
        if (this.lastTargets !== targets) {
          this.lastTargets = targets
          const hosts = new Map(targets.map(t => [t.executionHost ?? '', t.hostLabel ?? '配对电脑']))
          this.computers.set(hosts.size > 1 ? [...hosts].map(([id, name]) => ({id, name})) : [])
          const current = this.computer ?? s.target?.executionHost ?? ''
          this.showComputer(hosts.has(current) ? current : targets[0]?.executionHost ?? '')
          this.confirming.set(false)
        }
        const temporary = !s.pairing || s.pairing === 'temporary'
        this.offline.set(s.connection === 'offline' && !temporary)
        this.canScan.set((s.connection === 'unpaired' || s.connection === 'offline') && temporary)
        this.canRemember.set(s.connection === 'ready' && (s.pairing === 'temporary' || s.pairing === 'unsaved'))
        this.pairing.set(s.pairing ? ({
          temporary: s.connection === 'ready' ? '临时配对 · 退出后需重扫' : '临时配对 · 选好会话后可开启自动连接', saving: '正在保存配对…',
          saved: '已记住配对 · 打开时自动连接。换配对电脑请在底部解除配对。',
          unsaved: '保存失败 · 重启可能恢复旧选择，请重试或解除配对。',
          unreadable: '无法读取或清除配对 · 请重试或在 Orca 撤销授权。'
        })[s.pairing] : '')
        this.paired.set(s.connection !== 'unpaired')
        this.follow.set(`自动跟随回复：${s.settings.follow ? '开' : '关'}`)
      })
      this.container.registerSceneCleanup(() => { this.disposed = true; clearTimeout(this.timer); unsubscribe() })
    }

    // Read the voice controller's actual deadlines; the UI never controls capture.
    private showTimer() {
      clearTimeout(this.timer)
      const t = this.timing
      if (!t || this.disposed) { this.timerText.set(''); return }
      if (!('until' in t)) {
        this.timerText.set(({waiting:'等待回复结束 · 暂停关麦计时', speech:'正在识别 · 等待语音分段', finishing:'正在获取听写终稿'})[t.kind])
        return
      }
      const ms = Math.max(0, t.until - Date.now())
      const unit = t.kind === 'pause' ? 100 : 1000
      const seconds = Math.ceil(ms / unit) * unit / 1000
      this.timerText.set(t.kind === 'pause' ? '断句剩余 ' + seconds + ' 秒 · 可继续说' : '静默关麦剩余 ' + seconds + ' 秒')
      if (ms) this.timer = setTimeout(() => this.showTimer(), Math.min(ms, unit))
    }

    private showComputer(id: string) {
      const rows = this.lastTargets?.filter(t => (t.executionHost ?? '') === id) ?? []
      this.computer = rows.length ? id : undefined
      this.filter.set(rows.length ? (rows[0].hostLabel ?? '配对电脑') + ' · ' + new Set(rows.map(t => t.botId)).size + ' 个 Bot' : '')
      this.choices.set(rows)
    }

    private async refreshBots() {
      if (this.refreshing || !this.canChoose.get()) return
      this.refreshing = true
      this.refreshNote.set('正在刷新…')
      try {
        const result = await ui.refreshTargets()
        if (!this.disposed) this.refreshNote.set(result)
      } finally { this.refreshing = false }
    }

    private async scan(inspectOnly = false) {
      if (this.scanning || !this.canScan.get()) return
      this.scanning = true
      this.scanNote.set('')
      try {
        const result = await scanner.scan({ formats: ['qrCode'] })
        if (!this.disposed && this.canScan.get() && result?.text.trim()) {
          if (inspectOnly) this.scanNote.set(describePairingHost(result.text.trim()))
          else ui.pair(result.text)
        }
      } catch {
        if (!this.disposed) this.scanNote.set('扫码失败，请检查相机权限后重试。')
      } finally { this.scanning = false }
    }

    private savePhrase() {
      const sleepPhrase = this.phrase.get().trim()
      if (sleepPhrase.length < 2 || sleepPhrase.length > 40 || /[\r\n]/.test(sleepPhrase)) {
        this.phraseNote.set('请输入 2 至 40 个字符。')
        return
      }
      ui.configure({ sleepPhrase })
      this.phrase.set(sleepPhrase)
      this.phraseNote.set('关麦词已更新')
    }

    private stepper(label: string, key: 'pauseMs' | 'idleMs' | 'fontSize', step: number, min: number, max: number): UI {
      const value = state('')
      this.container.registerSceneCleanup(ui.subscribe(s => {
        const n = s.settings[key]
        value.set(`${label}  ${key === 'fontSize' ? n + ' px' : n / 1000 + ' 秒'}`)
      }))
      const adjust = (delta: number) => {
        const old = ui.read().settings[key]
        ui.configure({ [key]: Math.min(max, Math.max(min, old + delta)) })
      }
      return Row({ align: 'center', justify: 'between' }, [
        Text({ str: value }).design({}),
        Row({}, [
          Button({ label: '−' }).design({ kind: 'secondary' }).style({ width: 48 }).onClick(() => adjust(-step)),
          Space(8),
          Button({ label: '+' }).design({ kind: 'secondary' }).style({ width: 48 }).onClick(() => adjust(step)),
        ]),
      ]).style({ width: full })
    }

    protected override buildContent(): UI {
      return Scroll({ axis: 'vertical' }, [
        Column({}, [
          title('小莫助手'), Space(6),
          Text({ str: this.status }).style({ textColor: 0xff47d6a1, fontSize: 17 }), Space(8),
          Text({ str: this.timerText }).design({}), Space(4),
          Text({ str: this.current }).design({}), Space(4),
          Text({ str: this.diagnostic }).design({ muted: true }), Space(4),
          Text({ str: this.hud }).design({}), Space(8),
          this.ready.get() ? Column({}, [
            Button({ label: this.micAction }).design({}).style({ width: full }).onClick(() => ui.toggleMic()), Space(8)
          ]).style({ width: full }) : Space(0),
          action('重新加载眼镜界面', () => display.retry()), Space(16),
          this.canScan.get() ? Column({}, [
            Text({ str: '仅扫描可信 Orca 主机的配对二维码。选择会话不会缩小主机授予的权限。首次选定会话后，眼镜界面可见时会自动开麦。' }).design({}), Space(8),
            action('仅查看配对主机名（不连接）', () => { void this.scan(true) }), Space(8),
            Button({ label: '扫码配对' }).design({}).style({ width: full }).onClick(() => { void this.scan() }),
            Text({ str: this.scanNote }).design({}),
          ]).style({ width: full }) : Space(0),
          Text({str:this.pairing}).design({muted:true}), Space(6),
          this.canRemember.get() ? Column({}, [
            Text({str:'仅限自己的手机。下次打开将尝试恢复最后的会话，眼镜界面可见时自动开麦。授权不限于此 Bot。凭据在本机加密保存，非系统钥匙串，获得完整应用数据的人可能使用该授权。'}).design({muted:true}), Space(6),
            action('信任本机，记住配对并自动连接', () => ui.remember()), Space(12)
          ]).style({width:full}) : Space(0),
          this.offline.get() ? Column({}, [action('重新连接', () => ui.retry()), Space(12)]).style({ width: full }) : Space(0),
          this.canChoose.get() ? Column({}, [
            title('选择电脑和 Bot'), Space(6),
            action('刷新电脑和 Bot 列表', () => { void this.refreshBots() }), Space(4),
            Text({str:this.refreshNote}).design({muted:true}),
            Text({str:this.directory}).design({muted:true}),
            Text({str:'选择电脑只筛选列表，点会话才切换。切换后默认关麦。新 Bot 请先在 Orca 打开主会话。'}).design({muted:true}), Space(10)
          ]).style({width:full}) : Space(0),
          ForEach(this.computers, computer => {
            Column({}, [action(computer.name, () => this.showComputer(computer.id)), Space(6)]).style({width:full})
          }),
          Text({str:this.filter}).design({}), Space(6),
          ForEach(this.choices, target => {
            Column({}, [
              Text({ str: `${target.botName}  /  ${target.title || '未命名会话'}` }).design({}), Space(4),
              action(sameTarget(ui.read().target, target) ? '当前会话' : target.home ? '使用此主会话' : '使用此会话', () => {
                const s = ui.read()
                const matches = s.targets.filter(t => sameTarget(t, target))
                if (matches.length !== 1 || matches[0].botId !== target.botId) {
                  this.diagnostic.set('无法唯一确定会话，请在 Orca 核对。')
                  return
                }
                if (!sameTarget(s.target, target)) ui.select(target.sessionId, target)
              }), Space(12),
            ]).style({ width: full })
          }),
          Space(16), title('眼镜听写'), Space(8),
          Text({ str: '从识别分段或单句结束开始等，期间续说会合并。关麦从开麦或回复结束算，等回复时暂停。调整后请重新开麦。' }).design({ muted: true }), Space(12),
          this.stepper('断句延时', 'pauseMs', 100, 400, 4000), Space(8),
          this.stepper('静默关麦', 'idleMs', 5000, 5000, 300000), Space(6),
          Text({str:this.settingsNote}).design({muted:true}), Space(12),
          Text({ str: '关麦词' }).design({}), Space(6),
          TextField({ bind: this.phrase, maxLength: 40, multiline: false, autoCorrect: false }).design({}).style({ width: full }), Space(8),
          action('保存关麦词', () => this.savePhrase()), Text({ str: this.phraseNote }).design({}),
          Space(20), title('镜上阅读'), Space(12),
          this.stepper('正文字号', 'fontSize', 1, 14, 22), Space(8),
          Button({ label: this.follow }).design({ kind: 'secondary' }).style({ width: full }).onClick(() => ui.configure({ follow: !ui.read().settings.follow })),
          this.paired.get() ? Column({}, [
            Space(28), title('配对管理'), Space(8),
            Text({ str: '解除本机配对后，请在 Orca 撤销对应授权。' }).design({ muted: true }), Space(8),
            action('解除配对', () => this.confirming.set(true)),
            this.confirming.get() ? Column({}, [Space(8), action('取消', () => this.confirming.set(false)), Space(8),
              action('确认解除本机配对', () => { this.confirming.set(false); ui.forget() }),
            ]).style({ width: full }) : Space(0),
          ]).style({ width: full }) : Space(0), Space(32),
        ]).style({ width: full, padding: 20 }),
      ]).style({ width: full, height: full, background: 0xff101312 })
    }
  }
}
