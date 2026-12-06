# Agent SDK 运行、状态与数据边界

`agent-sdk` 提供独立的单回合运行能力。调用方提供上下文、模型与工具端口。Personal Agent 使用宿主适配层接入同一接口，由统一底座持有会话归属、权限、持久状态和前端通信。公开包沿用 `./agent`、`./model` 和 `./session` 子入口。

## 当前实现与安装

`@personal-agent/agent-sdk` 复用固定版本的 hi-agent 循环、模型和上下文。`./agent` 的 `runTurn(ports, options)` 通过 `onEvent` 回调交付正文增量和工具结果，结束时返回 `done`、`waiting`、`stopped` 或 `failed`。`./session` 提供 `assembleContext`。`./model` 提供 OpenAI 兼容、DeepSeek 适配器及 `generate`。安装与许可见 [Agent SDK 说明](../../packages/agent-sdk/README.md)。

`packages/builtin/extensions/agent-adapter` 接收宿主注入的端口，驱动已领取对话回合。宿主按输入截止序号选择历史和已完成的回复，最多读取 24 条历史输入及对应回复，合计最多 48 KiB。模型请求读取当前回合的有效凭据。适配器最多进行 8 次模型请求和 8 次工具调用，每次模型请求的输出上限为 4096 token。宿主设置 120 秒处理窗口，使用 `turn.chunk` 和 `work.report` 保存正文及终态。

`bashTool(targets)` 是 SDK 唯一内置工具。调用方提供执行端口。Personal Agent 由执行域登记 `TURN_TOOL`，配对工作器通过已有领取、授权和回执接口执行。已授权目标内的文件共享资源约束。SDK 的 `callRef` 用于关联，外部效果按原 `operationId` 和派发代次核对。使用与配置见 [宿主说明](../../packages/host/README.md)和 [工作器 API](API.md)。

## 模块职责

```mermaid
flowchart LR
    UI["工作台或渠道"] <-->|统一受理、查询和订阅| HOST["底座 · 受理与回合控制"]
    HOST --> EXT["Agent 宿主适配扩展"]
    EXT -->|实例失联、超时或受限| CTRL["宿主调度与回合控制"]
    CTRL -->|可恢复时领取新实例| EXT
    APP["外部应用"] -->|自己的端口| AGENT["Agent · runTurn"]
    EXT -->|已归属输入和注入端口| AGENT
    AGENT --> CTX["Context · 装配本轮输入"]
    AGENT --> LOOP["Loop · 驱动回合"]
    LOOP <-->|统一模型流| MODEL["Model · 供应商适配"]
    LOOP <-->|工具请求和状态| TOOL["工具端口"]
    CTX -->|授权引用；缺失时返回原因| HOST
    TOOL <-->|已知结果、等待或核对引用| EXE["底座执行域与 execution-sdk"]
    EXE -->|一次性派发许可| ADAPTER["工具适配器"]
    ADAPTER <-->|调用、状态查询及回执| SERVICE["工具或 MCP 服务"]
    ADAPTER -->|原身份的可验证证据| EXE
    HOST <--> STORE["会话记录、JSONL 与查询投影"]
    EXT -->|回合事件；失败或结束| HOST
    AGENT -->|异步事件| EXT
```

| 模块 | 输入与输出 | 责任 |
| --- | --- | --- |
| `Agent` | 读取已归属的输入、回合身份和预算。返回异步回合事件。 | 装配依赖，调用 `Context`、启动 `Loop`，并随回合释放资源。计划、评审和委派可以作为同一回合内的业务动作。 |
| `Context` | 读取本轮消息、指令、记忆、Skill、证据和工具目录。输出带来源的快照。 | 按权限与输入预算组装。保存实际使用的版本或引用，供调用方持久记录。 |
| `Loop` | 消费统一模型流，向工具端口发出完整调用意图。 | 保留本回合内模型消息、调用与结果的顺序。控制轮次、工具次数、时间及预算。等待、结束或错误时释放槽位。 |
| `Model` | 接收统一请求，返回正文、实际可公开的状态或摘要、完整工具请求和结束原因。 | 适配供应商消息格式、工具 Schema、输入容量、用量和取消能力。模型连接由宿主或外部调用方提供。 |
| 工具端口 | 接收工具标识、完整参数和调用身份，返回可确认结果或等待引用。 | 在已有连接器、MCP 或执行端口中校验能力和权限。需要持久派发时复用 `execution-sdk`。 |
| 宿主适配扩展 | 领取已归属回合，注入端口，将 SDK 事件映射为底座记录。 | 通过会话所有者提交状态和片段。浏览器与渠道继续使用统一受理、查询与变更流。外部应用可注入自己的实现。 |

