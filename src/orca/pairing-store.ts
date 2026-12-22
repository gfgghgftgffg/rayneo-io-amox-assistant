import type { Binding } from '../contracts.ts'
import { validResume, type Resume } from './offer.ts'
import { randomBytes } from './rpc.ts'
import nacl from './upstream/nacl.js'

// Trusted-phone opt-in, NOT a hardware keystore. A copy of both private stores
// can restore the pairing. Never store an invitation, transcript or display label.
const slot = 'amox.relay.v1'
type RecordV1 = { keyId: string; nonce: string; box: string }
type Storage = { get(key: string): Promise<unknown>; set(key: string, value: RecordV1): Promise<void>; remove(key: string): Promise<void> }
type Files = { readFile(path: string): Promise<Uint8Array>;
  writeFileAtomic(path: string, data: Uint8Array, options: {overwrite: false}): Promise<void>;
  rm(path: string, options: {force: true}): Promise<void> }
export type SavedPair = { profile: Resume; target?: Binding }
const b64 = (value: Uint8Array) => Buffer.from(value).toString('base64')
const bytes = (value: string) => Uint8Array.from(Buffer.from(value, 'base64'))
function path(keyId: string) {
  if (typeof keyId !== 'string' || !/^[0-9a-f]{32}$/.test(keyId)) throw Error('Invalid key reference')
  return 'amox-relay-' + keyId + '.key'
}
function binding(t?: Binding) {
  if (!t) return
  const { executionHost, installationId, botId, sessionId, home } = t
  return { executionHost, installationId, botId, sessionId, home }
}

export class PairingStore {
  private storage: Storage
  private files: Files
  private queue = Promise.resolve()
  constructor(storage: Storage, files: Files) { this.storage = storage; this.files = files }
  private serial<T>(run: () => Promise<T>) {
    const task = this.queue.then(run)
    this.queue = task.then(() => {}, () => {})
    return task
  }
  private async readKey(keyId: string) {
    const key = Uint8Array.from(await this.files.readFile(path(keyId)))
    if (key.length !== 32) throw Error('Missing key')
    return key
  }
  load() {
    return this.serial(async (): Promise<SavedPair | undefined> => {
      const entry = await this.storage.get(slot) as RecordV1 | null
      if (entry === null) return
      const key = await this.readKey(entry.keyId)
      try {
        const data = nacl.secretbox.open(bytes(entry.box), bytes(entry.nonce), key)
        if (!data) throw Error('Invalid pairing')
        const record: SavedPair = JSON.parse(Buffer.from(data).toString('utf8'))
        if (!validResume(record.profile)) throw Error('Invalid pairing')
        return record
      } finally { key.fill(0) }
    })
  }
  save(profile: Resume, target?: Binding) {
    const selected = binding(target)
    return this.serial(async () => {
      if (!validResume(profile) || profile.resume.expiresAt <= Date.now()) throw Error('Invalid pairing')
      const previous = await this.storage.get(slot) as RecordV1 | null
      const keyId = previous === null ? Buffer.from(randomBytes(16)).toString('hex') : previous.keyId
      if (previous === null) {
        const fresh = randomBytes(32)
        try { await this.files.writeFileAtomic(path(keyId), fresh, {overwrite:false}) }
        finally { fresh.fill(0) }
      }
      const key = await this.readKey(keyId)
      try {
        const nonce = randomBytes(24)
        const plain = new TextEncoder().encode(JSON.stringify({ profile, target: selected }))
        const box = nacl.secretbox(plain, nonce, key)
        await this.storage.set(slot, {keyId, nonce: b64(nonce), box: b64(box)})
      } catch (err) {
        if (previous === null) await this.files.rm(path(keyId), {force:true}).catch(() => {})
        throw err
      } finally { key.fill(0) }
    })
  }
  forget() {
    return this.serial(async () => {
      const entry = await this.storage.get(slot) as RecordV1 | null
      if (entry === null) return
      // Delete both parts independently; a failure must never be reported as success.
      const removed = await Promise.allSettled([this.storage.remove(slot),
        Promise.resolve().then(() => this.files.rm(path(entry.keyId), {force:true}))])
      if (removed.some(r => r.status === 'rejected')) throw Error('Incomplete removal')
    })
  }
}
