<div align="center">
  <img src="res/app_icon.svg" width="80" height="80" alt="小莫助手的声波图标">
  <h1>小莫助手 · rayneo-io-amox-assistant</h1>
  <p>戴着雷鸟 iO，用语音和自己的 Orca Bot 对话，在眼镜上读回复。</p>
  <p><strong>1.0 开发预览版</strong> · 国行原厂固件 · TypeScript · RayNeo rApp · <a href="LICENSE">MITNC-1.0</a></p>
  <p><a href="https://github.com/gfgghgftgffg/rayneo-io-amox-assistant/releases/download/v1.0.0/rayneo-io-amox-assistant-v1.0.0-relay.rpk"><strong>下载 v1.0.0 安装包</strong></a> · <a href="https://github.com/gfgghgftgffg/rayneo-io-amox-assistant/releases/tag/v1.0.0">发布说明与校验值</a> · <a href="docs/SOUL.md">Bot 人设示例</a></p>
</div>

> **你说**　“帮我看看昨晚的任务跑完了吗？”<br>
> **镜上**　“测试已通过，还有两个改动没提交。”<br>
> **你说**　“把改动列给我，over over。”

最后一句会发送“把改动列给我”，然后关麦。你仍然可以看回复、转动旋钮翻页。示例中的任务查询需要 Bot 本身有相应权限。

小莫助手是第三方 rApp，运行在手机的 RayNeo AI App 中，无需刷机。它把听写终稿发到已有的 Orca 会话，按收到的文字更新眼镜画面。模型、人设和工具都由你的 Bot 提供。想让回答更适合小屏，可以从 [SOUL.md 示例](docs/SOUL.md) 开始。

> [!IMPORTANT]
> 当前构建为 **`1.0.0+11`**，使用开发签名。请先从手机 Park → 我的 → 打开。**退出后能否单靠眼镜再次启动，尚未验证通过**。“记住配对”只负责应用启动后的重连。锁屏、蜂窝网络和不同固件的实测范围见[验证表](docs/VALIDATION.md)。

## 直接安装

