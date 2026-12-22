import { sha256 } from '@noble/hashes/sha256'
import { directory, status } from './directory.ts'
import type { Target } from '../contracts.ts'
import { PairingError, type PairingStep } from './diagnostics.ts'
import type { PairedClient } from './index.ts'
import type { Frame } from './journal.ts'
import { validResume, type ConnectionInput, type RelayAddress, type Resume } from './offer.ts'
import { base64url, digest, randomBytes, Rpc, type Cancel, type Dial } from './rpc.ts'

type Install = { v: number; reqId: string; authorizationMode: string; currentVersion: number; resumeExpiresAt: number }
type Endpoints = { v: number; relay?: RelayAddress; installStatus?: { state: string; reqId: string; result: Install };
  resumeConfirmation?: { reqId: string; currentVersion: number; acceptedAs: string; resumeExpiresAt: number } }
function validateEndpoint(reply: Endpoints, relay: RelayAddress) {
  const endpoint = reply.relay
  if (reply.v !== 1 || endpoint?.relayHostId !== relay.relayHostId ||
      endpoint.cellUrl !== relay.cellUrl || endpoint.directorUrl !== relay.directorUrl || endpoint.v !== 1 ||
      endpoint.assignmentEpoch !== relay.assignmentEpoch || endpoint.e2eeFraming !== 2) throw Error('Unconfirmed endpoint')
}
function validateInstall(reply: Endpoints, installed: Install, relay: RelayAddress) {
  validateEndpoint(reply, relay)
  const { installStatus } = reply
  if (installStatus?.state !== 'committed' || installStatus.reqId !== installed.reqId ||
      !sameInstall(installStatus.result, installed)) throw Error('Unconfirmed install')
}

// JSON objects have no property order. Compare every field, including any extra ones.
function sameInstall(a: Install, b: Install) {
  const keys = Object.keys(a) as (keyof Install)[]
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key])
}

// A resume is a new authenticated connection, not a replay of the QR or the install.
export async function connectMobile(offer: ConnectionInput, disconnected: (error?: PairingError) => void, cancel: Cancel,
                                    dial: Dial = url => new WebSocket(url)): Promise<PairedClient> {
  const { relay } = offer
  const saved = 'resume' in offer ? offer : undefined
  if (saved && (!validResume(saved) || saved.resume.expiresAt <= Date.now())) throw new PairingError('EXPIRED')
  if (relay && base64url(sha256(Uint8Array.from(Buffer.from(offer.publicKeyB64, 'base64')))).slice(0, 16) !== relay.relayHostId) {
    throw new PairingError('ID')
  }
  let step: PairingStep = 'STATUS'
  let rpc = await Rpc.open(offer, cancel, dial, saved?.resume)
  try {
    let desktop = await status(rpc)
    let installed: Install | undefined
    let resume: { token: string; version: number } | undefined = saved?.resume
    let profile: Resume | undefined
    let pairedDeviceId = saved?.pairedDeviceId
    if (relay && !saved) {
      step = 'INSTALL'
      const token = base64url(randomBytes(32))
      const reqId = 'install-' + base64url(randomBytes(16))
      installed = await rpc.request<Install>('pairing.provisionRelay', { reqId, newResumeTokenHash: base64url(digest(token)) }, step)
      if (installed.v !== 1 || installed.reqId !== reqId || installed.authorizationMode !== 'relay-basis' ||
          !Number.isSafeInteger(installed.currentVersion) || installed.currentVersion < 1 ||
          !Number.isSafeInteger(installed.resumeExpiresAt) || installed.resumeExpiresAt <= Date.now()) throw Error('Install refused')
      step = 'CONFIRM'
      validateInstall(await rpc.request('pairing.getEndpoints', { installReqId: reqId }, step), installed, relay)
      resume = { token, version: installed.currentVersion }
    }
    let deviceToken = offer.deviceToken
    if (!saved && desktop.capabilities.includes('pairing.ticket-exchange.v1')) {
      step = 'TICKET'
      deviceToken = Buffer.from(randomBytes(24)).toString('hex')
      const result = await rpc.request<{ deviceId: string }>('pairing.exchangeTicket', { deviceToken }, step)
      if (typeof result.deviceId !== 'string' || !result.deviceId ||
          (offer.pairedDeviceId && result.deviceId !== offer.pairedDeviceId)) throw Error('Unexpected device')
      pairedDeviceId = result.deviceId
    }
    if (!saved && (resume || deviceToken !== offer.deviceToken)) {
      step = 'RESUME'
      rpc.close()
      rpc = await Rpc.open({ ...offer, deviceToken }, cancel, dial, resume)
      desktop = await status(rpc)
    }
    if (relay && resume) {
      step = 'RESUME'
      const resumeConfirmReqId = 'confirm-' + base64url(randomBytes(16))
      const result = await rpc.request<Endpoints>('pairing.getEndpoints', { installReqId: installed?.reqId, resumeConfirmReqId }, step)
      if (installed) validateInstall(result, installed, relay)
      else validateEndpoint(result, relay)
      const confirmation = result.resumeConfirmation
      if (confirmation?.reqId !== resumeConfirmReqId || confirmation.currentVersion !== resume.version ||
          confirmation.acceptedAs !== 'current' || !Number.isSafeInteger(confirmation.resumeExpiresAt) ||
          confirmation.resumeExpiresAt <= Date.now()) throw Error('Unconfirmed resume')
      // Copy only confirmed fields. Neither QR tickets nor invitation endpoints are reusable credentials.
      const { v, directorUrl, cellUrl, relayHostId, assignmentEpoch, e2eeFraming } = relay
      if (pairedDeviceId) profile = { publicKeyB64: offer.publicKeyB64, deviceToken, pairedDeviceId,
        relay: { v, directorUrl, cellUrl, relayHostId, assignmentEpoch, e2eeFraming },
        resume: { token: resume.token, version: resume.version, expiresAt: confirmation.resumeExpiresAt } }
    }
    // The desktop gates Pi transcript reads on both registered agents and Pi
    // dialogs. We render the pending prompt read-only; only Orca may resolve it.
    const clientCapabilities = [
      'agent-session.structured.v1', 'agent-session.structured.registered-agents.v1',
      'agent-session.structured.pi-dialogs.v1', 'agent-session.turn-item.v1',
      'agent-session.pending-send-result.v1'
    ]
    step = 'NEG'
    const accepted = await rpc.request<{clientCapabilities: string[]}>(
      'runtime.clientCapabilities.update', { clientCapabilities }, step)
    if (!Array.isArray(accepted?.clientCapabilities) ||
        !accepted.clientCapabilities.includes('agent-session.structured.v1')) throw new PairingError(step, 'invalid')
    rpc.watch(disconnected)
    return { ...conversation(rpc, desktop), profile }
  } catch (error) {
    rpc.close()
    throw error instanceof PairingError ? error : new PairingError(step, 'invalid')
  }
}

