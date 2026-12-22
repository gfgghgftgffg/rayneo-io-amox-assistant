# 小莫助手 · Orca 移动端连接

1.0 开发预览版支持 Orca 手机配对、Relay 恢复及已有会话选择。配置步骤见[首次配置与打包](#首次配置与打包)，实机验收进展见[验证表](VALIDATION.md)。

<details>
<summary>连接功能的早期测试记录</summary>

据用户真机反馈，+3 通过 Relay 扫码后可列出 Bot 和主会话，点选后提示断开。+4 确认订阅收到拒绝（[SUB]），具体原因和该 Bot 使用的 Agent 未知。+5 用户反馈选择后显示「已连接 · 未开麦」，已进入订阅快照就绪分支。+6 用户已可见旧对话，但语音提交报发送失败。+7 修正操作编号格式；用户后续反馈目前使用正常；+8 仍需真机复测回执和回复后计时。 `src/orca/index.ts` 的 `createPort()` 使用真实 WebSocket；+9 新增跨电脑选择、可信手机自选保存及同 Cell 冷启动恢复，已做合成协议及编译包模拟验证，尚未真机验证。没有有效邀请或已确认的配对时不模拟上线。G1、G4、G5、G7 均不能据此判通过。

</details>

## 一个配对入口，多台执行电脑

1. 在手机上扫入口电脑的 Orca 手机配对码。旧版没有保存凭据，升级后需再配一次。在「选择电脑和 Bot」点电脑筛选，再点主会话或其他已有会话。只列有可选会话的电脑；新 Bot 先在桌面打开主会话，再刷新。只在选中的电脑订阅、发言；切换会关麦。
2. 就绪后可选「信任本机，记住配对并自动连接」。看到「已记住配对」再退出。下一次启动验证入口和上次选择，只有精确匹配并拿到快照才就绪；目标不可用、远端无稳定安装 ID 或会话变化时手选，不按名字猜测。正常断线可点「重新连接」，不重发消息、不自动重开麦。启动后的首次镜端可见仍按 Q16 开麦。
3. 入口电脑必须在线，另一台电脑需已在该 Orca 中连接且可转发；这不是多份独立二维码的配对库。入口声明 `mobile.desktop-relay.v1` 后读 `mobileRelay.hosts.list`，仅请求 ready 且非待机、未停用的 runtime；用顶层 `executionHost` 路由状态、Bot、会话、订阅、释放、提交和回执查询。重新核对安装 ID、Bot 和会话，不退回本机。参照 Orca 1.4.312 的 `mobile/src/bots/bot-link-host-reads.ts`、`execution-host-scoped-rpc-client.ts` 和 `runtime-rpc-mobile-method-routing.ts`。

## 官方 Relay 域名

[Orca 官方防火墙说明](https://orca.dev/docs/mobile#firewalls-and-orca-relay)公开的是域名规则，不是完整的固定 Cell 清单：`login.onorca.dev`、`auth.onorca.dev` 用于登录和授权，`relay.onorca.dev` 是调度入口，`*.relay.onorca.dev` 是区域 Cell。官方点名 `c1.relay.onorca.dev`、`c27.relay.onorca.dev` 作为例子，并明确分配可能变化；不能推定编号连续、只有这两个或止于 27。[官方架构说明](https://github.com/stablyai/orca/blob/v1.4.312/cloud/README.md)区分调度与承载连接的服务。

小莫助手的现有 Relay 路径直接使用已核准的邀请中 `relay.cellUrl` 的主机，不需要把官方客户端登录域名一并加入。雷鸟 SDK 1.0.0 的 `docs/zh/network/index.md` 明确仅支持精确主机。即使只连一台主机，若分配迁移到未列入包的 Cell 仍须重新打包；只增加远端工作设备而 Bot 主机与 Cell 不变时无须调整。

## 首次配置与打包

1. 首次导入 `build/rayneo-io-amox-assistant.rpk`（开发签名，无白名单）。在手机的小莫助手中点「仅查看配对主机名（不连接）」，扫描自己 Orca 的有效手机配对码。只在本地解析，不提交邀请、不发起连接。记录并核准显示的 Relay Cell 主机名或直连 IPv4；不要分享任何配对材料。
2. 在项目根目录执行 `npm run build:host -- <主机名>`，替换占位符及尖括号。多个已核准主机用空格分隔。脚本在 .local 临时构建目录写入精确白名单，不改源清单；输出 build/rayneo-io-amox-assistant-host.rpk 并自动验证签名。如果新主机不在包内白名单中，才需要更新白名单并重新打包。
3. 导入含白名单的包，使用新的邀请点「扫码配对」，选择测试 Bot 的主会话。选定并就绪后若镜端可见将自动开麦。关麦后手动恢复。此流程仍待真机验证，未验证前不要用敏感内容。

## 真机前置条件

1. 雷鸟 `@rayneo/rapp-pack@1.0.0` 的 `docs/zh/guide/project-structure.md`、`docs/zh/network/websocket.md` 要求在 `manifest.json` 的 `networkHosts` **逐个列出**小写 DNS 名或四段 IPv4，不接收 URL、端口、通配符或 IPv6。未配置匹配项的包不能访问对应主机。需要在可信设备上由用户确认仅主机名，再配置、重建和重新导入；不要分享二维码、整条链接、密钥、设备令牌或对话内容。
2. Relay 邀请只连接 `relay.cellUrl` 的主机；无 Relay 的直连邀请用 `endpoint` 的主机。前者失败不静默切换到 LAN。官方 [登录与 Director 默认配置](https://github.com/stablyai/orca/blob/v1.4.312/src/main/orca-profiles/cloud-auth/profile-cloud-auth-config.ts) 的 `relay.onorca.dev` 是 Director，不能推定它就是 Cell。[Relay Edge 配置](https://github.com/stablyai/orca/blob/v1.4.312/cloud/apps/relay-edge/wrangler.jsonc) 明确生产部署主机名在非公开配置中。本模块不添加猜测域名，不请求任意主机，不能靠扫码改包内白名单。若 Cell 迁移，请重新核准白名单及新邀请。
3. 只扫自己的 Windows Orca **手机配对**邀请。先核对桌面授权范围。配对可能授予超出某一个 Bot 的权限；本地筛选不是服务器隔离。如范围不合适，请暂停。只用禁用真实外发、支付、删除等操作的测试 Bot。需要桌面保持在线，使用 Relay 时登录且有权益。
4. 不保存二维码、原始邀请、对话和音频，不将授权材料写入日志或 Git。默认临时连接。临时连接也会在桌面注册设备，Relay 还会安装恢复凭据。失败、退出或本地解绑都不能撤销桌面授权，尤其是安装成功但后续回执丢失时；请在 Orca 撤销对应设备。+9 只对已成功换票并重新确认的 Relay 配对提供显式保存。RayNeo SDK 1.0.0 未提供可核实的系统凭据库。用 TweetNaCl secretbox 加密，随机密钥放在手机应用私有文件，随机 nonce 和密文放在当前用户的 storage；单独读取其中一处不能恢复，但复制完整应用数据可能获得超过一个 Bot 的授权。不要在共享手机启用。解除本机配对会删除这两部分；不等于服务端撤销。尚不支持崩溃中断后的注册恢复。

## 已接入的协议范围

对照 [Orca v1.4.312](https://github.com/stablyai/orca/tree/9e391d93703592dabfb638e4a057bd48c2c52d3e) 的公开移动端源码。以下文件路径相对该版本，不代表第三方 rApp 得到官方兼容保证。

- `src/orca/offer.ts`：`orca://pair?code=…`、片段或原始无填充 base64url，仅读取 v2 手机邀请。拒绝 runtime、错误公钥格式、过期或超期 Relay、非规范 HTTPS origin。参考 `mobile/src/pairing/pairing.ts`、`src/shared/remote-runtime/pairing/mobile-relay-pairing-offer.ts`。打开 Relay 前按 `src/main/runtime/mobile-cloud-relay/director/relay-http-client.ts` 核对公钥与 relayHostId。
- `rpc.ts`：直连 ws/wss 或 Relay `wss://<cell>/v1/connect/<relayHostId>`。SDK WebSocket 无自定义 Upgrade 请求头，使用官方 `relay-e2ee-link.ts` 的 `relay-auth` 首帧和 `relay-hello` 流程；若服务端要求头认证则失败。两条路径均只接受 V2，核对主机公钥、握手上下文、transcript 回显、方向与帧计数器。没有安全随机源时不连接。仅支持文本帧，不协商压缩、二进制 RPC、旧版握手或额外密码套件。
- `mobile.ts`：`status.get` 核对 `bots.mobile.v1` 与 `agent-session.structured.v1`；Relay 走 `pairing.provisionRelay` → `pairing.getEndpoints` 检查 committed，主机声明 ticket-exchange 时经 `pairing.exchangeTicket` 换票，再用新连接验证，Relay 还要核对 resume 确认。参考 `mobile/src/pairing/pre-profile-pairing-coordinator.ts`、`pairing-ticket-exchange.ts`、`mobile-relay-pairing-recovery.ts`。+9 重启只使用已换票的设备授权及 Relay 当前恢复凭据，验证固定公钥、主机白名单、Cell、Director、分配版本、恢复版本和有效期，重新发起带新 resumeConfirmReqId 的确认，不复用邀请码、不重做安装或换票。过期或撤权需重新配对；短时离线保留本机记录。不处理 Director 迁移、grace 和设备私钥注册；要求当前凭据、稳定分配、可用的 token 认证，否则关闭。
- `bots.list` + `bots.chatTree` 读取未暂停 Bot 的既有 Home 和 side 会话，Home 优先，显式选择；跳过其他人、外部来源、未打开的主动线程和自动化。使用 `liveSessionId || chatId`，订阅前与提交前再次按 Bot、会话和 Home 标志核对。不会调用可能创建会话的 `bots.chat.open`。参考 `mobile/src/bots/host-bots-operations.ts`、`use-phone-bot-chat-tree.ts`、`src/shared/bots/bot-chat-tree.ts`。启动时需读取各 Bot 的树，数据仅用于选择。未发现无副作用的逐会话写权限试发；有能力、可见且可选、订阅拿到有效 fence 才上报 ready，最终可写性仍由服务端判定，不用探测消息验证权限。
- 最终连接用 `runtime.clientCapabilities.update` 确认结构化会话能力。Orca 1.4.312 的 `src/main/runtime/rpc/methods/structured-sessions/structured-agent-session-policy.ts` 对 Pi 额外检查 registered-agents 和 pi-dialogs。+5 支持主会话提问和审批的只读提示：收到 pending 时停麦，用户在 Orca 处理后手动开麦；不提交审批、选项或工具内容。按 `rpc/responses/rpc-response.ts` 解析 `error.data.refusal`，仅显示本地映射的原因，不输出服务端原文。
- 旧主机需要时先尝试 hold，切换时释放。按请求 ID 处理订阅，即使后续帧不带 streaming 标志也保留订阅。ready 只表示注册，不能开麦；拿到有效快照才就绪。只有尚未注册且明确返回 invalid_argument 时，去掉可选显示参数重试一次，不重发消息。
- `journal.ts`：`agentSession.subscribe` 的首个 snapshot 同时作为有界历史，后续按 `epoch`、`sequence`、`itemId`、`revision` 接受 batch 绝对行，取可显示的文字块。若主机声明支持则请求 `liveTextViewer`；不声称支持增量补丁编码，不按字符模拟流式。只显示已选会话、非子代理的用户及助手正文，不执行工具、审批或历史指令。相同会话其他端的普通对话可见，不能证明其因果上来自镜端；不把它当作提交回执。同会话同 epoch 下，符合顺序的增量可推进运行编号（fence），删除记录撤回对应行；有效的新快照不重复启动听写。会话或 epoch 变化、订阅拒绝或会话帧无法解析时清空当前会话、关麦并返回选择页，底层连接仍可用时不重新扫码。`[ATTACH]` 提示先在电脑打开该对话，`[SUB]` 表示订阅失败，`[SYNC]` 表示会话数据异常，`[LINK]` 表示连接已关闭。无跨重连历史游标，重配后从新快照开始。参考 `src/shared/agent-session/agent-session-wire.ts` 及 `journal/agent-session-journal-types.ts`。
- `agentSession.send` 使用原文、运行时 fence、操作 ID 和官方规范化 SHA-256 指纹。+7 每次提交生成 13 位毫秒时间戳、连字符和 32 位小写十六进制随机字符组成的编号；本地轮次只作去重键。Orca 1.4.312 `agent-session-host-authority.ts` 的 `parseAgentSessionOperationTimestamp` 离线验证：旧格式失败，新生成的 100 个全部通过。pending 可由同一订阅、同一编号和 fence 的终态提交记录确认；文本回显不作送达证明。+8 对支持 `agent-session.send-recorded.v1` 的主机，回执延迟时最多只读查询一次 `agentSession.sendRecorded`；true 也可能是拒绝记录，不作为发送成功，更不重试发送。仅接受匹配提交标识的 accepted 或 waiting 作为已发送或排队，投递不明不补发。断线、超时、结果歧义不表示执行成功。当前没有足够证据安全区分可中断的普通回答与执行期工具，也未协商 provider 专用 Steer，故按 Q17 同会话普通追加；不发 cancel、不声称已打断。参考 `mobile/src/session/native-chat/agent-session/mobile-structured-agent-session-send.ts`、`src/shared/agent-session/lifecycle/operations/structured-agent-session-mutation.ts`。

## 验证与下一步

```sh
node src/orca/prepare-nacl.mjs --check
node --test test/orca.test.mjs
npm run check
```

单测用合成密钥和内存双向传输，包括官方 V2 固定向量、独立生成的模拟主机密钥、Relay 安装与 resume、直连、拒绝错误主机/回显/未提交安装、关闭竞态、真实帧行修订、旧流、工具、回执丢失和 Home 变更。它不验证真实服务端接受这些请求、宿主支持 BigInt/WebSocket/随机数或已配置域名。

获得用户批准及精确白名单后按 [VALIDATION.md](VALIDATION.md) 分开测：

1. G4 先在同网用单独的直连邀请，检查可选项是否对得上已存在的测试会话、只读订阅是否可达、旧会话晚到数据是否被隔离。核对权限后，经用户同意才发无害文本，桌面核对仅一条；换 Home、撤权和断网时不能自动重发。
2. G5 换新 Relay 邀请，手机关闭 Wi-Fi 仅用蜂窝网络，复测相同场景。分别记录白名单、握手、安装确认、换票/恢复、订阅和投递哪个阶段未通过；不记录正文、原始报错或凭据。若服务端拒绝无头握手、Cell 变更或 SDK 运行时不兼容，保持离线，向官方确认支持方式；不使用私有中转或降级方案。
3. G7 对照桌面起止时间，确认多次同一 ID 的更新出现在回答结束前，长工具期插话走同会话普通追加，延迟审批及授权拒绝不产生虚假成功。另测手机锁屏、镜端隐藏、桌面撤销后的实际收音状态。最后在 Orca 撤销测试设备。

## 来源和许可

`src/orca/upstream/` 的五个 V2 TS 文件取自 [Orca 官方 E2EE 目录](https://github.com/stablyai/orca/tree/v1.4.312/src/shared/remote-runtime/e2ee)，保留 [Lovecast MIT 许可](../src/orca/upstream/LICENSE)。适配相对导入后缀、可擦除构造器、Buffer 编码与 ESM 入口，未另写密码算法。测试固定向量见同目录 `mobile-e2ee-v2-fixtures.ts`。`tweetnacl@1.0.3` 为公有领域；SDK 拒绝 CJS，所以 `prepare-nacl.mjs` 检查锁定源码 SHA-256 后仅替换模块包装、移除自动探测 Node PRNG，保留算法正文；使用宿主 `crypto.getRandomValues` 直接生成随机输入。`@noble/hashes@1.8.0` 提供官方实现使用的 SHA-256 和 HKDF，MIT（Paul Miller）。分发时需附带相应许可。未复用 R-Orac 代码，未以其 LAN 经验作为 Relay 证据。
