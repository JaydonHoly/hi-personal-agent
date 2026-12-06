# Personal Agent API 合同

本文件定义宿主提供的外部传输合同。工作空间内的业务路径相对于 `/api/v1/workspaces/{workspaceId}`。浏览器工作台从宿主直接使用 API 和 SSE。可选外部渠道网关通过[统一扩展协议](extensions.md)接入同一受理和变更流。宿主也提供健康和扩展管理入口。数据归属见[架构](../architecture.md)，前置条件见[状态机](state-machines.md)。

业务 SDK 的公开接口独立于工作区 API。已有 MCP 服务通过[独立 SDK 与 MCP 接入合同](sdk.md)接入。外部作业身份和回执由 MCP 连接器映射到本 API 的操作与任务状态。

## 通用约定

| 项目 | 约定 |
| --- | --- |
| 身份 | 浏览器使用同源登录会话。写请求校验来源与会话的 CSRF 凭据。工作器用绑定设备身份的凭据。来源推送按连接器签名配置验签。工作区、角色及权限从已验证主体求得。 |
| 数据 | JSON UTF-8。ID 为 UUID。版本和序号按非负十进制字符串传输。工作区游标使用代次和序号，列表游标为不透明字符串。绝对时间以 `Z` 结尾的 RFC 3339 格式发送。写请求使用已声明的字段和枚举。 |
| 命令幂等 | 业务写请求携带 `commandId`。消息提交使用 `inputId`。焦点报告使用视图和焦点序号，上传使用上传身份和内容摘要，配对使用一次性配对码。按身份去重。已有命令的请求摘要不同时返回 `409 IDEMPOTENCY_CONFLICT`。派发的一次性授权单独处理。 |
| 并发 | 编辑任务、订阅、事件处置和授权时提交 `expectedVersion`。指定版本不匹配时返回 `409 STATE_CONFLICT` 和当前版本。重新决定后的命令有独立身份。读取及标记已读无需预期版本。 |
| 恢复边界 | 受认证响应的 `X-Workspace-Epoch` 为服务读取或提交所使用的代次。用户的待发写请求携带创建请求时的同名头。恢复较早备份导致代次改变时，已知的请求仍返回原回执。未知旧请求返回 `409 RECOVERY_REQUIRED`。客户端保留原请求供核对。 |
| 成功 | `200` 已提交或同一命令已处理。`202` 已持久接收，语义归属或外部动作仍需处理。`204` 无返回体。接口成功响应描述当前已确认的状态。 |

错误体为 `{ error: { code, message, currentVersion?, retryAfterMs? } }`。消息供用户阅读，客户端按代码处理。

| HTTP | 代码和语义 |
| --- | --- |
| `400` | `BAD_REQUEST`，字段、类型或游标格式错误。 |
| `401`、`403` | `UNAUTHENTICATED`、`FORBIDDEN`，主体或操作授权无效。未知或不可见对象统一返回 `404 NOT_FOUND`。 |
| `409` | `STATE_CONFLICT`、`IDEMPOTENCY_CONFLICT`、`LEASE_STALE`、`OPERATION_CONFLICT` 或 `RECOVERY_REQUIRED`。对象、领取、操作或工作区恢复状态已经变化。 |
| `410` | `CURSOR_GONE`，变更游标已超出保留范围。通过工作台快照恢复。 |
| `422` | `UNSUPPORTED_CAPABILITY` 或 `INVALID_TRANSITION`，语义明确但能力或状态不允许。 |
| `429`、`503` | `RATE_LIMITED`、`UNAVAILABLE`，入口暂不可受理。按 `retryAfterMs` 和相同命令身份重试。已接受后的调度排队通过对象状态报告。 |

## 工作空间管理的目标接口

