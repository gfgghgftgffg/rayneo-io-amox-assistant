import type { SpeechRecognition, SpeechResult, SpeechSession, SpeechError } from 'rapp'
import type { VoiceSource, VoiceStop } from '../contracts.ts'
import { bridgeCode } from '../display.ts'

function reason(error: unknown): VoiceStop {
  switch (bridgeCode(error)) {
    case 'PERMISSION_DENIED': case 'PERMISSION_DENIED_BY_USER': case 'PERMISSION_NOT_GRANTED': return 'permission'
    case 'ASR_UNCONFIGURED': return 'config'
    case 'BUSY': return 'busy'
    case 'SOURCE_UNAVAILABLE': case 'NOT_CONNECTED': case 'DEVICE_DISCONNECTED': return 'unavailable'
    case 'CANCELLED': return 'cancelled'
    default: return 'error'
  }
}

const separator = String.raw`[\s\p{P}]*`
const meaningful = (s: string) => /[\p{L}\p{N}]/u.test(s)

// Keep indices in the original transcript: normalization is for matching only.
function closingPhrase(phrase: string) {
  const letters = [...phrase.replace(/[\s\p{P}]/gu, '')]
  if (!letters.length) throw new Error('Invalid closing phrase')
  const escaped = letters.map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  function suffix(n: number) {
    const boundary = /[a-z0-9]/i.test(letters[0]) ? '(?<![a-z0-9])' : ''
    return new RegExp(boundary + escaped.slice(0, n).join(separator) + separator + '$', 'iu')
  }
  const full = suffix(letters.length)
  const prefixes = escaped.slice(1).map((_, i) => suffix(i + 1))
  return {
    body(text: string) {
      const match = full.exec(text)
      if (!match) return undefined
      const before = text.slice(0, match.index).trim()
      return meaningful(before) ? before : ''
    },
    incomplete: (text: string) => prefixes.some(re => re.test(text))
  }
}

type Event = SpeechSession | SpeechResult | SpeechError

