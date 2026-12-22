import { sameTarget, type Target } from '../contracts.ts'
import { PairingError } from './diagnostics.ts'
import type { Rpc } from './rpc.ts'

type Bot = { id: string; name: string; paused: boolean }
type Chat = { origin: string; title: string; chatId: string; liveSessionId?: string; closed: boolean;
  person?: unknown; homeOf?: string; unseen?: boolean; run?: unknown }
type Host = { hostId: string; label: string; relay: string; installationId?: string;
  stoppedOnDesktop?: boolean; unavailableOnDesktop?: boolean; wsl?: {idle?: boolean} }
type Status = { capabilities: string[]; hostDescriptor?: {installationId?: string} }
const desktopRelay = 'mobile.desktop-relay.v1'

function supported(caps: string[]) {
  return caps.includes('bots.mobile.v1') && caps.includes('agent-session.structured.v1')
}
export async function status(rpc: Rpc, executionHost?: string) {
  const info = await rpc.request<Status>('status.get', {}, 'STATUS', executionHost)
  if (!Array.isArray(info?.capabilities) || (!supported(info.capabilities) &&
      (executionHost || !info.capabilities.includes(desktopRelay)))) throw new PairingError('CAPS')
  return info
}
function reachable(h: Host) {
  if (h?.relay !== 'ready' || h.stoppedOnDesktop || h.unavailableOnDesktop || h.wsl?.idle ||
      typeof h.label !== 'string' || typeof h.hostId !== 'string' || h.hostId.length > 1024 ||
      !/^runtime:[^|\s]+$/.test(h.hostId) || (h.installationId != null && typeof h.installationId !== 'string')) return false
  try {
    const suffix = decodeURIComponent(h.hostId.slice(8))
    return !!suffix.trim() && !/[\x00-\x1f\x7f]/.test(suffix)
  } catch { return false }
}

// Only the paired desktop resolves executionHost. Never dial a listed server directly.
export function directory(rpc: Rpc, desktop: Status) {
  let note = ''
  async function servers() {
    const {hosts} = await rpc.request<{hosts: Host[]}>('mobileRelay.hosts.list', undefined, 'BOTS')
    if (!Array.isArray(hosts)) throw new PairingError('BOTS')
    const counts = new Map<string, number>()
    for (const h of hosts) if (h?.hostId) counts.set(h.hostId, (counts.get(h.hostId) ?? 0) + 1)
    const ready = hosts.filter(h => reachable(h) && counts.get(h.hostId) === 1)
    return { ready, total: hosts.length }
  }
  async function computer(host?: Host) {
    const executionHost = host?.hostId
    const info = host ? await status(rpc, executionHost) : desktop
    const installationId = info.hostDescriptor?.installationId ?? host?.installationId
    if (host?.installationId && installationId !== host.installationId) throw new PairingError('BIND')
    if (!supported(info.capabilities)) throw new PairingError('CAPS')
    const route = { executionHost, installationId }
    const list = await rpc.request<{ botsEnabled: boolean; bots: Bot[] }>('bots.list', {}, 'BOTS', executionHost)
    if (list.botsEnabled !== true) throw new PairingError('DISABLED')
    const bots = list.bots.filter(b => b.paused === false && typeof b.id === 'string' && b.id && typeof b.name === 'string')
    async function chats(bot: Bot): Promise<Target[]> {
      const tree = await rpc.request<{ chats: Chat[] }>('bots.chatTree', { botId: bot.id }, 'CHATS', executionHost)
      return tree.chats.filter(c => c.closed === false && !c.unseen && !c.run && !c.homeOf && !c.person &&
        (c.origin === 'home' || c.origin === 'side') && typeof c.chatId === 'string' && c.chatId &&
        typeof c.title === 'string' && (c.liveSessionId == null || typeof c.liveSessionId === 'string'))
        .map(c => ({ ...route, botId: bot.id, botName: bot.name, sessionId: c.liveSessionId || c.chatId,
          title: c.title || (c.origin === 'home' ? '主会话' : '其他会话'), home: c.origin === 'home' }))
    }
    return {bots, chats, capabilities: info.capabilities}
  }
  async function read(host?: Host) {
    const { bots, chats } = await computer(host)
    const rows: Target[] = []
    for (const bot of bots) rows.push(...await chats(bot))
    if (new Set(rows.map(t => t.sessionId)).size !== rows.length) throw new PairingError('BIND')
    return rows.sort((a, b) => Number(b.home) - Number(a.home))
  }
  return {
    directoryNote: () => note,
    async writableTargets() {
      if (!desktop.capabilities.includes(desktopRelay)) {
        note = '此版本的 Orca 只提供配对电脑，请检查桌面更新。'
        return read()
      }
      const [local, inventory] = await Promise.allSettled([read(), servers()])
      const hosts = inventory.status === 'fulfilled' ? inventory.value.ready : []
      const remote = await Promise.allSettled(hosts.map(h => read(h)))
      const result = local.status === 'fulfilled' ? local.value : []
      let empty = 0
      let unavailable = inventory.status === 'fulfilled' ? inventory.value.total - hosts.length : 0
      remote.forEach((entry, i) => {
        if (entry.status === 'rejected') { unavailable++; return }
        if (!entry.value.length) empty++
        const label = hosts[i].label.trim().slice(0, 80) || '远程电脑'
        for (const target of entry.value) result.push({...target, hostLabel: '远程 ' + (i + 1) + ' · ' + label})
      })
      note = [local.status === 'rejected' ? '配对电脑的 Bot 暂不可读' : '',
        inventory.status === 'rejected' ? '远程电脑列表读取失败，请刷新' :
        unavailable ? unavailable + ' 台远程电脑暂不可用' : !hosts.length ? 'Orca 未列出远程电脑' : '',
        empty ? empty + ' 台远程电脑没有可选会话' : '']
        .filter(Boolean).join(' · ')
      return result
    },
    async verify(target: Target) {
      const id = target.executionHost
      const host = id ? (await servers()).ready.find(h => h.hostId === id) : undefined
      if (id && !host) throw new PairingError('BIND')
      const { bots, chats, capabilities } = await computer(host)
      const bot = bots.find(b => b.id === target.botId)
      if (!bot || !(await chats(bot)).some(t => sameTarget(t, target))) throw new PairingError('BIND')
      return capabilities
    }
  }
}