扩展管理使用独立的 `/runtime/v1/workspaces/{workspaceId}`。安装目录的简介检索、包内 README 和生命周期命令见 [扩展控制面合同](extensions.md#非核心扩展失效时的最低可用性)。

`GET /api/v1/workspaces?cursor=...` 返回 `{ items, nextCursor }`。列表项含 `workspaceId`、`title`、`state`、`version` 和 `isDefault`。`state` 为 `ACTIVE`、`ARCHIVING` 或 `ARCHIVED`。归档空间仍可查询。已受理的清理通过列表项的 `pendingAction: 'PURGE'` 显示，清理完成后移除该项。

`POST /api/v1/workspaces` 接收 `{ commandId, title }`。宿主校验创建权限。成功返回可用空间的列表项，相同命令沿用原空间身份。默认空间切换和生命周期变更使用该空间的 `POST /commands`。

生命周期命令的状态和拒绝条件见[工作空间合同](storage.md)。归档期间的新业务提交返回 `409 STATE_CONFLICT`。客户端保留原未受理输入的身份。已有业务请求的重试仍可读取原受理结果。宿主管理、原操作回执和核对使用各自的既有权限。清理受理后空间业务数据停止访问。重复提交清理命令从系统登记取得已确认处置。

工作空间管理命令沿用下文的命令封套。

| 管理命令 | 寻址和 `args` | 语义 |
| --- | --- | --- |
| `workspace.rename`、`workspace.setDefault` | 空间取自路径，带 `expectedVersion`，`args={ title }` 或 `{}` | 修改名称，或选定可用空间为当前主体的默认空间。 |
| `workspace.archive`、`workspace.restore`、`workspace.purge` | 空间取自路径，带 `expectedVersion`，`args={}` | 归档冻结新业务，恢复重用原空间。永久删除在确认和资格核验后持久受理清理。 |

## 用户请求与控制

### `POST /inputs`

```json
{
  "inputId": "a2ecb608-079f-41cd-a23e-c72a219f9001",
  "viewId": "fa14f10a-2291-45a9-878f-eb5e533af021",
  "focus": {"scopeId": "4dc020e7-cbf1-4e74-a2a0-06ff001b9659", "focusSeq": "12"},
  "target": null,
  "refs": [],
  "text": "这份报价有什么变化？"
}
```

`focus.scopeId` 在空白编辑页为 `null`。`target` 可显式指定 `{ scopeId, taskId?, expectedVersion? }`。`refs` 元素为 `{ kind, id, versionId? }`，`kind` 为 `input`、`event`、`task` 或 `artifact`。文件引用携带 `versionId`。入口核验当前工作区和资源的可见性。语义归属使用发送时的目标、引用和焦点。已发生的视图切换仍保留发送锚点。

事务提交后返回 `202 { inputId, status, receivedSeq, boundScopeId?, boundTaskId? }`。`status` 为 `RECEIVED`、`NEEDS_TARGET` 或 `BOUND`。后两种通常由变更流推送。已经确认的输入重发返回原受理结果，进展通过当前读取及变更流查询。用户在空白页发起明确任务时，时间轴绑定任务范围。

工作空间路径保存发送时的选择。未选择工作空间时，`POST /api/v1/inputs` 与 `POST /api/v1/commands` 使用个人工作空间。该路径仍使用个人工作空间代次。目标或引用在所选空间不可用时，保留原输入并发布 `NEEDS_TARGET` 与 `targetIssue`。

在原输入空间提交 `input.resolve` 或 `input.link` 时，`args.workspaceId` 可明确选定另一已授权空间。跨空间命令返回 `ACCEPTED` 与 `linkId`。目标时间轴保存对原输入的引用，可在原空间使用 `GET /inputs/{inputId}?include=content` 读取原文和引用。目标空间确认后，输入归属通过 `input.changed` 和 `boundWorkspaceId` 表示。

### 外部渠道网关

渠道消息包含绑定工作空间内不可访问的引用时，宿主按来源消息键持久受理，并在原空间登记 `NEEDS_TARGET`。回执沿用原 `inputId`，错误详情只报告引用不可用。

渠道扩展按[渠道网关技术设计](gateway.md)接入统一底座。适配器验真和归一化。`gateway-sdk.receive` 使用与工作台相同的输入受理用例。宿主核对渠道主体、实例代次和作用域，按来源消息键去重并冻结原回复路线。同键同内容返回原受理结果，同键内容变化返回 `409 IDEMPOTENCY_CONFLICT`。渠道确认以持久受理或明确处置为依据。

宿主在提交可回复的回合终稿时登记渠道投递。网关通过现有工作领取、派发授权和回执接口完成发送。`gateway-sdk.publish` 取得首次有效许可后，向原目标装配一次平台发送。回执未知时按原操作核对。工作台与其他渠道继续使用各自的连接和游标。

### `POST /commands`

请求为 `{ commandId, type, targetId?, expectedVersion?, args }`。成功返回 `{ commandId, targetId?, version?, status, changeSeq? }`。`status` 为 `APPLIED` 或 `ACCEPTED`，后者表示外部状态仍待核对。外部动作提交后的实际结果通过查询或变更流获取。

| `type` | 寻址和 `args` | 语义 |
| --- | --- | --- |
| `input.resolve` | `targetId=inputId`，`args={ scopeId, taskId? }` | 为待澄清输入指定目标。在一次事务中验证和绑定。已绑定记录的纠正使用 `input.link`。 |
| `input.link` | `targetId=inputId`，`args={ scopeId, taskId? }` | 给原话建立明确的关联引用。已提交动作和原输入归属保留。 |
| `turn.stop` | `targetId=turnId`，`args={}` | 封存该回合，保留已提交范围。外部模型的停止确认可异步到达。 |
| `conversation.rename`、`conversation.delete` | `targetId=scopeId`，`args={ title }` 或 `{}` | 管理普通会话。删除入口须先展示受影响引用，已删除的内容明确显示不可用。 |
| `task.create` | `args={ title, objective, inputRefs, constraints, acceptance, sourceInputId?, relatedEventId? }` | 创建用户任务和首个需求版本、执行及主范围。若来源输入未绑定则原子绑定；已绑定则引用原话。模型自动创建走同一事务用例。 |
| `task.revise` | `targetId=taskId`，`expectedVersion`，`args={ objective, inputRefs, constraints, acceptance, sourceInputId? }` | 创建新需求版本与当前执行，保存更新前的执行和结果。当前新步骤按新版本批准。 |
| `task.pause`、`task.resume`、`task.cancel` | `targetId=taskId`，`expectedVersion`，`args={ runId }` | 作用于明确的当前执行。停止新派发；恢复从原执行续接。已发工具动作仍按真实状态记录。 |
| `task.rerun` | `targetId=taskId`，`expectedVersion`，`args={ revisionNo }` | 用户明确安排新一轮工作，生成新的 `runId`。续接和网络重试使用原执行及操作编号。 |
| `step.takeover`、`step.completeManual` | `targetId=stepId`，`expectedVersion` 取 `tasks.version`，`args={ runId }` 或 `{ runId, artifactVersionIds, note }` | 操作当前执行的该步骤。接管写操作前核对已提交动作。人工结果按版本与交付要求记录。 |
| `operation.cancel` | `targetId=operationId`，`args={ runId }` | 停止指定作业，包括历史执行里的在途作业。工具支持并获授权时建立指向原操作的控制步骤。实际结果由回执确认。 |
| `task.accept` | `targetId=taskId`，`expectedVersion`，`args={ runId, artifactVersionIds }` | 确认指定执行的交付。必要步骤和证据满足时更新完成状态。 |
| `task.archive`、`task.unarchive`、`task.rename` | `targetId=taskId`，`expectedVersion`，`args={}` 或 `{ title }` | 更新列表可见性或标题。归档适用已经结束的用户任务。 |
| `event.read`、`event.dismiss` | `targetId=eventId`，`args={}`；忽略需要 `expectedVersion` | 已读与处置独立。忽略关闭本事件的待办提醒。已派发任务使用任务控制命令。 |
| `approval.approve`、`approval.reject` | `targetId=approvalId`，`args={ operationId, paramsDigest }` | 对当前未决定且未过期的固定操作作决定。决定后由派发入口再次检查授权、版本和期限。 |
| `subscription.put` | `targetId` 对更新必填，更新带 `expectedVersion`，`args={ connectorId, schedule, timezone, rule, expiresAt?, grantId?, linkedTaskId? }` | 保存订阅与可触发范围。编辑保留来源游标和已命中事件。 |
| `subscription.pause`、`subscription.resume`、`subscription.end` | `targetId=subscriptionId`，`expectedVersion`，`args={}` | 控制后续检查与触发。恢复时重新核对来源、授权和截止时间。 |
| `grant.put`、`grant.revoke` | `targetId` 对更新或撤销必填，更新或撤销带 `expectedVersion`。创建与更新的 `args={ connectorId, resourceScope, actions, limits, expiresAt }` | 所有者管理站立授权。撤销影响下一次尚未授权派发的动作。 |
| `connector.put` | `targetId` 对更新必填，更新带 `expectedVersion`，`args={ kind, settings, credentialRef? }` | 按服务登记的能力与设置结构校验。凭据由宿主配置入口写入[系统私有配置](storage.md)，业务接口传入引用。 |
| `device.register` | `args={ kind, label, capabilities }` | 由工作区所有者登记设备，返回短时、一次性的配对码。 |
| `device.revoke` | `targetId=deviceId`，`args={}` | 使凭据失效，保留待核对的已发操作。 |

自动处理事件在已有任务上更新办理关联。规则授权启动独立处理时，应用层用 `origin=EVENT` 和起始事件创建任务，禁止工作器或模型提交用户的授权命令。用户发起新交付目标时建立 `origin=USER` 的任务并引用事件。所有手动或语言操作在提交命令前确认动作边界。

任务创建与修订的 `inputRefs` 使用输入接口的引用格式。`constraints` 为约束字符串数组。`acceptance` 为 `{ criteria, outputs, reviewRequired }`。`criteria` 是用户可核对的验收条件数组。`outputs` 元素为 `{ key, kind, required }`，`kind` 为 `artifact`、`receipt` 或 `message`。计划步骤用 `key` 绑定输出，`reviewRequired` 决定是否需要 `task.accept`。缺少必要证据时保持待验收或失败状态。

## 焦点、读取和变更流

### `PUT /views/{viewId}`

请求 `{ focusScopeId, focusSeq }`，`focusScopeId=null` 表示空白页。服务核对设备归属，可见性和单调焦点序号。

- 更高序号更新焦点与在线期限。相同序号及相同焦点续期。较低序号返回当前记录。相同序号的不同焦点返回冲突。
- 返回 `{ focusScopeId, focusSeq, expiresAt }`。服务配置在线期限，客户端在期限前续期。停止报告会自然到期。
- 焦点报告用于查询和归档。某条消息的发送锚点固定在该请求内。关闭、返回或进入空白页只提交焦点。

### 查询

列表分页使用服务签发的 `nextCursor`，绑定工作区、查询与排序键。空 `nextCursor` 表示结束。默认 `limit=30`，最大 `100`。单对象快照和其 `asOfSeq` 在同一次读事务中取得。

| 路径 | 响应 |
| --- | --- |
| `GET /workbench?viewId=...` | `{ streamEpoch, asOfSeq, focus, eventItems, taskItems, recentChats, pendingInputs }`。三个列表各带分页游标。浏览器保留自己当前的导航，只有恢复同一视图时应用 `focus`。 |
| `GET /capabilities` | `{ connectorKinds, workerProtocol, activeConnectors, configuredConnectors, mcpConnections, executionSdk? }`。`executionSdk: [1]` 声明支持步骤视图、操作快照和工作器未发证据。`activeConnectors` 保留活动渠道连接 ID。`mcpConnections` 给出 `{connectorId, capability, major, version, status}`，状态随当前实例报告及其期限变化。 |
| `GET /ui-contributions?slot=...&objectId=...&version=...` | 返回 `{items}`。描述含原目标、`extensionId`、`contributionId`、`generation`、`expiresAt` 和同源 `src`。任务使用当前任务版本，产物使用属于该对象的不可变产物版本 ID。无授权挂载时返回空列表。 |
| `GET /collections/{events\|tasks\|chats}?cursor=...&filter=...&q=...` | `{ items, nextCursor, asOfSeq }`。事件筛选 `unread/pending/closed`，任务筛选 `active/recent/archived`，普通会话支持最近活动和关键词搜索。 |
| `GET /scopes/{scopeId}?before=...&limit=...` | `{ scope, timeline, asOfSeq, nextCursor }`。`scope` 含 `id, kind, title, state` 及对应业务 ID。时间轴项含 `seq, kind, recordId, summary` 和可用内容引用。事件范围还返回来源、发生时间与载荷引用，并返回最多 30 条相关任务链接。 |
| `GET /tasks/{taskId}/runs?cursor=...` | `{ task, items, nextCursor, asOfSeq }`。任务头至少返回 `id, homeScopeId, origin, revisionNo, currentRunId, status, version, archivedAt`。执行条目含状态、步骤摘要和产物引用。 |
| `GET /runs/{runId}/trace?cursor=...` | `{ run, items, nextCursor, asOfSeq }`。记录含时间、序号、参与者、关联步骤、尝试、操作、模型、工具结果和限制。成功步骤在该原始记录中可带 `outputVersionIds`。操作变化可带记录时的 `outcome`、`effect`、`externalRef` 和触发本次变化的 `evidenceRef`。文件与大日志按产物引用读取。 |
| `GET /runs/{runId}/trace?view=steps&cursor=...` | 使用工作区查询权限读取[执行 SDK 视图](execution.md)。每页返回 `{ run, mode, items, asOfSeq, nextCursor? }`。游标绑定本视图，步骤含当前等待、检查点和原操作引用。 |
| `GET /inputs/{inputId}` | 输入的持久受理与归属状态。正在核对跨工作空间归属的输入可带 `linkState: "PENDING"`。客户端恢复未得到确认的本地发送时使用。 |
| `GET /turns/{turnId}/chunks?before=...&limit=...` | 分页读取回合已经提交的片段。返回 `turnId, lastChunkSeq, status, items, asOfSeq, nextCursor`。内置 Agent 回合可附 `failure: { code }` 和原工具操作摘要 `operations`。完成的回复可附原 `artifactVersionIds`。范围时间轴中的 `turn.chunks` 内容引用可用于恢复分段回复。 |
| `GET /artifact-versions/{versionId}`、`GET /artifact-versions/{versionId}/content` | 分别读取版本、摘要、大小及来源，或读取内容。两者分别校验对该版本的访问权限。 |
| `GET /exports/manifest?scopeId=...&cursor=...` | 返回授权范围内的消息、任务版本、执行记录、产物版本及不可用引用。清单可分页，内容通过版本下载接口取得。 |

`GET /workbench` 可作为初次连接或缓存失效后的重取入口。当前范围仍需查询 `/scopes/{scopeId}`。浏览器请求范围时捕获本地焦点序号。只有该序号仍匹配时才把快照放进中间视图。

UI 使用当前目标和焦点过滤异步挂载结果。加载 `src` 时，宿主再次检查对象版本、安装代次、`ui.mount:<extensionId>` 授权和包摘要。HTML 响应使用禁脚本、禁外部资源的 CSP 沙箱。前端在空沙箱 iframe 中展示，保留通用详情作为回落。收到授权变更、`access.changed` 的 `data.kind=extension-contributions`、对象版本变化或到达 `expiresAt` 时，前端移除原挂载并重新查询。工作区切换和内容加载失败也移除原挂载。

### `GET /changes?after={epoch:seq}`

使用 `text/event-stream`。`id` 为 `streamEpoch:seq`。`event` 为 `change`。每条 `data` 形如 `{ seq, kind, objectId, scopeId?, version?, data }`。`kind` 为 `input.changed`、`turn.changed`、`turn.chunk`、`timeline.added`、`workspace.view.changed`、`conversation.changed`、`event.changed`、`subscription.changed`、`task.changed`、`run.changed`、`notification.changed`、`artifact.changed` 或 `access.changed`。`turn.chunk` 带 `{ turnId, chunkSeq, text }`。其他状态变更携带状态或读取对象的引用，异步读取按对象版本合并。来源回执原文与敏感参数从受授权的详情接口读取。 [WHATWG SSE 格式](https://html.spec.whatwg.org/multipage/server-sent-events.html)

客户端记录已经应用的工作区游标，重连用 `after` 显式提交。`Last-Event-ID` 仅可表示同一已应用位置。两个值同时提供时必须一致。起点过旧或代次不匹配时先返回 `410`。连接期间失去追赶能力时发送 `reset-required` 并关闭。客户端丢弃失效的服务端缓存页，保留本地草稿和待发项。重新读取工作台和当前范围，再使用工作台游标接续变更。单对象快照的 `asOfSeq` 只决定当前代次下该对象可忽略哪些较旧的变更。对象快照与读取期间收到的较新变化合并。其他对象仍按全局游标处理。

Bash 操作变化沿用 `turn.changed` 及其正文游标。回合片段查询的 `operations` 提供 `callRef`、工作 ID、原操作 ID、状态、派发代次、外部引用及已确认效果。每个操作可带最近四条原回执的身份、代次、证据引用和报告结果。脚本和回执原文由执行域保存。

从事件创建任务或修改关联任务标题时，`task.changed.data.relatedEventScopeId` 标识受影响的原事件范围。收到该字段后可重新读取事件的关联任务。

## 工作器、连接器和产物

### 工作器调用

工作器接口需要已登记设备身份。每个写入报告使用独立 `commandId` 去重。操作调用前的派发授权仅限当前有效工作器和尝试。

`POST /devices/{deviceId}/pair` 接受工作区所有者取得的短时配对码并一次性兑换设备凭据。绑定设备的连接和撤销状态由服务核对。

| 路径 | 请求与响应 |
| --- | --- |
| `POST /workers/{deviceId}/claims` | `{ commandId }`。返回 `204` 或 `{ work, purpose, attemptId, generation, leaseToken, expiresAt, spec, existingOperation? }`。`work` 为 `{ kind: "STEP", stepId, runId, revisionNo }` 或 `{ kind: "NOTIFICATION", notificationId }`。`purpose` 为 `EXECUTE`、`CONTROL` 或 `RECONCILE`，只读核对领取只能查证。能力取自服务登记。 |
| `POST /attempts/{attemptId}/renew` | `{ commandId, leaseToken }`。延长有效领取并返回 `expiresAt`。过期、撤销或不属于该工作器时拒绝。 |
| `POST /attempts/{attemptId}/report` | `{ commandId, leaseToken, checkpointVersionId?, outcome, outputVersionIds?, wait? }`。`outcome` 为 `CHECKPOINT`、`WAITING`、`SUCCEEDED`、`FAILED`、`CANCELLED`。等待类型、唤醒条件和期限与状态机一致。 |
| `POST /attempts/{attemptId}/prepare-operation` | `{ commandId, leaseToken, connectorId, actionKind, params, expectedResourceVersion?, operationSnapshot? }`。冻结步骤的外部动作并返回 `{ operationId, paramsDigest, status, approvalId? }`。已有操作必须匹配已冻结参数。`operationSnapshot: true` 读取当前操作状态，并附 `dispatchGeneration` 和可用的 `externalRef`。 |
| `POST /operations/{operationId}/dispatch` | `{ commandId, attemptId, leaseToken }`。操作获准时持久登记本次 `dispatchGeneration`。**只有首次有效响应**附 `{ permitted: true, operationId, dispatchGeneration, params }`。重发返回已登记状态及 `permitted: false`。响应丢失走核对。 |
| `POST /operations/{operationId}/receipts` | `{ commandId, connectorId, receiptKey, dispatchGeneration?, externalRef?, externalSequence?, evidenceRef, outcome?, effect? }`。允许有认证凭据的适配器提交原操作的证据。`effect` 为 `NONE`、`APPLIED`、`PARTIAL` 或 `UNKNOWN`。当前步骤能否结束由执行状态和证据决定。 |

已登记 Agent 能力的设备可领取对应工作身份。`agent.resolve` 为 `{ kind: "RESOLVE_INPUT", inputId }`，`agent.reply` 为 `{ kind: "REPLY", turnId }`，`agent.plan` 为 `{ kind: "PLAN", runId, revisionNo }`。核对领取返回原操作上下文。主动查证的证据通过独立回执键登记，可附 `reconciliation: { attemptId, leaseToken }`。宿主校验领取仍有效且属于原操作。

Bash 工作用 `agent.tool.bash@1` 与 `connector.<connectorId>@1` 配对的设备领取。该能力可收到 `work: { kind: "TURN_TOOL", turnId }`。冻结规格含 `callRef, action, connectorId, params, resourceKey`。领取带有 `existingOperation`，直接以其 `operationId` 申请派发。工作器仅在 `permitted: true` 时执行许可中的冻结参数。Bash 回执必须携带派发代次。变更或停用配置后，具备原连接及能力的设备仍可核对原操作。Bash 专用连接只向回合工具授权派发。

提交计划时，`result` 包含 `steps`。Execution SDK 同时提交 `planRun: { taskId, runId, revisionNo }`。宿主在落库事务中核验该引用与有效的 `PLAN` 领取一致。

计划步骤的工作器可用 `notSent: { dispatchAttempt?: { attemptId, leaseToken } }` 报告本可重试的未发证据。报告需带 `FAILED`、`NONE`、派发代次和证据引用。宿主核验原派发领取或有效的 `reconciliation` 领取。只有原请求已无法生效、当前规则仍允许且额度充足时才可沿原操作重试。

外部结果核对和已登记作业的回执接入使用原 `operationId`。等待外部结果的步骤已经释放执行领取。回执可以在原工作器离线后被处理。过期工作器的普通步骤报告不能推进当前步骤。已核实的外部事实仍可记录在原操作下。

`report.wait` 为 `{ reason, wakeAt?, deadlineAt?, refId? }`。`reason` 使用[步骤等待类型](state-machines.md)，`refId` 指向相应的审批、操作或设备。模型步骤与只读工具步骤可用有效领取直接报告结果。外部写操作的完成必须能引用有效回执。通知发送记录为同一种操作，其状态由渠道回执更新。

### 来源接入与能力合同

`connector.put` 可用 `kind=mcp` 和包含 `capability`、`major` 的 `settings` 将连接绑定到活动工具提供方。连接 ID 固定其能力、服务设置和凭据引用。更换服务、能力或凭据绑定时登记新的连接 ID，原连接用于核对已有操作。已有引用可轮换同一绑定的密钥。系统配置将已登记的 MCP ID 分配给渠道或 Bash 时，该工作区启动报告 `CONNECTOR_CONFLICT`。健康报告需匹配活动实例和配置版本。它只影响该连接的工作领取和首次派发。执行许可与回执继续使用对应的工作尝试、原操作和派发代次。进程适配器通过 [Extension SDK 宿主端口](sdk.md#extension-sdk)读取分配的连接、报告健康和读取当前工作上下文。

`POST /connectors/{connectorId}/ingress` 为签名验证后的来源入口。适配器归一化为 `{ kind: "observations", observations: [{ sourceKey, occurredAt, payloadRef }] }` 或 `{ kind: "receipt", operationId?, externalRef?, receiptKey, evidenceRef, outcome?, effect? }`。来源报告可用 `operationId` 或已登记的外部身份反查操作。无法确定归属的回执保存待核对证据。推送使用事件唯一键去重。

定时轮询由常驻服务登记 `pollId` 和领取期限。向内部来源接入用例提交 `{ subscriptionId, pollId, sourceCursorBefore, sourceCursorAfter, observations }`。核对当前领取及期望旧游标，只在整页提交后推进。重复命中按 `(subscriptionId, eventId)` 返回同一办理关联。

适配器返回 `{ outcome, externalRef?, receiptKey?, externalSequence?, evidenceRef?, nextCheckAt? }`。`outcome` 为 `SUCCEEDED`、`FAILED`、`WAITING_EXTERNAL`、`UNKNOWN` 或 `UNSUPPORTED`。`outcome` 表示观察到的处理结果。外部效果通过对应回执的 `effect` 及证据确定。重试和故障处置使用[执行合同](state-machines.md)。模型适配器另提供流式片段、结束信号和已观察到的取消结果。

### 上传和发布

`POST /uploads` 接收 `{ commandId, size, sha256, mime }`，返回 `{ uploadId, expiresAt }`。`PUT /uploads/{uploadId}/content` 接收对应的字节，可在同一上传身份下重传相同内容。`POST /uploads/{uploadId}/publish` 携带 `{ commandId, artifactId?, title }`。完整校验后返回 `{ artifactId, versionId, sha256, size }`。设备产物发布后由步骤报告引用其 `versionId`。逻辑完成状态使用已发布版本。

## 演进规则

客户端只依赖本文件列出的语义。内部日志布局、模型供应商状态和工具私有参数留在存储、适配器或内部查询。公开字段、枚举、重试语义和排序合同时按协议主版本保持可用。新能力先通过服务的能力声明确认。破坏既有行为的协议变化使用新主版本。旧工作区、事件、任务、执行和操作身份在迁移中保持稳定。
