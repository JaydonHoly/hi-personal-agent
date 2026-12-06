# 渠道网关技术设计

## 范围与复用

渠道网关是统一底座的可选外部入口。每个启用的渠道连接由独立扩展实例管理。渠道适配器与 `gateway-sdk` 在该实例内运行。浏览器工作台直接接入宿主的 HTTP 和 SSE。

| 关注点 | 复用位置 |
| --- | --- |
| 身份、权限与扩展隔离 | 复用[扩展宿主合同](extensions.md)的连接身份、实例代次、能力授权、资源上限和控制面。 |
| 输入归属和重发 | 复用会话输入的持久受理、来源键去重、任务归属及原回复路线。 |
| 回复与通知 | 复用 `notifications` 作为持久投递记录，关联原回合或事件。 |
| 领取、派发和恢复 | 复用 `execution-sdk`、尝试租约、操作身份和[外部操作状态机](state-machines.md)。 |
| 状态推送和查看 | 复用[工作区变更流](API.md)及原会话、任务和执行详情。 |

```mermaid
flowchart LR
    P["外部渠道"] <-->|平台协议| A["渠道适配器"]
    A <-->|核验消息与发送证据| G["gateway-sdk"]
    G <-->|受理与已授权派发| H["统一底座"]
    H <-->|事务提交| D["原输入、回合、投递与操作记录"]
    U["浏览器工作台"] <-->|HTTP / SSE| H
    H --> C["执行端口 · 领取与核对"]
    C -->|已有操作身份| A
```

## 模块和状态所有权

| 所有者 | 持有的状态或行为 |
| --- | --- |
| 渠道适配器 | 持有与平台的连接、订阅和错误解释。核验来源，映射账号、参与者、消息和线程。根据平台协议确认来件或推进轮询。执行原生发送。支持证据读取时，按原操作查证。 |
| `gateway-sdk` | 接受已核验的通用字段，调用宿主受理；将已授权的投递交给适配器，返回标准证据。实例内状态限于当次调用和取消信号。持久状态由注入端口管理。 |
| 宿主与会话域 | 校验当前工作区、主体和实例代次。保存输入、原路线、回合与归属。在终稿提交事务中登记投递。 |
| 宿主与执行域 | 保存投递、尝试、操作身份、派发状态和证据。决定允许发送、等待核对、安全重试或结束。 |
| 宿主与事件域 | 保存使用游标的渠道恢复位点。按连接、来源流和有效接收实例校验推进。 |

对外发布的 `gateway-sdk` 依赖可注入的受理和发送端口。独立应用可以接自己的存储、授权和渠道。Personal Agent 的扩展适配层把这些端口绑定到统一底座，使用 `extension-sdk` 登记能力。渠道协议或工具更换时保留输入和执行合同。

## 最小公开接口

归一化由各渠道适配器完成。SDK 公开 `receive` 和 `publish` 两项操作。`receive` 面向已经核验来源的通用消息。`publish` 使用已有领取申请一次性派发授权，取得授权后调用渠道。

```ts
type ReplyRoute = Readonly<{
  connectorId: string;
  conversationRef: string;
  threadRef?: string;
  replyToRef?: string;
}>;

type VerifiedInput = Readonly<{
  participantRef: string;
  sourceMessageKey: string;
  replyRoute: ReplyRoute;
  text: string;
  refs: readonly Readonly<{ kind: string; id: string; versionId?: string }>[];
}>;

type IntakeResult =
  | { kind: 'committed'; inputId: string; receivedSeq: string }
  | { kind: 'duplicate'; inputId: string; receivedSeq: string }
  | { kind: 'rejected'; code: string }
  | { kind: 'unavailable'; retryAfterMs?: number }
  | { kind: 'unknown' };

type DeliveryPermit = Readonly<{
  operationId: string;
  dispatchGeneration: string;
  target: ReplyRoute;
  payload: Readonly<{ text: string; artifactVersionIds: readonly string[] }>;
}>;

type DeliveryEvidence =
  | { kind: 'accepted'; evidenceRef: string; platformMessageId?: string }
  | { kind: 'not-sent'; code: string; retryable: boolean }
  | { kind: 'unknown'; reason: string };

type DeliveryClaim = Readonly<{
  operationId: string;
  attemptId: string;
  leaseToken: string;
  commandId: string;
}>;

type NotDispatched =
  | { kind: 'not-permitted'; reason: string }
  | { kind: 'authorization-unknown'; operationId: string };

type DispatchResult = { kind: 'permitted'; permit: DeliveryPermit } | NotDispatched;
type PublishResult =
  | { kind: 'evidence'; operationId: string; dispatchGeneration: string; evidence: DeliveryEvidence }
  | NotDispatched;

interface GatewayPorts {
  admit(input: VerifiedInput, signal: AbortSignal): Promise<IntakeResult>;
  authorizeDispatch(claim: DeliveryClaim, signal: AbortSignal): Promise<DispatchResult>;
  send(permit: DeliveryPermit, signal: AbortSignal): Promise<DeliveryEvidence>;
}

interface Gateway {
  receive(input: VerifiedInput, signal: AbortSignal): Promise<IntakeResult>;
  publish(claim: DeliveryClaim, signal: AbortSignal): Promise<PublishResult>;
}

declare function createGateway(ports: GatewayPorts): Gateway;
```

