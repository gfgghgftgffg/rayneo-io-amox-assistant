// runScene resolves when the scene is prepared, not when the glasses show it.
// Never let a late visibility event from a failed mount start voice capture.
export interface DisplayControl {
  subscribe(listener: (label: string) => void): () => void
  retry(): void
}

export function bridgeCode(error: unknown): string {
  const e = error as {code?: unknown; data?: unknown} | null
  try {
    const data = typeof e?.data === 'string' ? JSON.parse(e.data) : e?.data
    if (typeof data?.code === 'string') return data.code
  } catch { /* No raw native message in the UI. */ }
  return typeof e?.code === 'string' ? e.code : ''
}

function failure(error: unknown) {
  switch (bridgeCode(error)) {
    case 'DEVICE_DISCONNECTED': case 'NOT_CONNECTED': return '[HUD-LINK] 眼镜未连接'
    case 'SCENE_NOT_DECLARED': case 'CAPABILITY_UNSUPPORTED': return '[HUD-SDK] 宿主不支持眼镜界面'
    case 'UI_NOT_DISPLAYED': return '[HUD-HIDDEN] 眼镜未显示界面'
    case 'STOPPED': return '[HUD-STOP] 应用已停止'
    default: return '[HUD-RUN] 眼镜界面启动失败'
  }
}

export class Display implements DisplayControl {
  private label = '眼镜 · 等待启动'
  private listeners = new Set<(label: string) => void>()
  private pending = false
  private mounted = false
  private generation = 0
  private readonly run: (failed: () => void) => Promise<void>
  private readonly visible: () => boolean
  private readonly report: (visible: boolean) => void

  constructor(run: (failed: () => void) => Promise<void>, visible: () => boolean, report: (visible: boolean) => void) {
    this.run = run
    this.visible = visible
    this.report = report
  }
  subscribe(listener: (label: string) => void) {
    this.listeners.add(listener)
    listener(this.label)
    return () => { this.listeners.delete(listener) }
  }
  private set(label: string) {
    this.label = label
    for (const listener of this.listeners) listener(label)
  }
  visibility(visible: boolean) {
    if (!this.mounted) return
    this.report(visible)
    this.set(visible ? '眼镜 · 界面可见' : '[HUD-WAIT] 眼镜界面未显示 · 请确认恢复或重试')
  }
  retry() { void this.open() }
  async open() {
    if (this.pending) return false
    this.pending = true
    this.mounted = false
    const generation = ++this.generation
    this.report(false)
    this.set('眼镜 · 正在加载界面')
    const wait = setTimeout(() => {
      if (this.generation === generation) this.set('[HUD-TIME] 眼镜启动未返回 · 若持续请重开应用')
    }, 8000)
    const fail = (label: string) => {
      if (generation !== this.generation) return
      this.generation++
      this.mounted = false
      this.report(false)
      this.set(label)
    }
    try {
      await this.run(() => fail('[HUD-UI] 眼镜渲染失败 · 请重试'))
      if (generation !== this.generation) return false
      this.mounted = true
      this.visibility(this.visible())
      return true
    } catch (error) {
      fail(failure(error))
      return false
    } finally {
      clearTimeout(wait)
      this.pending = false
    }
  }
}
