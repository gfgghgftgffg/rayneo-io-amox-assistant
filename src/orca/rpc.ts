import nacl from './upstream/nacl.js'
import { sha256 } from '@noble/hashes/sha256'
import type { ConnectionInput } from './offer.ts'
import { PairingError, type PairingStep } from './diagnostics.ts'
import { PairedE2EEV2ClientSession } from './upstream/paired-e2ee-v2-client-session.ts'
import { derivePairedE2EEV2KeySchedule } from './upstream/paired-e2ee-v2-key-schedule.ts'
import type { PairedE2EEPrimitives } from './upstream/paired-e2ee-primitives.ts'

export function randomBytes(length: number) {
  const bytes = new Uint8Array(length)
  try {
    if (globalThis.crypto.getRandomValues(bytes) !== bytes) throw Error()
  } catch { throw new PairingError('RANDOM') }
  return bytes
}
export function base64url(bytes: Uint8Array) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export const digest = (value: string) => sha256(new TextEncoder().encode(value))
const encode = (value: Uint8Array) => Buffer.from(value).toString('base64')
const decode = (value: string) => Uint8Array.from(Buffer.from(value, 'base64'))
const unsupported = (): never => { throw Error('V2 required') }
const primitives: PairedE2EEPrimitives = {
  generateKeyPair: () => nacl.box.keyPair.fromSecretKey(randomBytes(32)),
  deriveSharedKey: (secret, peer) => {
    if (nacl.scalarMult(secret, peer).every(byte => byte === 0)) throw Error('Invalid peer')
    return nacl.box.before(peer, secret)
  },
  deriveV2KeySchedule: derivePairedE2EEV2KeySchedule,
  randomBytes, encodeBase64: encode, decodeBase64: decode, publicKeyFromBase64: decode, publicKeyToBase64: encode,
  sealLegacyText: unsupported, openLegacyText: unsupported, sealLegacyBinary: unsupported, openLegacyBinary: unsupported
}

export type Wire = Pick<WebSocket, 'send' | 'close' | 'onopen' | 'onclose' | 'onerror' | 'onmessage'>
export type Dial = (url: string) => Wire
export type Cancel = { stop?: () => void; cancelled?: boolean }
type Reply = { id: string; ok: boolean; result?: unknown; streaming?: boolean; error?: unknown }

// Never include upstream text (which may contain chat content) in a diagnostic.
function streamRefusal(raw: unknown, inStream: boolean): PairingError {
  type Refusal = { code?: unknown; details?: { reason?: unknown } }
  const error = raw as (Refusal & { data?: { refusal?: Refusal }; refusal?: Refusal; message?: unknown }) | null
  const outer = typeof raw === 'string' ? raw : error?.code
  if (outer === 'permission_denied' || outer === 'forbidden' || outer === 'unauthorized') return new PairingError('DENIED')
  // Orca's rpc-response.ts wraps some typed failures in runtime_error. Use
  // only exact, known identifiers; never display arbitrary codes or prose.
  const refusal = error?.data?.refusal ?? error?.refusal
  const reason = refusal?.details?.reason ?? error?.details?.reason
  const code = refusal?.code ?? (outer === 'runtime_error' ? error?.message : outer)
  switch (code) {
    case 'structured_agent_session_unsupported':
      return new PairingError(reason === 'clientCapabilityMissing' ? 'CLIENT' : reason === 'hostDisabled' ? 'SERVICE' : 'UNSUPPORTED')
    case 'agent_session_ownership_unknown': return new PairingError('ATTACH')
    case 'agent_session_journal_unreadable': return new PairingError('JOURNAL')
    case 'agent_session_identity_required': return new PairingError('IDENTITY')
    case 'agent_session_checkpoint_stale': return new PairingError('SYNC')
    case 'agent_session_conflict': return new PairingError('CONFLICT')
    case 'runtime_busy': case 'execution_owner_reconciling': return new PairingError('BUSY')
    case 'reply_too_large': return new PairingError('SIZE')
    case 'method_not_found': case 'method_not_supported': return new PairingError('METHOD')
    case 'permission_denied': case 'forbidden': return new PairingError('DENIED')
  }
  if (outer === 'invalid_argument' && !refusal) return new PairingError('PARAM')
  return new PairingError(outer === 'runtime_error' ? 'RUNTIME' : inStream ? 'FRAME' : 'RPC')
}

