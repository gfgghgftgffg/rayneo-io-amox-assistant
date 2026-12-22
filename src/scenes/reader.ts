import type { Message, ViewState } from '../contracts.ts'

type Measure = (text: string) => number
export type Line = { id: string; offset: number; text: string }

// Keep the source offset rather than a page number: earlier turns can grow or expire.
export function wrap(id: string, source: string, width: number, measure: Measure): Line[] {
  const lines: Line[] = []
  let offset = 0
  for (const paragraph of source.replace(/\r\n?/g, '\n').split('\n')) {
    const chars = Array.from(paragraph)
    if (!chars.length) lines.push({ id, offset, text: '' })
    for (let start = 0; start < chars.length;) {
      let lo = start + 1
      let hi = Math.min(chars.length, start + 64)
      const fits = (end: number) => measure(chars.slice(start, end).join('')) <= width
      while (hi < chars.length && fits(hi)) {
        lo = hi
        hi = Math.min(chars.length, start + (hi - start) * 2)
      }
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (fits(mid)) lo = mid
        else hi = mid - 1
      }
      const text = chars.slice(start, lo).join('')
      lines.push({ id, offset, text })
      start = lo
      offset += text.length
    }
    offset++
  }
  return lines
}

export class Reader {
  private anchor?: Pick<Line, 'id' | 'offset'>
  private follow = true
  private cache = new Map<string, { message: Message; lines: Line[] }>()
  private layout = ''

  browsing = false
  latest() { this.anchor = undefined; this.browsing = false }

  reflow(messages: Message[], width: number, font: number, measure: Measure) {
    const layout = `${width}:${font}`
    if (layout !== this.layout) this.cache.clear()
    this.layout = layout
    const next = new Map<string, { message: Message; lines: Line[] }>()
    const lines = messages.flatMap(message => {
      const old = this.cache.get(message.id)
      const rows = old?.message === message ? old.lines : wrap(message.id,
        (message.role === 'user' ? '我：' : '') + message.text, width, measure)
      next.set(message.id, { message, lines: rows })
      return rows
    })
    this.cache = next
    return lines
  }

  page(lines: Line[], count: number, follow: boolean, steps: readonly number[] = []) {
    if (!lines.length || (follow && !this.follow)) this.latest()
    this.follow = follow
    const end = Math.max(0, lines.length - count)
    let top = end
    if (this.anchor) {
      top = 0
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].id === this.anchor.id && lines[i].offset <= this.anchor.offset) top = i
      }
      if (lines[top]?.id !== this.anchor.id) this.anchor = lines[top]
    }
    for (const step of steps) {
      top = Math.max(0, Math.min(end, top + step * count))
      this.anchor = top === end ? undefined : lines[top]
    }
    if (!follow && !this.anchor) this.anchor = lines[top]
    return { rows: lines.slice(top, top + count), below: top < end }
  }
}

export function actions(s: Pick<ViewState, 'connection' | 'mic' | 'dialog'>) {
  const primary = s.connection === 'ready' && !s.dialog ? (s.mic === 'off' ? '开麦' : '关麦')
    : s.connection === 'offline' ? '重试' : undefined
  return [...(primary ? [primary] : []), '回到最新', '返回对话']
}

export function move(index: number, step: number, length: number) {
  return Math.max(0, Math.min(length - 1, index + step))
}