## 完整回合接口设计与执行边界

以下类型描述完整产品的目标接口。当前公开入口与实现范围见上文。

一个回合绑定 `turnId`、作用域、输入截止序号和适用的任务版本。模型轮次是回合中的调用。任务和作业仍由已有执行状态机推进。

```ts
type ContextAnchor = Readonly<{
  scopeId: string;
  throughInputSeq: string;
  task?: { taskId: string; revisionNo: string; runId: string };
}>;

type AgentRun = Readonly<{
  turnId: string;
  anchor: ContextAnchor;
  budget: { deadlineAt: string; maxModelRounds: number; maxToolCalls: number; maxTokens: number };
}>;

type ContextPart = Readonly<{
  kind: 'system' | 'constraint' | 'input' | 'history' | 'memory' | 'skill' | 'evidence';
  role: 'system' | 'user' | 'assistant' | 'data';
  ref: string;
  version: string;
  text: string;
}>;

type ToolCall = Readonly<{ callRef: string; name: string; input: unknown }>;
type ToolDefinition = Readonly<{ name: string; description: string; schema: unknown }>;
type ModelUsage = Readonly<{ inputTokens: number; outputTokens: number; cachedInputTokens?: number }>;
type ModelEvent =
  | { kind: 'delta'; text: string }
  | { kind: 'reasoning-summary'; text: string }
  | { kind: 'tool-calls'; calls: readonly ToolCall[] }
  | { kind: 'end'; reason: 'stop' | 'tools' | 'limit' | 'filtered'; usage?: ModelUsage; continuation?: string };
type ToolResult =
  | { kind: 'ok'; value: unknown; evidenceRefs?: readonly string[] }
  | { kind: 'pending'; workRef: string; reason: string }
  | { kind: 'unknown'; operationRef: string }
  | { kind: 'unavailable' }
  | { kind: 'rejected'; code: string };

type ModelMessage =
  | { role: 'assistant'; text: string; calls: readonly ToolCall[] }
  | { role: 'tool'; callRef: string; result: ToolResult };

type ModelInput = Readonly<{
  parts: readonly ContextPart[];
  tools: readonly ToolDefinition[];
  history: readonly ModelMessage[];
  continuation?: string;
}>;

interface AgentPorts {
  modelLimits: Readonly<{ contextTokens: number; maxOutputTokens: number }>;
  readContext(anchor: ContextAnchor, signal: AbortSignal): Promise<{
    parts: readonly ContextPart[];
    tools: readonly ToolDefinition[];
  }>;
  estimateInputTokens(input: ModelInput): number;
  streamModel(input: ModelInput & { maxOutputTokens: number }, signal: AbortSignal): AsyncIterable<ModelEvent>;
  invokeTool(run: AgentRun, call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
}

type AgentEvent =
  | { kind: 'context-used'; refs: readonly { ref: string; version: string }[] }
  | { kind: 'phase'; phase: 'preparing-context' | 'generating' | 'calling-tool' }
  | { kind: 'delta'; text: string }
  | { kind: 'reasoning-summary'; text: string }
  | { kind: 'model-usage'; round: number; usage?: ModelUsage; reservedTokens: number }
  | { kind: 'tool-result'; callRef: string; result: ToolResult }
  | { kind: 'end'; status: 'waiting'; waitingOn: { kind: 'work' | 'operation'; ref: string } }
  | { kind: 'end'; status: 'done' | 'stopped' }
  | { kind: 'end'; status: 'failed'; code: AgentErrorCode };

type AgentErrorCode = 'CONTEXT_INCOMPLETE' | 'BUDGET_EXHAUSTED' | 'MODEL_UNAVAILABLE'
  | 'MODEL_STREAM_INTERRUPTED' | 'MODEL_OUTPUT_LIMIT' | 'MODEL_OUTPUT_FILTERED'
  | 'TOOL_UNAVAILABLE';

declare function createAgent(ports: AgentPorts): {
  runTurn(run: AgentRun, signal: AbortSignal): AsyncIterable<AgentEvent>;
};
```

