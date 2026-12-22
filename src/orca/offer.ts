// Strict subset of Orca v1.4.312 mobile pairing offers. Parsing never authorizes a host.
export type Offer = {
  v: 2; endpoint: string; publicKeyB64: string; deviceToken: string; scope?: 'mobile'
  pairedDeviceId?: string
  relay?: { v: 1; directorUrl: string; cellUrl: string; assignmentEpoch: number;
    inviteExpiresAt: number; inviteToken: string; relayHostId: string; e2eeFraming: 2 }
}

export type RelayAddress = Omit<NonNullable<Offer['relay']>, 'inviteToken' | 'inviteExpiresAt'>
export type Resume = { publicKeyB64: string; deviceToken: string; pairedDeviceId: string; relay: RelayAddress;
  resume: { token: string; version: number; expiresAt: number } }
export type ConnectionInput = Offer | Resume

export function validResume(input: Resume) {
  try {
    const { publicKeyB64, deviceToken, pairedDeviceId, relay, resume } = input
    return typeof publicKeyB64 === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(publicKeyB64) &&
      Buffer.from(publicKeyB64, 'base64').toString('base64') === publicKeyB64 &&
      typeof deviceToken === 'string' && /^[a-f0-9]{48}$/.test(deviceToken) &&
      typeof pairedDeviceId === 'string' && !!pairedDeviceId && pairedDeviceId.length <= 128 &&
      relay.v === 1 && relay.e2eeFraming === 2 && origin(relay.cellUrl) && origin(relay.directorUrl) &&
      Number.isSafeInteger(relay.assignmentEpoch) && relay.assignmentEpoch >= 0 &&
      typeof relay.relayHostId === 'string' && /^[\w-]{16}$/.test(relay.relayHostId) &&
      typeof resume.token === 'string' && /^[\w-]{43}$/.test(resume.token) &&
      Number.isSafeInteger(resume.version) && resume.version > 0 && Number.isSafeInteger(resume.expiresAt)
  } catch { return false }
}

function origin(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) return false
  const url = new URL(value)
  return url.protocol === 'https:' && url.origin === value
}

// Inspection never opens a connection, exchanges a ticket or displays the original QR.
export function describePairingHost(input: string): string {
  const offer = parseOffer(input)
  if (!offer) return '无效或过期，请使用新的 Orca 手机配对码。'
  const host = new URL(offer.relay?.cellUrl ?? offer.endpoint).hostname
  if (!/^[a-z0-9.-]{1,253}$/.test(host)) return '此主机格式不受雷鸟白名单支持。'
  return (offer.relay ? 'Relay Cell 主机：' : '直连主机：') + host
}

export function parseOffer(input: string, now = Date.now()): Offer | undefined {
  try {
    if (input.length > 132096) return
    const code = input.replace(/^orca:\/\/pair\/?(?:\?code=|#)/i, '')
    if (!/^[A-Za-z0-9_-]+$/.test(code) || code.length > 131072) return
    const bytes = Buffer.from(code.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    if (bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== code) return
    const offer: Offer = JSON.parse(bytes.toString('utf8'))
    const { v, scope, deviceToken, endpoint, publicKeyB64, pairedDeviceId, relay } = offer
    if (v !== 2 || (scope !== undefined && scope !== 'mobile') ||
        typeof deviceToken !== 'string' || !deviceToken || deviceToken.length > 65536 ||
        typeof endpoint !== 'string' || !endpoint || endpoint.length > 16384 ||
        (pairedDeviceId !== undefined && (typeof pairedDeviceId !== 'string' || !pairedDeviceId || pairedDeviceId.length > 128)) ||
        typeof publicKeyB64 !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(publicKeyB64) ||
        Buffer.from(publicKeyB64, 'base64').toString('base64') !== publicKeyB64) return
    if (relay !== undefined) {
      if (relay.v !== 1 || relay.e2eeFraming !== 2 || !origin(relay.cellUrl) || !origin(relay.directorUrl) ||
          !Number.isSafeInteger(relay.assignmentEpoch) || relay.assignmentEpoch < 0 ||
          !Number.isSafeInteger(relay.inviteExpiresAt) || relay.inviteExpiresAt <= now || relay.inviteExpiresAt > now + 630000 ||
          typeof relay.inviteToken !== 'string' || !/^[\w-]{43}$/.test(relay.inviteToken) ||
          typeof relay.relayHostId !== 'string' || !/^[\w-]{16}$/.test(relay.relayHostId)) return
    } else {
      const url = new URL(endpoint)
      if (!['ws:', 'wss:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) return
    }
    return { v, scope, endpoint, deviceToken, pairedDeviceId, publicKeyB64, relay }
  } catch { return }
}