// Native Text has no canvas metrics. Reserve a little headroom for wide glyphs;
// logical lines stay anchored by message and text offset when a reply grows.
export function textPage(reader: Reader, s: Readonly<ViewState>, width: number, height: number, focus: number, step = 0) {
  const composing = !!s.draft && focus < 0 && !s.dialog
  const font = composing ? Math.max(20, s.settings.fontSize) : s.settings.fontSize
  const count = Math.max(1, Math.floor(height / Math.ceil(font * 1.45)))
  const measure = (text: string) => {
    let n = 0
    for (const c of text) n += /[a-z0-9 ,.:;!]/.test(c) ? 0.65 : 1.04
    return n * font
  }
  const tail = (text: string, max = count) => wrap('', text, width, measure).slice(-max).map(r => r.text).join('\n')
  const { outgoing } = s
  const mic = ({off:'已关麦', starting:'正在开麦', listening:'正在听'})[s.mic]
  const notice = ['已连接 · 未开麦', '正在听', '已关麦', '准备听写'].includes(s.status) ? '' : s.status
  const phase = ({idle:'', answer:'回复中', tool:'执行中', busy:'处理中'})[s.phase]
  const bot = s.target?.botName || '小莫助手'
  const label = s.target?.hostLabel ? bot + ' · ' + s.target.hostLabel.replace(/^远程 \d+ · /, '').slice(0, 8) : bot
  let title = label
  let body: string
  if (focus >= 0) body = actions(s).map((item,i) => (i === focus ? '›  ' : '    ') + item).join('\n')
  else if (s.dialog) body = s.dialog
  else if (s.connection !== 'ready') body = s.status
  else if (composing) {
    title = '正在听写'
    body = tail(s.draft)
  } else {
    // The live screen never pulls rows from the opening snapshot. Scrolling
    // back deliberately opens the complete transcript; forward returns live.
    const enter = step < 0 && !reader.browsing && s.messages.length > 0
    if (enter) { reader.latest(); reader.browsing = true }
    if (reader.browsing) {
      const lines = reader.reflow(s.messages, width, font, measure)
      const page = reader.page(lines, count, true, step && !enter ? [step] : [])
      if (step > 0 && !page.below) reader.latest()
      else return { title: '历史对话', mic, font, count, body: page.rows.map(r => r.text).join('\n') }
    }
    const uncertain = outgoing && ['unknown', 'recorded', 'noRecord', 'sendTimeout', 'sendRpc'].includes(outgoing.delivery)
    const refused = outgoing && !uncertain && !['sent', 'sending', 'queued'].includes(outgoing.delivery)
    const replies = s.recent ?? []
    if (outgoing && (!replies.length || refused)) {
      title = outgoing.label
      body = tail('我：' + outgoing.text)
    } else if (replies.length) {
      const lines = reader.reflow(replies, width, font, measure)
      const page = reader.page(lines, count, s.settings.follow)
      const rows = page.rows.map(r => r.text)
      if (outgoing && rows.length < count) rows.unshift(tail('我：' + outgoing.text, count - rows.length))
      title = outgoing && uncertain ? outgoing.label : [label, phase || outgoing?.label].filter(Boolean).join('  ')
      body = rows.join('\n')
    } else {
      body = notice || (s.mic === 'listening' ? '请说话' : s.mic === 'starting' ? '正在开启眼镜麦克风' : '按下旋钮打开操作页')
    }
    if (notice.startsWith('[ASR')) title = notice
  }
  return { title, mic, font, count, body }
}

// Ignore key releases and system keys. Use numeric aliases only on hosts without names.
export function command(key: string | undefined, code: number, repeat: boolean) {
  if (code < 0) return
  if (!key) {
    if ([10, 13, 23, 66].includes(code)) return repeat ? undefined : 0
    if ([19, 21, 37, 38].includes(code)) return -1
    if ([20, 22, 39, 40].includes(code)) return 1
    return
  }
  switch (key.toLowerCase()) {
    case 'arrowup': case 'up': case 'prev': case 'previous': case 'pageup': case 'dpad_left': case 'dpad_up':
    case 'arrowleft': case 'left': return -1
    case 'arrowdown': case 'down': case 'next': case 'pagedown': case 'dpad_right': case 'dpad_down':
    case 'arrowright': case 'right': return 1
    case 'dpad_center': case 'select': case 'enter': case 'confirm': case 'ok': return repeat ? undefined : 0
  }
}