1. 下载上方的 **Relay 安装包（.rpk）**，不要下载 GitHub 自动生成的 Source code。预编译包只允许连接 `edge.relay.orca.dev`，不含配对信息。
2. 按[雷鸟开发指南](https://open.rayneo.cn/portal/guide/index.html#debug)开启开发者模式，在手机 DevTool 导入 RPK，从 Park → 我的打开小莫助手。
3. 在电脑 Orca 中打开 Bot 主会话，生成 [Relay 手机配对码](https://orca.dev/docs/mobile#pairing)。先点“仅查看配对主机名（不连接）”确认主机名；若不同或使用局域网直连，请按下方[源码构建步骤](#从源码开始)打包。
4. 点“扫码配对”，扫描有效邀请，选择电脑和会话。可选的 [SOUL.md](docs/SOUL.md) 用于配置 Orca Bot，不用导入眼镜，也不会自动修改现有 Bot。

## 日常使用

| 想做什么 | 操作 |
| --- | --- |
| 开始说话 | 首次进入时，等会话就绪、镜上显示“正在听”。不用每句话都按键。 |
| 想一想再接着说 | 默认等识别分段结束后 1.5 秒再发。期间识别到续句会合并，手机可调 0.4–4 秒。 |
| 在回答中插话 | 直接说下一句。消息追加到同一会话，不保证取消正在执行的任务。 |
| 结束收音 | 说“over over”，或按下旋钮选择“关麦”。再次开麦用旋钮或手机。 |
| 等回复后再追问 | 等待和流式回复期间暂停关麦计时。回复结束后默认再等 15 秒，可调 5–300 秒。 |
| 切换助手 | 手机 → 选择电脑和 Bot → 点电脑筛选 → 选择会话。切换后手动开麦。 |

眼镜只显示文字，不朗读、不做后台推送。断句依据雷鸟识别事件，不能精确测量实际停嘴时间。手机显示断句和关麦倒计时；调整听写设置后请重新开麦。

## 从源码开始

准备一副已连接 RayNeo AI App 的雷鸟 iO、可用的开发者模式，以及一台运行 [Orca](https://orca.dev/docs/install) 的电脑。先在 Orca 打开目标 Bot 的主会话。使用官方 Relay 外出连接时，入口电脑须在线、已登录且可使用 Relay，**无需把桌面管理端口开放到公网**。

开发基线为 Windows、Orca 1.4.312 和 `@rayneo/rapp-pack@1.0.0`。建议使用 Node.js 22.18+ 的 22.x 或 Node.js 24.11+。在仓库根目录执行：

```sh
npm ci
npm run validate
```

### 1. 确认连接主机

雷鸟要求在打包时列出允许访问的主机。源码默认构建不内置主机地址，预编译 Relay 包则单独指定主机。已确认自己的 Relay Cell 主机名或直连 IPv4，可以直接跳到第 2 步。

```sh
npm run build
npm run verify
```

按[雷鸟开发指南](https://open.rayneo.cn/portal/guide/index.html#debug)在手机 DevTool 导入 `build/rayneo-io-amox-assistant.rpk`。打开小莫助手，点 **仅查看配对主机名（不连接）**，扫描自己电脑上的 [Orca 手机配对码](https://orca.dev/docs/mobile#pairing)。这个包只用于查看主机名，不能连接 Orca。

### 2. 构建能连接的安装包

把下面的 `relay.example.com` 换成上一步核对过的主机名。只填小写域名或 IPv4，不带协议、端口、路径或配对码。

```sh
npm run build:host -- relay.example.com
```

命令会生成并验签 **`build/rayneo-io-amox-assistant-host.rpk`**。主机配置只写入本地构建副本，不改仓库清单。导入这个包后，使用新的有效邀请点 **扫码配对**，选择电脑、Bot 和会话。

### 3. 下次打开时接着聊

默认是临时配对。使用 Relay 且成功换票后，可在自己的手机上点 **信任本机，记住配对并自动连接**，看到“已记住配对”再退出。重启时如果无法确认原电脑和会话，会要求重新选择，不会改发给同名 Bot。

只需配对一台入口电脑。它已连接且允许转发的其他电脑也可以出现在列表里，不用逐台扫码。详见 [Orca 连接说明](docs/ORCA.md)。

## 隐私与权限

> [!WARNING]
> 识别终稿会自动发送。选择一个 Bot 并不意味着桌面授权只限于它。建议使用专用 Bot，并在工具端强制审批删除、付款、对外发送等操作。人设提示词不能替代权限控制。

- **麦克风**只使用眼镜音源，**相机**用于手机扫码，**网络**用于连接核准的 Orca 主机。语音由雷鸟官方识别服务处理，不保证完全离线。
- Relay 连接使用 WSS 和 Orca E2EE V2。加密范围是客户端到配对电脑，不覆盖语音识别、模型服务或 Bot 调用的工具。
- 启用自动连接会在本机加密保存配对凭据，密钥也在应用私有空间，保护能力不等同于系统钥匙串。手机丢失或不再使用时，请在 **Orca 桌面端撤销设备授权**。仅在手机解绑不会撤销桌面授权。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| `[HOST]` 或无法连接 | 检查是否误装了查看主机名的包。若 Relay Cell 改变，重新核对主机名并打包。 |
| 看不到另一台电脑或新 Bot | 检查入口电脑是否能访问远端、Bot 是否暂停，先打开主会话，再点“刷新电脑和 Bot 列表”。 |
| 显示“发送结果未知” | 先在 Orca 原会话核对。客户端不会自动重发，避免重复执行。 |
| “快捷入口未准备好” | 先从手机 Park 打开。开发导入包的镜端快捷入口仍待确认。 |

## 开发与验证

`npm run validate` 检查打包依赖、TypeScript、权限声明并运行内存模拟测试，不需要真实配对码。测试不代替真机验收。请勿在 Issue 中上传配对码、凭据、个人构建包或含私人对话的截图。

本项目原创部分采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)，允许未被排除的用户商用，但不向 Anthropic 等协议列明的主体授权。第三方代码仍适用[各自的许可](res/third-party-notices.txt)。

[交互与架构设计](docs/DESIGN.md) · [Orca 协议与连接](docs/ORCA.md) · [真机验证表](docs/VALIDATION.md) · [第三方声明](res/third-party-notices.txt)