`readContext` 按已绑定的归属和输入截止序号读取材料。每条输入和历史消息保留角色与原始引用。系统指令取自有版本的宿主配置。Skill 在选中后提供流程指导，记忆只提供已授权的相关偏好。外部资料、工具输出和插件贡献作为带来源的数据。宿主的授权端口决定可读能力和可执行操作。`./session` 读取历史和保存记录时可复用相同的上下文装配规则。

`Context` 优先保留当前输入、适用的有效约束与必需证据。其次使用相关决定、已确认结果、近期消息和按引用取回的资料。旧历史、低相关资料和重复日志先裁剪。摘要包含来源和覆盖序号。新消息和决定补在摘要之后。缺少必要证据时按已确认的材料拆分处理，或返回明确的缺失原因。权限和版本检查见[上下文缓存合同](performance.md)。

`estimateInputTokens` 使用模型适配器的计数或保守估算，纳入消息、工具 Schema 和传输开销。每次模型调用以当前输入容量、输出上限以及回合剩余额度共同裁剪。`maxTokens` 是回合累计预算，缓存命中照常计入容量。模型返回实际用量时结算预留。用量缺失时记录未知，并从可继续使用的额度扣除预留。到达时限、工具次数或 token 上限时封存已提交成果。适配器按供应商能力发出取消，并保留可确认的结果。

`./model` 提供供应商适配和能力查询。宿主在开始回合前按授权、预算和功能需求选定模型。响应原因是 `limit` 或 `filtered` 时保留可提交的正文，返回对应失败原因。流在有效 `end` 前断开时返回 `MODEL_STREAM_INTERRUPTED`。模型不可用时由宿主依据已配置的策略安排可用模型和新回合，使用原输入与已确认结果重新组装。固定工具调用与实际外部动作继续用原身份核对。

`Model` 组装流式参数，输出完整调用批次，随后发出 `end`。`Loop` 只在结束原因为 `tools` 且批次有效时开始调用。`ToolCall.callRef` 在一轮内与模型调用配对。`Loop` 按回合、轮次和调用次序生成工具端口的稳定关联键，独立于供应商调用编号。已获授权的短工具可以在本回合内返回。多调用按顺序处理，结果按原调用配对进入下一轮。遇到持久等待时结束本回合，尚未调用的意图不派发。后续回合用已保存的事实和当前授权重建输入。供应商要求的 `continuation` 只用于同一提供方的本轮后续请求，作为内存中的不透明值使用。

工具端口校验完整参数、能力绑定、当前授权、资源版本和回合状态。外部写入先由宿主冻结操作身份和参数，再使用既有派发合同。已知未派发且工具依赖不可用时，工具端口返回 `unavailable`，回合返回 `TOOL_UNAVAILABLE`。外部动作可能已派发时，返回 `unknown` 和原操作引用。回执沿原 `operationId` 核对。未结束的工具工作使用执行域的状态与等待条件。大结果保留证据或产物引用，给模型提供本轮需要的字段。`runTurn` 正常结束时发出一条终止事件。异常结束、消费者关闭迭代或进程退出时，宿主按已提交记录收口回合。

`ToolResult.ok` 表示取得可用的结果证据。证据可以记录已确认的业务失败。`rejected` 表示工具请求已明确拒绝。宿主为需要延后重试、补条件或继续作业的工具工作返回带 `workRef` 的 `pending`。Agent 可以解释或提出补救措施。自动重试、替代工具、外部效果核对和人工接管沿用[工具处置合同](state-machines.md)。前端从原任务及执行详情读取条件、已有结果和当前可用操作。

```mermaid
flowchart TD
    I["先持久受理输入"] --> A["按发送锚点绑定会话和任务版本"]
    A -->|归属或关键资料不明| CL["保留原输入，请求确认"]
    A -->|取得回合槽位| C["按权限装配本轮快照"]
    C --> M["模型输出片段或完整工具请求"]
    M -->|完整批次| T["校验当前回合、授权与资源版本"]
    T -->|已知结果；原调用配对| M
    T -->|审批、长作业或未知效果| W["保存工作或原操作引用，释放回合"]
    M -->|完成| F["封存回合，发布已提交正文和终态"]
    M -->|断流、超限或工作器退出| R["底座读取原回合和操作证据"]
    R -->|无未核对的相关写入| F
    R -->|有已派发或结果未知的操作| W
    W --> F
    W -->|有效回执唤醒| A
    I -->|明确停止或关键更正| S["会话域封存旧回合，尝试取消模型"]
    S --> F
```

