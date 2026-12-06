# Agent SDK 运行、状态与数据边界

`agent-sdk` 提供独立的单回合运行能力。调用方提供上下文、模型与工具端口。Personal Agent 使用宿主适配层接入同一接口，由统一底座持有会话归属、权限、持久状态和前端通信。公开包沿用 `./agent`、`./model` 和 `./session` 子入口。

## 模块职责

```mermaid
flowchart LR
    UI["工作台"] <-->|HTTP 和 SSE| HOST["统一底座与宿主适配"]
    HOST -->|已归属输入和注入端口| AGENT["Agent"]
    AGENT --> CTX["Context · 装配本轮输入"]
    AGENT --> LOOP["Loop · 驱动回合"]
    LOOP <-->|统一模型流| MODEL["Model · 供应商适配"]
    LOOP <-->|工具请求和状态| TOOL["工具端口"]
    CTX -->|只读来源| HOST
    TOOL <-->|授权、派发与回执| HOST
    HOST <--> STORE["会话、执行及产物记录"]
    LOOP -->|回合事件| HOST
```

| 模块 | 输入与输出 | 责任 |
| --- | --- | --- |
| `Agent` | 读取已归属的输入、回合身份和预算。返回异步回合事件。 | 校验入口所需的引用，调用 `Context` 并启动 `Loop`。 |
| `Context` | 读取本轮消息、指令、记忆、Skill、证据和工具目录。输出带来源的快照。 | 按权限与输入预算组装。保存实际使用的版本或引用，供调用方持久记录。 |
| `Loop` | 消费统一模型流，向工具端口发出完整调用意图。 | 限制模型轮次、工具次数、时间及预算。反馈短操作结果。遇到等待、结束或错误时返回明确状态。 |
| `Model` | 接收统一请求，返回片段、完整工具请求和结束原因。 | 模型适配器处理供应商的消息格式、工具 Schema、能力差异和用量。模型连接由宿主或外部调用方提供。 |
| 工具端口 | 接收工具标识、完整参数和调用身份，返回可确认结果或等待引用。 | 在已有连接器、MCP 或执行端口中校验能力和权限。需要持久派发时复用 `execution-sdk`。 |
| 宿主适配层 | 传入已归属对象和必要端口，接收事件。 | 保存消息与状态，核对有效回合，复用统一协议和变更流。外部应用可注入自己的实现。 |

## 回合接口与执行边界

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
  kind: 'system' | 'history' | 'memory' | 'skill' | 'evidence';
  ref: string;
  version: string;
  text: string;
}>;

type ToolCall = Readonly<{ callRef: string; name: string; input: unknown }>;
type ModelEvent =
  | { kind: 'delta'; text: string }
  | { kind: 'tool-calls'; calls: readonly { name: string; input: unknown }[] }
  | { kind: 'end'; reason: string; usedTokens?: number };
type ToolResult =
  | { kind: 'ok'; value: unknown; evidenceRefs?: readonly string[] }
  | { kind: 'pending'; workRef: string; reason: string }
  | { kind: 'unknown'; operationRef: string }
  | { kind: 'rejected'; code: string };

interface AgentPorts {
  modelLimits: Readonly<{ contextTokens: number; maxOutputTokens: number }>;
  readContext(anchor: ContextAnchor, signal: AbortSignal): Promise<{
    parts: readonly ContextPart[];
    tools: readonly { name: string; schema: unknown }[];
  }>;
  streamModel(input: {
    parts: readonly ContextPart[];
    tools: readonly { name: string; schema: unknown }[];
    observations: readonly { call: ToolCall; result: ToolResult }[];
    maxOutputTokens: number;
  }, signal: AbortSignal): AsyncIterable<ModelEvent>;
  invokeTool(run: AgentRun, call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
}

type AgentEvent =
  | { kind: 'context-used'; refs: readonly { ref: string; version: string }[] }
  | { kind: 'delta'; text: string }
  | { kind: 'tool-result'; callRef: string; result: ToolResult }
  | { kind: 'end'; status: 'waiting'; waitingOn: { kind: 'work' | 'operation'; ref: string } }
  | { kind: 'end'; status: 'done' | 'stopped' | 'failed'; code?: string };

declare function createAgent(ports: AgentPorts): {
  runTurn(run: AgentRun, signal: AbortSignal): AsyncIterable<AgentEvent>;
};
```

`readContext` 按绑定范围返回已授权的材料。`Context` 对其排序、裁剪与组装。固定系统指令依据宿主配置。Skill 按需加载，内容作为流程指导。记忆与外部材料保留来源和版本。工具描述来自本轮允许的能力目录。适配器把组装后的内容转换为供应商格式。按选定模型的输入容量和本轮剩余额度预留输出空间。供应商提供实际用量时登记该值，否则保留已预留的额度和用量未知状态。

`Loop` 给完整工具调用建立含 `turnId`、轮次和调用次序的关联身份。部分流式参数保留在模型接收阶段。工具入口校验完整输入、当前授权和版本。需要外部效果时，宿主在派发之前登记操作并分配稳定操作身份。同一次调用的恢复沿用已记录的意图和回执。调用前核对有效回合；旧回合仍可保存实际发生的外部证据。

```mermaid
flowchart TD
    A["绑定会话、消息序号和任务版本"] --> C["按权限装配本轮快照"]
    C --> M["模型输出片段或完整工具请求"]
    M -->|继续| T["工具端口校验并执行"]
    T -->|已知结果| M
    T -->|已受理等待或结果未知| W["保存工作引用并交给宿主继续"]
    M -->|结束或失败| F["宿主持久化并发布已确认结果"]
    W --> F
```

短工具结果进入下一模型轮次。长作业、审批和结果未知通过已有执行记录等待。当前回合可以提交一条带原工作引用的等待说明。收到审批或作业结果后，宿主按同一任务安排后续回合。断流时保留已提交片段。后续回合使用原有记录、版本和已完成工具结果组装上下文。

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
| 两个任务交替对话，模型回复延迟 | 事件和产物只提交到原回合与版本，界面切换保留原焦点规则。 |
| 工具返回等待、超时或未知效果 | 记录并复用原工作或操作身份。重连从宿主持久状态恢复。 |
| 轮换或撤销模型 Key | 新请求使用当前有效授权。凭据状态和失败原因可查，模型事件与前端响应仅包含脱敏信息。 |
| 前端读取新增视图，随后由 Agent 解释相同数据 | 前端走授权查询，Agent 使用同一版本的引用。旧结果和权限变化按已有版本与回执规则处理。 |