export function recognitionVoice(asr: SpeechRecognition): VoiceSource {
  let stop = () => {}
  let waitForReply = (_waiting: boolean) => {}
  // Do not race a new start against a pending start/cancel on the shared SDK.
  let released = Promise.resolve()
  async function cancel(id: string) {
    try { await asr.cancel(id) } catch { /* Already terminal or host unavailable. */ }
  }

  return {
    stop() { stop() },
    waitForReply(waiting) { waitForReply(waiting) },
    start(settings, sink) {
      stop()
      const phrase = closingPhrase(settings.sleepPhrase)
      let live = true
      let listening = false
      let watchdog: ReturnType<typeof setTimeout> | undefined
      function deadline() {
        clearTimeout(watchdog)
        watchdog = setTimeout(() => end('timeout'), 12000)
      }
      // This buffer belongs to the listening session, not one native ASR round.
      // The host may split a single utterance across multiple completed sessions.
      let pending = ''
      let due: number | undefined
      let commit: ReturnType<typeof setTimeout> | undefined
      let idleUntil = 0
      let idle: ReturnType<typeof setTimeout> | undefined
      let safety: ReturnType<typeof setTimeout> | undefined
      let waiting = false
      let speaking = false
      function reportRest() {
        if (speaking || due !== undefined || !live) return
        sink.timing?.(waiting ? {kind:'waiting'} : {kind:'idle', until: idleUntil})
      }
      function scheduleCommit() {
        clearTimeout(commit)
        if (due === undefined || !live) return
        const remaining = due - Date.now()
        const send = () => {
          if (!live || due === undefined) return
          const text = pending
          pending = ''
          due = undefined
          sink.submit(text, false)
          reportRest()
        }
        if (remaining <= 0) return send()
        sink.timing?.({kind:'pause', until:due})
        commit = setTimeout(send, remaining)
      }
      waitForReply = value => {
        if (!live || (!waiting && !value)) return
        waiting = value
        clearTimeout(safety)
        if (value) {
          clearTimeout(idle)
          reportRest()
          // A missing terminal event must not leave the mic open indefinitely.
          safety = setTimeout(() => { if (live && waiting) waitForReply(false) }, 120000)
        } else if (listening && !speaking) armIdle()
      }
      let detach = () => {}
      let sessionId: string | undefined
      let starting: Promise<SpeechSession> | undefined

      stop = () => {
        if (!live) return
        live = false
        clearTimeout(commit)
        clearTimeout(safety)
        clearTimeout(watchdog)
        clearTimeout(idle)
        detach()
        if (sessionId) released = cancel(sessionId)
        else if (starting) released = starting.then(s => cancel(s.sessionId), () => {})
      }
      function end(reason: VoiceStop) {
        if (!live) return
        stop()
        sink.stopped(reason)
      }
      function sleep(text: string) {
        const body = phrase.body(text)
        if (body === undefined) return false
        stop()
        sink.submit(body, true)
        return true
      }
      function armIdle(elapsed = 0) {
        speaking = false
        clearTimeout(idle)
        if (waiting) { reportRest(); return }
        idleUntil = Date.now() + Math.max(0, settings.idleMs - elapsed)
        reportRest()
        idle = setTimeout(() => {
          if (!live) return
          stop()
          // A possible prefix remained ambiguous until the listening boundary.
          if (pending) sink.submit(pending, false)
          sink.stopped('idle')
        }, Math.max(0, settings.idleMs - elapsed))
      }
      function heard(at: number) {
        if (listening) return
        listening = true
        armIdle(Date.now() - at)
        sink.listening()
      }

      async function round(maxMs: number): Promise<void> {
        deadline()
        let confirmed = false
        let probe: ReturnType<typeof setTimeout> | undefined
        function confirm(at: number) {
          confirmed = true
          if (!finishing) clearTimeout(watchdog)
          clearTimeout(probe)
          heard(at)
        }
        const segments = new Map<string, SpeechResult>()
        const early: [Event, number][] = []
        const off: (() => void)[] = []
        let active = true
        let finishing = false
        let speech = false
        let lastEnd: number | undefined
        let finishingAt = 0
        let pause: ReturnType<typeof setTimeout> | undefined
        let limit: ReturnType<typeof setTimeout> | undefined
        detach = () => {
          active = false
          clearTimeout(probe)
          clearTimeout(pause)
          clearTimeout(limit)
          early.length = 0
          for (const unsubscribe of off) unsubscribe()
        }
        const combined = (text: string) => pending && text ? pending + ' ' + text : pending || text

        function advance(text: string) {
          if (!active) return
          detach()
          sessionId = undefined
          const endpoint = lastEnd ?? finishingAt
          if (meaningful(text)) {
            const final = combined(text.trim())
            if (sleep(final)) return
            pending = final
            // Count time already spent after a final segment, including finish().
            // Without a segment endpoint the native completed event is our first signal.
            due = phrase.incomplete(final) ? undefined : endpoint + settings.pauseMs
            sink.draft(pending)
          } else if (speech) sink.draft(pending)
          if (speech || meaningful(text)) armIdle(Date.now() - endpoint)
          scheduleCommit()
          if (live) void round(maxMs).catch(error => end(reason(error)))
        }

        async function finish(at = Date.now()) {
          if (!active || finishing || !sessionId) return
          finishing = true
          finishingAt = at
          deadline()
          clearTimeout(pause)
          clearTimeout(limit)
          // This round might already contain a continuation not streamed as a draft.
          // Empty finals resume the original deadline; they do not extend it.
          clearTimeout(commit)
          if (speech) sink.timing?.({kind:'finishing'})
          try {
            const result = await asr.finish(sessionId)
            if (!active) return
            if (result.sessionId !== sessionId || result.source !== 'glasses' || result.state === 'cancelled') return end('error')
            advance(result.text)
          } catch (error) {
            if (!active) return
            if (bridgeCode(error) === 'ASR_NO_SPEECH') advance('')
            else end(reason(error))
          }
        }

        function receive(event: Event, at = Date.now()) {
          if (!active) return
          if (!sessionId) { early.push([event, at]); return }
          if (event.sessionId !== sessionId) return
          if ('code' in event) {
            if (event.code === 'ASR_NO_SPEECH') void finish()
            else end(reason(event))
            return
          }
          // Only state notifications may omit source, and only after start()
          // has already confirmed this exact session is using the glasses.
          if (event.source !== 'glasses' && !('state' in event && event.source === undefined)) return end('unavailable')
          if ('state' in event) {
            if (event.state === 'cancelled' || event.state === 'idle') return end('cancelled')
            if (event.state === 'recording' || event.state === 'completed') confirm(at)
            if (event.state === 'completed') void finish(at)
            else if (event.text && meaningful(event.text)) {
              // Some hosts expose the first transcript in the start snapshot.
              confirm(at)
              if (active && !sleep(combined(event.text)) && !segments.size) {
                speech = speaking = true
                clearTimeout(commit)
                clearTimeout(idle)
                sink.timing?.({kind:'speech'})
                sink.draft(combined(event.text))
              }
            }
            return
          }
          const old = segments.get(event.segmentId)
          if (old && (old.revision > event.revision ||
            (old.revision === event.revision && (old.isFinal || !event.isFinal)))) return
          segments.set(event.segmentId, event)
          const parts = [...segments.values()]
          const draft = parts.map(p => p.text).join(' ')
          if (!meaningful(draft) && !speech) return
          confirm(at)
          if (!active || sleep(combined(draft))) return
          speech = speaking = true
          clearTimeout(commit)
          clearTimeout(idle)
          clearTimeout(pause)
          // A final revision emitted by finish() does not indicate a new pause.
          if (finishing) { sink.draft(combined(draft)); return }
          lastEnd = undefined
          // A partial alone is not silence. Never send it or force an endpoint
          // while the recognizer still reports an unfinished segment.
          if (parts.every(p => p.isFinal)) {
            lastEnd = at
            const until = at + settings.pauseMs
            sink.timing?.({kind:'pause', until})
            pause = setTimeout(() => { void finish() }, Math.max(0, until - Date.now()))
          } else sink.timing?.({kind:'speech'})
          sink.draft(combined(draft))
        }

        off.push(asr.onResult(receive))
        off.push(asr.onState(receive))
        off.push(asr.onError(receive))
        starting = asr.start({ source: 'glasses', language: 'zh-CN' })
        const session = await starting
        if (!active) return
        starting = undefined
        sessionId = session.sessionId
        if (session.source !== 'glasses' || !sessionId) return end('unavailable')
        if (session.state === 'cancelled') return end('cancelled')
        if (maxMs > 0) limit = setTimeout(() => { void finish() }, maxMs)
        for (const [event, at] of early) receive(event, at)
        early.length = 0
        receive(session)
        // Some hosts return starting and omit the recording event. Query only
        // this round; a late status from a cancelled round cannot reopen it.
        async function check() {
          if (!active || confirmed || finishing) return
          try {
            const current = await asr.status()
            if (!active || confirmed || finishing) return
            if (current.sessionId === session.sessionId) {
              receive({ ...current, sessionId: session.sessionId, source: current.source ?? session.source })
            }
          } catch { /* Events and the deadline remain authoritative. */ }
          if (active && !confirmed && !finishing) probe = setTimeout(check, 1200)
        }
        if (active && !confirmed && !finishing) probe = setTimeout(check, 1200)
      }

      async function begin() {
        deadline()
        await released
        if (!live) return
        const caps = await asr.capabilities()
        if (!live) return
        if (!caps.available || !caps.sources.includes('glasses')) return end('unavailable')
        await round(caps.maxDurationMs)
      }
      void begin().catch(error => end(reason(error)))
    }
  }
}