SDK 的 `waiting` 表示本次回合处理已结束，工作仍在执行域等待。会话域按[回合状态机](state-machines.md)完成有效回合，可一并提交带工作引用的等待说明。审批、外部作业或核对完成后，由宿主按已登记条件唤醒原任务。需要解释或继续交互时才开启后续回合。模型断流保留已持久化的片段，失败与停止按宿主记录处理。

## 受理、打断与恢复

工作台立即回显输入，宿主完成短事务后确认持久受理。已有对象和明确命令优先由代码判断。语义归属不明时，使用有时间和信息上限的判断。只在缺少决定任务范围或行动所需的信息时，读取已授权资料或发起澄清。明确委托可以在受理后用现有 `task.create` 创建，所需的进一步解析在任务内进行。普通讨论留在会话。浏览另一个对象只更新焦点。

由底座会话域决定旧回合能否继续提交。模型适配器接收取消信号并上报结果。工具端口按同一权威状态确认可否发起新外部动作。

| 新输入或事件 | 会话域行为 |
| --- | --- |
| 明确停止或更改本回合的关键要求 | 按原 `turnId` 封存旧回合，保留已提交的输出。任务要求确实变化时提交任务新版本。根据更新后的输入安排新回合。 |
| 同一范围，增加一个独立追问或补充材料 | 按收到顺序排队。已开始的模型请求使用原快照。下一回合使用新的输入截止序号。只有回复路线一致的输入可以合用一次待开始的回复。 |
| 同一范围，暂时无法确定是否更改正在执行的写入要求 | 继续接收输入与记录旧模型状态。完成归属判断前，原前台回合的新增外部写入等待。已派发操作保持原身份，其证据仍可记录。 |
| 切换焦点、发送独立任务或收到无关事件 | 已有回合和作业沿用原范围。新范围可独立领取，容量不足时可见排队。 |
| 迟到片段、供应商回执或长作业完成 | 旧回合封存后拒绝新的普通正文片段。实际外部证据归原操作。只有符合当前任务版本和执行身份的结果可推进当前工作。 |

新输入受理、回合封存和外部派发使用同一工作空间提交顺序进行判定。封存回合时同时停止接纳它的新增文本片段和派发请求。提交已生效的外部操作按原身份继续核对。浏览器重连从已应用的游标恢复。运行进程重启时，会话域读取已提交片段与执行记录，模型恢复依赖可核验的供应商回执。其余情况封存旧回合，需要继续时按当前授权开新回合。

## Agent 失效与兜底

Agent 是独立故障域。宿主按[扩展生命周期](extensions.md)监测进程退出、失联、调用超时和资源超限。确认实例失效后撤下其路由和领取，阻止旧代次提交新的正文、步骤进度和派发请求。重启使用有界退避。连续失败时隔离受影响的能力，健康握手通过后恢复领取。会话域决定回合的封存与恢复。执行域决定原步骤与外部操作的后续状态。

| 失效发生时已有的证据 | 兜底行为 | 用户看到的状态 |
| --- | --- | --- |
| 输入已持久受理，回合尚未开始 | 保留原 `inputId` 和归属任务。恢复实例后从原等待记录领取。明确归属、历史和手动操作使用底座。 | 已接收，等待 Agent 或模型。 |
| 模型超时、流中断或 Agent 崩溃，已有正文片段 | 保留已提交片段。具备可核验的流接续点时接续原回合；否则封存旧回合。满足条件时用当前授权与原事实开启后续回合。 | 回复中断，可继续。保留原片段及故障记录。 |
| 工具调用还未取得派发许可 | 沿原步骤和检查点续接。已冻结的操作保留原身份与参数，派发时重新核验有效授权、版本及预算。 | 等待重试、资源或审批。 |
| 已确认外部作业受理 | 执行域保留 `operationId` 与外部作业身份。独立读取回执、状态或检查点。Agent 恢复后使用已经确认的结果。 | 原作业的真实状态，取决于外部证据。 |
| 已登记派发，但结果未知 | 进入 `RECONCILE`，沿原 `operationId` 核对。重试仅在原身份去重仍有效，或已证实原动作未生效且无法再生效时进行。 | 待核对。受影响的后续写入等待证据；有权限时可补充人工核对结果。 |
| 权限丢失、必要资料缺失、预算耗尽或依赖持续失败 | 停在已确认成果，保留失败或等待原因。具备可核验条件时自动唤醒。缺授权、资料或用户决定时，从原对象发起补充或接管。 | 列出阻塞条件和当前可用的操作。 |

