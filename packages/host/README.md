# Personal Agent 宿主

从仓库根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm check`。使用 Node.js `>=22.16.0 <25` 与 pnpm `10.28.2`。将 `config.example.json` 的内容写入运行数据目录中的私有 `config.json`，为各凭据替换随机值，再执行 `pnpm start serve .data 8787`。

| 字段 | 用途 |
| --- | --- |
| `workspaceId`、`ownerId` | 默认个人工作空间和所有者的 UUID。 |
| `workspaces` | 按 UUID 配置附加工作空间的连接和提供方。每个空间有独立的日志、游标、产物目录和写入者。 |
| `origin` | 浏览器同源 URL，例如 `http://127.0.0.1:8787`。 |
| `adminToken`、`sessionToken`、`csrfToken` | 分别生成随机凭据。控制请求使用 Bearer。工作台使用 `pa_session` Cookie，写入还需要 `Origin`、`X-CSRF-Token` 和 `X-Workspace-Epoch`。 |
| `staticDirectory` | 可选项。工作台静态资源目录。运行宿主可以独立于工作台构建。 |
| `packages` | 已审查的本机扩展包摘要及绝对目录映射。`pnpm start package-digest <directory>` 计算摘要。 |
| `channels` | 按连接 UUID 登记 `extensionId`、平台参与者到所有者的 `participants` 映射，以及签名接入使用的可选 `receiptToken`。 |
| `providers`、`modelConnectorId` | 按 `capability@major` 选定能力提供方。可为工作空间选择交互 Agent 使用的模型连接，宿主在工作登记时保存该选择。 |
| `credentials` | 私有 API Key 注册表。每个引用绑定工作空间、连接器和扩展。管理接口支持在原绑定上轮换密钥。 |

管理入口位于 `/runtime/v1/workspaces/{workspaceId}`。查看 `health` 后，按扩展当前版本发送 `INSTALL` 和 `ENABLE`。首次安装使用 `expectedVersion: "0"`。每个工作空间的权威线程独占 `workspaces/<workspaceId>/events.jsonl`，同步完整提交后确认请求。状态可以由日志重建。宿主在正常退出时写 `snapshot.json`，查询使用进程内的关系索引。产物保存在同一空间的 `artifacts/`。

使用 `GET /extensions?q=...` 按清单简介或 ID 检索。工作区从已启用的扩展装配工具、Skill、上下文和 UI 描述。内置 `extension-creator` 可直接用于创建与校验。需要 `ind-bridge` 时，按 IAP-SDK 发布版本准备独立声明式包，以批准摘要安装并启用，再由工作流声明固定版本。安装示例见 [Extension SDK](../../packages/extension-sdk/README.md)。

工作台继续使用对象所属工作空间的 URL。新任务使用发送时所选的工作空间。`/api/v1/inputs` 和 `/api/v1/commands` 默认使用个人空间。跨空间目标冲突时保留输入，并通过 `NEEDS_TARGET` 和 `targetIssue` 提示处理。已配置渠道的输入、游标和投递沿原连接归属。

Windows 进程扩展在加载包代码前加入 Job Object，限制 CPU、提交内存和进程数。宿主同时限制日志、IPC、工作并发和重启次数。配置文件只登记管理员审核过且保持不可变的包。Job Object 约束资源。运行不受信任的包还需要平台安全隔离，本机启动器只接受已审核包。无法建立作业边界时扩展停在 `BLOCKED`。工作器设备可经独立配对凭据领取已登记能力。

渠道扩展使用 `gateway.intake`、`gateway.dispatch`、`operation.report` 和 `work.claim`。每个连接使用单独的扩展 ID。站立授权的 `resourceScope` 使用 SDK 的 `replyResourceScope` 生成精确目标，或显式选择 `*`。外部发送动作是 `channel.send`。缺少站立授权时可对单次固定操作审批。控制面显示 `approvalId` 和 `paramsDigest`。签名接入按连接配置独立密钥，对 UTF-8 连接 UUID、换行符及请求原始字节依次计算 HMAC-SHA256，在 `X-Personal-Agent-Signature` 传入 `sha256=<hex>`。

管理端可通过 `PUT /config/credentials/{credentialRef}` 写入 `{ connectorId, extensionId, apiKey }`，通过 `GET /config/credentials` 查看绑定及状态。路径相对于工作空间管理入口。业务命令 `connector.put` 传入 `credentialRef`。通过握手的适配器用 `credential.use` 权限和有效工作领取获取密钥。每次调用重新检查连接和授权。渠道接收实例和具有 `connector.connect` 的活动 MCP 适配器可在建立所属连接时获取该连接的凭据。

从较早备份恢复时，停止原宿主并恢复同一快照的日志与产物。启动前执行 `pnpm start prepare-restored-db .data [workspaceId]`。该命令发布新变更流代次、冻结派发并保留待核对的原操作。已知旧请求可读原回执。备份中缺失的旧请求需按原身份核对。核查备份之后的平台记录再恢复派发。

## 内置 Agent

从工作台打开「模型设置」，使用当前 Host 的管理令牌读取和保存当前工作空间的模型地址、名称和 API Key。保存后重启 Host，内置 Agent 会使用该设置。新密钥写入私有配置。浏览器回显密钥是否已经配置。由设置页登记的模型连接继续通过设置页维护。

在所需工作区的私有配置中设置 `modelConnectorId` 和 `agent.model`。例如 `"agent": { "model": { "baseURL": "http://127.0.0.1:8000/v1", "name": "local-model" } }`。在同一工作空间登记模型凭据，`extensionId` 使用 `personal-agent.agent`，`connectorId` 使用 `modelConnectorId`。再用 `connector.put` 把该 `credentialRef` 绑定到模型连接。可用 `agent.system` 配置系统指令。部署已有 Agent 提供方时，可继续通过 `providers` 为 `agent.resolve@1` 和 `agent.reply@1` 选择提供方。

可选的 `agent.bash` 接收 `{ connectorId, targets }`。连接 UUID 独立于模型连接。目标是指向隔离执行范围的短名称。部署时配对同时具备 `agent.tool.bash@1` 和 `connector.<connectorId>@1` 的工作器，并登记 `bash.run` 授权或审批原操作。一个目标必须对应独立的资源范围。工作器按原操作和代次执行、记录并核对。宿主通过现有工作器协议交付脚本与状态。见 [Agent 运行合同](../../docs/specs/agent.md)。
