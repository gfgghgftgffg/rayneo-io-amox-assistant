// Only locally authored messages and bounded numeric close codes may reach UI.
// Never surface native exceptions, URLs, server reasons, envelopes or QR fields.
const steps = {
  HOST: '当前包未包含此主机 · 请仅查看配对主机名',
  INIT: '配对初始化失败',
  RANDOM: '宿主安全随机源不可用',
  ID: '邀请主机标识不匹配',
  SOCKET: '网络连接未建立 · 检查网络与宿主权限',
  RELAY: '中转握手未完成',
  REFUSED: '中转拒绝连接 · 核对电脑在线状态并刷新配对码',
  HELLO: '中转回复格式或有效期不符',
  DESKTOP: '桌面安全握手未完成',
  AUTH: '桌面授权未确认',
  STATUS: '无法读取桌面状态',
  CAPS: '主机未声明所需会话能力 · 核对 Orca 版本',
  INSTALL: '设备注册失败',
  CONFIRM: '设备注册回执未确认',
  TICKET: '配对票据交换未确认',
  RESUME: '重新连接验证失败',
  EXPIRED: '配对已过期 · 请解除本机配对后重新扫码',
  BOTS: '无法读取助手列表',
  DISABLED: '主机未启用 Bot',
  CHATS: '无法读取助手会话',
  BIND: '助手或会话已变更 · 请在电脑核对',
  HOLD: '桌面无法挂载会话 · 请先在电脑打开该对话',
  NEG: '桌面未确认客户端会话能力',
  CLIENT: '客户端缺少此助手需要的会话能力',
  SERVICE: '桌面会话服务未启用',
  UNSUPPORTED: '桌面不支持该会话 · 请核对 Orca 和助手版本',
  JOURNAL: '桌面无法读取会话记录',
  CONFLICT: '会话归属已变更 · 请在电脑核对',
  BUSY: '桌面忙或正在恢复会话 · 请稍后重选',
  SIZE: '会话数据超过单次传输上限',
  METHOD: '桌面未提供此订阅接口',
  IDENTITY: '桌面要求确认设备身份',
  RUNTIME: '桌面处理订阅时出错',
  RPC: '桌面拒绝订阅 · 未识别的错误码',
  FRAME: '会话流返回未识别的错误',
  SUB: '订阅失败 · 请重选会话',
  PARAM: '桌面不支持订阅参数',
  ATTACH: '请先在电脑打开该对话，再重新选择',
  DENIED: '桌面拒绝访问此会话 · 请核对设备权限',
  SEND: '投递回执不可用',
  SYNC: '会话数据已变更 · 请重选会话',
  EPOCH: '会话记录已更换 · 请重选会话',
  CHECKPOINT: '无法同步会话快照 · 请重选会话',
  BATCH: '会话增量异常 · 请重选会话',
  STREAM: '会话流结束 · 请重选会话',
  LINK: '连接已断开 · 请重新连接',
} as const
export type PairingStep = keyof typeof steps
export type FailureKind = 'timeout' | 'closed' | 'error' | 'invalid' | 'refused'
const kinds = {timeout:'超时', closed:'已断开', error:'连接错误', invalid:'响应无效', refused:'请求被拒'}

export class PairingError extends Error {
  readonly step: PairingStep
  readonly kind?: FailureKind
  readonly code?: number
  constructor(step: PairingStep, kind?: FailureKind, code?: number) {
    super(step)
    this.step = step
    this.kind = kind
    if (typeof code === 'number' && Number.isInteger(code) && code >= 1000 && code <= 4999) this.code = code
  }
}
export function explainPairing(error: unknown, fallback: PairingStep, relay: boolean): string {
  const failure = error instanceof PairingError ? error : new PairingError(fallback)
  const detail = failure.kind ? ' · ' + kinds[failure.kind] : ''
  const code = failure.code === undefined ? '' : ' ' + failure.code
  return (relay ? 'Relay' : '直连') + ' [' + failure.step + code + '] ' + steps[failure.step] + detail
}