function conversation(rpc: Rpc, desktop: Awaited<ReturnType<typeof status>>): PairedClient {
  const { verify, ...listing } = directory(rpc, desktop)
  let selected: Target | undefined
  let canCheckReceipt = false
  // Serialize binding checks, not send receipts. A slower lookup must never reorder two utterances.
  let checking = Promise.resolve()
  return {
    ...listing,
    subscribe(input, frame, failed) {
      const target = { ...input }
      selected = target
      canCheckReceipt = false
      let stop: (() => void) | undefined
      let holderId: string | undefined
      const release = () => {
        if (!holderId) return
        const holder = holderId
        holderId = undefined
        void rpc.request('agentSession.release', { sessionId: target.sessionId, holderId: holder }, undefined, target.executionHost).catch(() => {})
      }
      void verify(target).then(async capabilities => {
        if (selected !== target) return
        canCheckReceipt = capabilities.includes('agent-session.send-recorded.v1')
        const liveViewer = capabilities.includes('agent-session.live-text-viewer.v1')
        const legacyHold = !capabilities.includes('agent-session.subscribe-installs-host.v1')
        if (legacyHold) {
          const id = 'amox-' + base64url(randomBytes(12))
          // As on mobile, wait for legacy hold to settle. Some hosts still
          // serve a read-only transcript even when no active process is held.
          const result = await rpc.request<{held: boolean}>('agentSession.hold', {
            sessionId: target.sessionId, holderId: id
          }, 'HOLD', target.executionHost).catch(() => undefined)
          if (result?.held) holderId = id
          if (selected !== target) { release(); return }
        }
        stop = rpc.subscribe(target.sessionId, raw => frame(raw as Frame), liveViewer, failed, target.executionHost)
        if (selected !== target) stop()
      }).catch(error => {
        if (selected === target) failed(error instanceof PairingError ? error : new PairingError('SUB', 'error'))
      })
      return () => { if (selected === target) selected = undefined; stop?.(); release() }
    },
    async recorded(sessionId, clientMessageId) {
      if (!canCheckReceipt || !selected || selected.sessionId !== sessionId) return undefined
      const reply = await rpc.request<{recorded: boolean}>('agentSession.sendRecorded', {sessionId, clientMessageId}, undefined, selected.executionHost)
      return typeof reply?.recorded === 'boolean' ? reply.recorded : undefined
    },
    async send(input) {
      const target = selected
      if (!target || input.sessionId !== target.sessionId) throw Error('Inactive subscription')
      const check = checking.then(async () => {
        if (selected === target && input.active()) await verify(target)
      })
      checking = check.catch(() => {})
      try { await check } catch (error) {
        throw error instanceof PairingError ? error : new PairingError('BIND')
      }
      if (selected !== target || !input.active()) throw Error('Changed subscription')
      const { sessionId, clientOperationId, expectedRuntimeFence, body } = input
      // Lexicographic key order at every level for the official mutation fingerprint.
      const canonical = JSON.stringify({ fields: { body: { blocks: [{ text: body.blocks[0].text, type: 'text' }],
        kind: body.kind, role: body.role } }, method: 'agentSession.send', sessionId })
      const payloadFingerprint = Buffer.from(digest(canonical)).toString('hex')
      input.dispatching()
      return rpc.request<Awaited<ReturnType<PairedClient['send']>>>('agentSession.send', {
        envelope: { sessionId, clientOperationId, expectedRuntimeFence, payloadFingerprint }, body
      }, 'SEND', target.executionHost)
    },
    close() { selected = undefined; rpc.close() }
  }
}