// One socket per handshake. No unencrypted RPC and no implicit redirects to other transports.
export class Rpc {
  private socket: Wire
  private session: PairedE2EEV2ClientSession
  private token: string
  private ended = false
  private serial = 0
  private waiters = new Map<string, (reply?: Reply) => void>()
  private disconnected?: (error?: PairingError) => void
  private authenticated = false
  private handshakeFailed?: () => void
  private constructor(offer: ConnectionInput, dial: Dial) {
    const relay = offer.relay
    this.session = PairedE2EEV2ClientSession.create({ primitives, desktopPublicKeyB64: offer.publicKeyB64,
      transport: relay ? 'relay' : 'direct', relayHostId: relay?.relayHostId })
    this.token = offer.deviceToken
    try {
      this.socket = dial(relay ? `wss://${new URL(relay.cellUrl).host}/v1/connect/${relay.relayHostId}` : ('endpoint' in offer ? offer.endpoint : unsupported()))
    } catch { throw new PairingError('SOCKET', 'error') }
  }

  static async open(offer: ConnectionInput, cancel: Cancel, dial: Dial, resume?: { token: string; version: number }) {
    if (cancel.cancelled) throw Error('Cancelled')
    if ('resume' in offer && !resume) throw new PairingError('RESUME')
    const rpc = new Rpc(offer, dial)
    cancel.stop = () => rpc.close()
    const { socket, session } = rpc
    const relay = offer.relay
    let outerReady = !relay
    await new Promise<void>((resolve, reject) => {
      let stage: PairingStep = 'SOCKET'
      let failure: PairingError | undefined
      const fail = (error: PairingError) => { failure = error; rpc.close(error) }
      const timer = setTimeout(() => fail(new PairingError(stage, 'timeout')), 15000)
      rpc.handshakeFailed = () => { clearTimeout(timer); reject(failure ?? new PairingError(stage, 'closed')) }
      socket.onclose = event => fail(new PairingError(stage, 'closed', event?.code))
      socket.onerror = () => fail(new PairingError(stage, 'error'))
      socket.onopen = () => {
        stage = relay ? 'RELAY' : 'DESKTOP'
        try {
          socket.send(JSON.stringify(relay ? { type: 'relay-auth', v: 1, mode: 'connect', credential: resume?.token ?? ('inviteToken' in relay ? relay.inviteToken : unsupported()) } : session.hello))
        } catch { fail(new PairingError(stage, 'error')) }
      }
      socket.onmessage = event => {
        if (rpc.ended) return
        try {
          const raw = event.data
          if (typeof raw !== 'string') throw Error('Unsupported frame')
          if (!outerReady) {
            stage = 'HELLO'
            const hello = JSON.parse(raw)
            if (hello?.type === 'relay-hello' && hello.ok === false) {
              fail(new PairingError('REFUSED', undefined, hello.code))
              return
            }
            const allowed = ['type', 'ok', 'credentialKind', 'leaseExpiresAt', 'e2eeHelloForwarded']
            if (resume) allowed.push('acceptedCredentialVersion', 'acceptedAs', 'resumeExpiresAt', 'graceExpiresAt')
            if (Object.keys(hello).some(key => !allowed.includes(key)) ||
                (hello.e2eeHelloForwarded !== undefined && hello.e2eeHelloForwarded !== false) ||
                hello.type !== 'relay-hello' || hello.ok !== true || hello.credentialKind !== (resume ? 'resume' : 'invite') ||
                !Number.isSafeInteger(hello.leaseExpiresAt) || hello.leaseExpiresAt <= Date.now() ||
                (resume && (hello.acceptedAs !== 'current' || hello.acceptedCredentialVersion !== resume.version ||
                  !Number.isSafeInteger(hello.resumeExpiresAt) || hello.resumeExpiresAt <= Date.now()))) throw Error('Relay refused')
            outerReady = true
            stage = 'DESKTOP'
            socket.send(JSON.stringify(session.hello))
            return
          }
          if (!session.isReady) {
            if (!session.acceptReady(JSON.parse(raw))) throw Error('Wrong host')
            stage = 'AUTH'
            socket.send(session.sealText(JSON.stringify({ type: 'e2ee_auth', v: 2, transcriptHashB64: session.transcriptHashB64,
              deviceToken: offer.deviceToken })))
            return
          }
          const plain = session.openText(raw)
          if (!plain) throw Error('Invalid frame')
          const value = JSON.parse(plain)
          if (!rpc.authenticated) {
            if (value.type !== 'e2ee_authenticated' || value.v !== 2 || value.transcriptHashB64 !== session.transcriptHashB64 ||
                Object.keys(value).length !== 3) throw Error('Authentication refused')
            clearTimeout(timer)
            rpc.authenticated = true
            stage = 'LINK'
            rpc.handshakeFailed = undefined
            resolve()
          } else {
            if (typeof value.id !== 'string' || typeof value.ok !== 'boolean' || (value.ok && !('result' in value))) throw Error('Invalid RPC')
            rpc.waiters.get(value.id)?.(value)
          }
        } catch (error) { fail(error instanceof PairingError ? error : new PairingError(stage, 'invalid')) }
      }
    })
    return rpc
  }