`admit` 在 Personal Agent 中绑定[现有输入受理用例](API.md)，以已验证的连接和参与者映射权限。任务归属使用[工作空间分配规则](storage.md)。`committed` 和 `duplicate` 都引用已持久受理的输入。渠道输入含不可访问的任务或资料引用时，底座在绑定空间保存原输入，标记 `NEEDS_TARGET`，等待具备权限的用户确认归属。`unavailable` 表示已知未受理或依赖暂不可用。已请求受理但无法确认时返回 `unknown`，调用方沿原消息身份恢复。

`authorizeDispatch` 绑定[既有派发接口](API.md)。只有首次 `permitted: true` 的响应映射为 `DeliveryPermit`。`publish` 每次先申请授权，只有取得许可才调用一次 `send`。授权响应不明时返回 `authorization-unknown`。重复请求只取得已登记的状态，两种情况都由底座核对原操作。阻断于渠道外部调用前或收到确切未发送证据时，`send` 返回 `not-sent`。发送已经可能发生时，超时或失联返回 `unknown`。`accepted` 需要实际的平台证据。

领取、冻结、授权派发和提交回执由 `execution-sdk` 的现有端口协调。网关 SDK 返回发送证据。可用的只读核对由执行端调用渠道适配器，再通过同一回执入口登记。发送和核对都携带原操作身份。一次 `send` 对应一次受控的渠道调用，写入重试统一交给底座。取消信号可停止本次等待，实际发送结果仍依据证据确定。

端口调用须遵守调用方的期限与取消信号。网络、认证和渠道拒绝等预期失败转换为阶段对应的结果。已跨过渠道调用边界后，连接异常应保留 `unknown`，除非具备明确证据。宿主隔离未处理异常和到期未退出的扩展实例。

## 入站、原线程回复和恢复

```mermaid
sequenceDiagram
    participant P as 渠道平台
    participant A as 渠道适配器
    participant G as gateway-sdk
    participant H as 统一底座
    P-->>A: 回调或返回来件
    A->>G: 已核验消息与原路线
    G->>H: receive 调用持久受理
    H-->>G: 原 inputId 与受理回执
    G-->>A: committed 或 duplicate
    A->>P: 确认来件或推进安全游标
    Note over H: 终稿和原路线投递共同提交
    H-->>G: 执行端交付原投递领取
    G->>H: publish 申请一次性派发授权
    H-->>G: 许可、固定目标和内容
    G->>A: send 一次原生发送
    A->>P: 发送到原会话或线程
    P-->>A: 平台接收证据
    A-->>G: 投递证据
    G-->>H: 执行端提交同一操作的回执
```

1. **受理。** 适配器验证凭据和来源。平台可能重复送达同一逻辑消息，`sourceMessageKey` 由平台稳定身份计算。宿主检查入站身份并冻结 `replyRoute`，在一次事务中持久化输入及受理结果。去重使用 `(workspaceId, connectorId, sourceMessageKey)`。同键同内容复用原记录，同键改内容返回冲突。
2. **回复。** 会话所有者确定回合的 `replyInputId`。终稿提交与投递登记在同一事务。投递保存原渠道账号、会话、线程及需引用的原消息，重领保留相同的目标和操作身份。普通渠道回复沿原路线发送。合并等待输入时核对回复目标一致。原目标失效时显示实际原因，另一个目标需用户明确决定及有效授权。
3. **恢复。** 入站重连时从已确认位置继续，或等待平台按其协议重送。同键重放查询原受理。出站从现有投递与操作状态恢复。未派发的操作可继续领取；已持有派发记录但结果未确认的操作先核对。安全重试需要有效的渠道幂等保证，或权威证据确认原尝试未生效且不能再生效。沿用原身份及参数。