模型不可用时，宿主可以选择已配置的备用模型。替换前校验数据传输许可、必要的上下文和工具能力，以及剩余额度。模型限流等待和自动重试共享本次工作的截止时间与预算。权限、内容过滤和额度拒绝保留原原因。恢复 Agent 进程与重试外部工具是两个独立决定。重启可用性以健康检查为准，外部动作以实际回执为准。

宿主可用时，工作台继续持久受理、查询原记录、提交停止和执行控制，并显示当前阻塞原因。其他可用能力继续由宿主调度。工作空间的权威提交不可用时，该空间暂停新受理与派发，只显示可确认的状态。工作台保留原待发 `inputId`，恢复后按原身份核对；其间已认证的外部回执由提供方按回执协议重投或由执行域查询。存储恢复使用[原日志和写入者合同](storage.md)。

## 反馈与性能

`phase` 由 SDK 运行节点产生。宿主根据回合队列、阶段和已提交的等待条件形成现有 `turn.changed` 状态。工作台通过 `turn.chunk` 接收已提交正文，渠道按既有投递流程发送终稿。深度思考期间显示真实阶段与已用时。适配器仅在供应商实际返回可公开的摘要时发出 `reasoning-summary`。摘要供授权的详情视图读取，并标注来源。用户可检查实际模型调用、可见回复、工具参数、权限决定、结果、失败、检查点和产物。内容按各记录的授权范围读取。

回合读取与供应商调用在持久受理之后执行。宿主保留独立控制容量，为互动生成设置有界并发和队列。运行时持续记录首次状态、首段正文、队列等待、模型等待、工具和提交耗时。对正文按字节和时间上限合批。等待用户、模型结果待核对或长作业时，按实际依赖释放可用槽位。缓存、重连和性能验收沿用[性能合同](performance.md)。

## 持久化与数据归属

| 数据 | 管理位置 | 读取与恢复 |
| --- | --- | --- |
| 本轮模型流、部分参数、循环计数 | `agent-sdk` 实例内存 | 作用域为本次调用。模型或进程中断后，以已经提交的回合片段和执行记录为准。 |
| 用户原话、回合、已发布回复、使用过的上下文引用 | 底座会话域。独立 SDK 的调用方可注入自己的会话存储。 | 复用 `inputs`、`turns`、`turn_chunks` 和 `context_refs`。按会话对象、输入截止序号和回合去重。 |
| 意图、权限要求、作业标识、检查点、产物和回执 | 底座任务、执行和产物域 | 复用任务版本、步骤、操作身份及产物版本。接续时读取已确认的结果和检查点。 |
| 系统提示词及 Skill | 宿主配置和扩展管理所持有的有版本资源 | Agent 按权限读取指定版本。当前用途需要时加载 Skill。 |
| 聊天历史、任务决定和记忆 | 会话、任务或对应记忆来源的所有者 | 当前任务事实优先使用原记录。跨会话记忆须有授权、来源和适用范围。写入记忆由调用方审核并持久化。 |
| 摘要、索引和上下文缓存 | 依附底座记录的派生存储 | 带对象、版本和覆盖序号。失效时从原文和增量重建。 |
| UI 草稿、焦点和阅读位置 | 设备本地视图 | 按设备与对象恢复，底座数据通过快照与变更流同步。 |

发布进度前由宿主确认回合仍有效，并先提交可恢复的片段。新回合读取持久化记录重建上下文。即使使用供应商提供的会话引用，任务版本、用户决定、工具结果和审批仍由已有业务记录提供。

## 模型 API Key 与凭据