  watch(disconnected: (error?: PairingError) => void) {
    if (this.ended) throw Error('Closed')
    this.disconnected = disconnected
  }
  close(error?: PairingError) {
    if (this.ended) return
    this.ended = true
    this.token = ''
    this.handshakeFailed?.()
    for (const settle of this.waiters.values()) settle()
    this.waiters.clear()
    this.socket.onopen = this.socket.onclose = this.socket.onerror = this.socket.onmessage = null
    try { this.socket.close() } catch { /* Already detached. */ }
    this.disconnected?.(error)
  }
  private write(id: string, method: string, params: unknown, executionHost?: string) {
    if (this.ended || !this.authenticated) throw Error('Not authenticated')
    try { this.socket.send(this.session.sealText(JSON.stringify({ id, method, deviceToken: this.token, executionHost, params }))) }
    catch { this.close(); throw Error('Write failed') }
  }
  request<T>(method: string, params?: unknown, step?: PairingStep, executionHost?: string): Promise<T> {
    const id = `amox-${++this.serial}`
    return new Promise((resolve, reject) => {
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; settle() }, 12000)
      const settle = (reply?: Reply) => {
        clearTimeout(timer)
        this.waiters.delete(id)
        if (reply?.ok && !reply.streaming) resolve(reply.result as T)
        else if (step) reject(new PairingError(step, timedOut ? 'timeout' : !reply ? 'closed' : reply.ok ? 'invalid' : 'refused'))
        else reject(Error('RPC unavailable'))
      }
      this.waiters.set(id, settle)
      try { this.write(id, method, params, executionHost) } catch { settle() }
    })
  }
  subscribe(sessionId: string, receive: (value: unknown) => void, liveViewer: boolean,
            failed: (error: PairingError) => void, executionHost?: string) {
    let currentId = ''
    let subscriptionId: string | undefined
    let started = false
    const open = (viewer: boolean) => {
      const id = 'amox-' + (++this.serial)
      currentId = id
      const capabilities = viewer ? { liveTextViewer: { id: base64url(randomBytes(16)), shown: true, seq: 0 } } : undefined
      this.waiters.set(id, reply => {
        if (this.ended || !reply || currentId !== id) return
        const result = reply.result as { type?: unknown; subscriptionId?: unknown; error?: unknown } | null
        if (!reply.ok || result?.type === 'error') {
          this.waiters.delete(id)
          const error = streamRefusal(reply.ok ? (result?.error ?? result) : reply.error, reply.ok)
          // Same compatibility policy as Orca Mobile: only an explicit unsupported
          // parameter before registration permits retrying the read without optional hints.
          if (!started && !subscriptionId && viewer && error.step === 'PARAM') {
            try { open(false) } catch { failed(new PairingError('SUB', 'error')) }
          } else failed(error)
          return
        }
        if (typeof result?.subscriptionId === 'string' && result.subscriptionId) subscriptionId = result.subscriptionId
        // Relay streams are routed by request ID. Only the opener may carry the
        // streaming flag; ready acknowledges registration, not a journal snapshot.
        if (result?.type === 'ready' && subscriptionId) return
        if (result?.type === 'end') {
          this.waiters.delete(id)
          failed(new PairingError('STREAM'))
          return
        }
        if (result?.type !== 'snapshot' && result?.type !== 'batch' && result?.type !== 'reset') {
          failed(new PairingError('SUB', 'invalid'))
          return
        }
        started = true
        receive(result)
      })
      this.write(id, 'agentSession.subscribe', { sessionId, capabilities }, executionHost)
    }
    open(liveViewer)
    return () => {
      if (!this.waiters.delete(currentId) || this.ended) return
      void this.request('agentSession.unsubscribe', { sessionId, subscriptionId: subscriptionId ?? currentId }, undefined, executionHost).catch(() => {})
    }
  }
}