### 渠道游标与接收权

有回调确认的渠道按自身协议确认已经持久受理的来件。有轮询游标的渠道按已持久受理或明确处置的顺序前缀推进。素材不支持或权限明确拒绝时记录适用的处置；超时或持久受理不可确认时停在该批未确认的位置。确知遗漏可能发生时显示渠道有缺口，由渠道协议决定可恢复范围。

适配器解释平台位点。底座按工作区、渠道连接和来源流保存最近确认的位点。`channel_checkpoints` 只包括 `connector_id`、`stream_key`、`cursor`、`version` 和 `updated_at`，复合主键携带 `workspace_id`，由事件域管理来源读取进度。写入校验该连接的有效接收实例代次及预期版本。对每个要求单一消费者的流，宿主在确认旧接收者已停止后才启用替代实例。游标写入在相应输入持久受理之后。两次提交之间中断可能导致重放，由原消息键去重。更换渠道帐号以新连接身份登记，沿用有效身份的令牌轮换保留原位点。

## 故障隔离与兜底

| 失效模式 | 该渠道的状态与恢复 | 系统保留的能力 |
| --- | --- | --- |
| 配置错误、撤销授权、账号未绑定 | 停止接收或派发相关操作，显示需要修复的连接或授权。确认后再恢复。 | 其他渠道、工作台和原任务照常使用。 |
| 底座受理超时或事务失败 | 保留未知或不可用，渠道按原键重传；等待持久回执后才确认或推进。 | 成功受理的历史与任务仍从已有记录恢复。 |
| 原会话或线程失效 | 返回明确失败或待确认，保留原目标和证据。 | 在工作台可查询任务终稿，用户可另行指定有权使用的目标。 |
| 限流、发送前可确认的临时故障 | 使用既有有界重试和渠道建议的等待时间。保持原操作身份。 | 槽位释放后其他渠道继续处理，工作台保留提交与控制。 |
| 回执丢失、网络超时、进程在发送后退出 | 保存待核对。有能力时只读查询平台证据。证据符合状态机的安全条件才重试。 | 其他投递独立处理，原终稿与未结操作保持可查。 |
| 扩展崩溃、卡死、资源超限 | 宿主隔离该实例并停止分派。有效回执仍可按原操作登记。按既有重启预算恢复或停留在隔离状态。 | 宿主控制面、工作台、其他扩展和已受理任务在权威进程健康时继续运行。 |
| 权威持久化不可用 | 受影响渠道暂停确认和派发，管理入口显示实际故障。恢复后从原记录核对。 | 工作台保留本地待发输入，并按实际权限和可用性展示最后确认状态。 |

渠道驱动、SDK 和第三方依赖运行在独立的非核心扩展进程，不进入权威事务进程。复用宿主监控和停接机制。入站大小、队列、并发、日志和实例资源沿用宿主限制。达到上限时停止该渠道的新领取或请求。控制面保留独立容量。派发前核对实例代次与当前授权；已经发出的操作通过既有回执入口收口。

停用时先停止接收新消息和领取新投递，再按期限等待在途调用交回证据。适配器响应 `AbortSignal` 并释放连接、轮询或回调订阅。到期由宿主回收进程。遗留在途动作保留原操作身份，恢复时按证据核对。重启预算和健康探测由宿主统一执行。

## 验收合同

| 流程 | 应观察到的结果 |
| --- | --- |
| 受理事务中断或确认回执丢失，同一来源重放 | 未提交时可再受理。已提交时返回原 `inputId`。确认或位点更新发生在持久接收之后。 |
| 同一频道内不同线程发消息，工作台随后切换焦点 | 各自的终稿投递使用对应输入的原线程。同一终稿重放只存在一笔该目标的投递。 |
| 游标尚未持久化时重启扩展，或过期实例提交旧位点 | 重读从上次安全位置开始。已受理输入被去重，过期游标写入被拒绝。 |
| 派发授权响应丢失，或已获准发送后渠道响应未知 | 重放只取得原操作的已登记状态。前一种情况 SDK 未取得许可，后一种情况保留发送结果未知。两者沿原操作核对。 |
| 杀死一个渠道进程，或注入超限与反复重启 | 该渠道进入隔离或等待，另一个渠道和浏览器继续受理，原输入和在途操作保有同一身份。 |
| 外部应用独立运行 `gateway-sdk` | 注入自己的受理、一次性派发授权和发送端口即可调用。持久受理、幂等和派发许可由该应用履行相同的合同。 |