API Key 与模型、连接器及执行设置一起保存在[系统私有配置文件](storage.md)。连接器业务记录保存 `credential_ref`，指向相关配置项。配置管理入口更新原值。浏览器在设置页提交后清除输入，只读取模型提供方、配置状态、脱敏标识及失效原因。 [OpenAI API 凭据说明](https://developers.openai.com/api/reference/overview#authentication)

模型调用前，由宿主按工作区、模型提供方、当前授权与目的地解析该引用。只有受授权的模型适配器可在实际请求期间使用密钥。提示词、会话、模型事件、审计日志和导出内容使用脱敏信息或凭据引用。独立使用 SDK 时，调用方在构造模型端口时注入自己的凭据供给方式，`runTurn` 输入和前端接口保持一致。 [OWASP 密钥访问控制与生命周期](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html#23-access-control)

轮换后新请求使用当前有效引用。缺失、撤销或越权的凭据使调用进入明确的不可用状态。已提交请求按供应商回执继续记录。运行诊断记录凭据操作类型及结果，使用受控标识。

## 前端需要更多数据时的扩展路径

| 情形 | 扩展点 | 接入方式 |
| --- | --- | --- |
| 前端需要显示已有数据 | 数据所有者的现有读接口 | 复用 `scopes`、任务、执行详情和产物版本查询。语义匹配时复用已有视图数据，按对象版本与 `asOfSeq` 合并变更。 |
| 现有接口缺少一种业务视图 | 领域所有者的公开查询合同 | 定义查询输入、输出字段、授权范围和版本。通过宿主的 API 与工作台贡献接口供前端读取。按实际对象变化推送更新。 |
| Agent 需要读取同一资料 | `Context` 来源或受控的只读工具 | 把已有查询或 MCP 能力接成只读端口。Agent 按绑定范围、权限和版本取得必要字段。模型只在需要理解或生成时参与。 |
| Agent 产生了前端可展示的数据 | 已提交的事实和产物版本 | 使用已有产物、任务、回合和执行事件。输出可附 `artifactVersionId`、`stepId` 等记录引用，前端通过授权读取补齐内容。 |
| 需要新增或修改持久化业务数据 | 状态所有者的命令和数据模型 | 定义真正需要保留的数据、权限、版本与删除规则，交由所属模块写入。Agent 提供建议或授权工具请求，前端沿用标准命令。 |

例如前端增加“查看某次 CAE 的结果曲线”，先按 `GET /tasks/{taskId}/runs` 查执行和产物版本。工作台使用授权的产物接口读取数据，用现有视图或专用预览呈现。用户请 Agent 解释时，Agent 的上下文使用同一个产物版本引用。结果已生成而文件等待取回时，前端显示状态，模型只使用已有证据。

## 验收场景

| 场景 | 应观察到的结果 |
| --- | --- |
| 模型慢、处于深度思考或没有正文 | 输入受理和控制路径保持可用。显示真实处理阶段。有公开摘要时通过详情呈现。 |
| 两个任务交替对话，试验关键更正和两种提交先后 | 切换焦点时原回合继续。更正先提交时，旧片段和新增外部派发被拒绝。派发先提交时，原操作回执仍归原任务及版本。 |
| 模型工具参数分段，断流或一次返回多个调用 | 只有有效终止后的完整批次才可进入工具。已调用的结果可按原调用关联。等待后的未调用意图保持未派发。 |
| 工具返回等待、超时或未知效果 | 记录并复用原工作或操作身份。重连从宿主持久状态恢复。 |
| 模型断流、超限或工作进程退出 | 持久片段仍可读。明确展示失败原因。可继续时按有效的输入、授权和已完成工作开启后续回合。 |
| 强制结束 Agent 后实例重新上线，旧实例迟到报告 | 新实例按持久记录领取。旧代次不能追加正文或推进步骤。可核验的原操作证据仍可接入。 |
| 在外部派发许可提交之后、首个回执之前结束 Agent | 原步骤进入待核对。查询原操作得到实际状态或继续等待明确证据。受影响的写入继续受资源约束。 |
| 轮换或撤销模型 Key | 新请求使用当前有效授权。凭据状态和失败原因可查，模型事件与前端响应仅包含脱敏信息。 |
| 前端读取新增视图，随后由 Agent 解释相同数据 | 前端走授权查询，Agent 使用同一版本的引用。旧结果和权限变化按已有版本与回执规则处理。 |
