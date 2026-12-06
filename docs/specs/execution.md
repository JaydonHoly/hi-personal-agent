# Execution SDK 技术设计

`packages/execution-sdk` 提供可独立安装的执行合同和可复用的执行规则。调用方注入自己的权威执行端口。Personal Agent 通过 Host 的现有工作领取、派发、回执和查询接口接入。Host 持有唯一的执行记录、租约、授权、资源互斥和 JSONL 提交。任务计划可以由 Agent、Skill 或应用提交。

## 模块与依赖

图中的端口表示运行时调用。编译依赖从 Host 和外部调用方指向 SDK。

```mermaid
flowchart LR
    A["Agent SDK · 产生计划或工具意图"] -->|经注入的工具端口| B["宿主适配层"]
    C["外部应用 · 已有执行计划"] --> S["Execution SDK · 公开调用和确定性规则"]
    B --> S
    S -->|注入的权威端口| H["Host 执行域或调用方实现"]
    H -->|事务内复用判定| S
    H -->|受控领取和一次性许可| W["执行器 · 工具、MCP 或远程设备"]
    W -->|检查点、回执和产物引用| H
    H -->|等待或结果未知| R["原工作或操作的恢复队列"]
    R -->|满足唤醒条件| H
    H -->|可查询的状态与结果| B
```

SDK 的公开类型使用调用方的身份和 JSON 数据。接入 Personal Agent 时，由适配层映射 `protocol` 的 `WorkSpec`、`WorkClaim`、`WorkReport` 和操作回执。产品角色和工作空间绑定停留在 Host。Agent 通过通用工具端口获得结果、工作引用或待核对的操作引用。短时只读工作也以同一授权口径运行。

SDK 提供业务中立的计划校验、失联处置和回执决策。Host 在同一事务中读取当前状态、验证证据、调用规则并提交决定。外部系统可按同一端口语义接入自己的存储。需要持久承诺时，调用端口必须提供原子、幂等和恢复行为。

## 最小公开接口

一个 `RunRef` 指定同一任务的执行与需求版本。`stepId` 是已登记步骤身份。`attemptId` 标识一次领取。`operationId` 标识同一外部动作。重新领取可以分配新的 `attemptId`。同一次动作的确认、核对和安全重试沿用原 `operationId`。通知等独立工作同样使用 `workId`、领取和外部操作，`run` 字段可省略。版本、代次和序号用非负十进制字符串，绝对时间使用 UTC RFC 3339 字符串。

```ts
export type RunRef = Readonly<{ taskId: string; runId: string; revisionNo: string }>;
export type Command = Readonly<{ commandId: string }>;
export type Lease = Readonly<{ attemptId: string; leaseToken: string }>;

export type PlanStep = Readonly<{
  key: string;
  capability: string;
  major: number;
  action: string;
  connectorId?: string;
  resourceKey?: string;
  params?: unknown;
  dependsOn: readonly string[];
  outputKeys: readonly string[];
  required: boolean;
  retryLimit: number;
}>;

export type ExecutionPlan = Readonly<{ run: RunRef; steps: readonly PlanStep[] }>;
export type Purpose = 'EXECUTE' | 'CONTROL' | 'RECONCILE';
export type StepState = 'BLOCKED' | 'READY' | 'RUNNING' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
export type OperationState = 'PREPARED' | 'DISPATCHED' | 'WAIT_EXTERNAL' | 'RECONCILE' | 'RESOLVED';
export type TerminalOutcome = 'SUCCEEDED' | 'FAILED' | 'UNSUPPORTED';
export type KnownEffect = 'NONE' | 'APPLIED' | 'PARTIAL';

export type OperationRef = Readonly<{
  operationId: string;
  status: OperationState;
  dispatchGeneration: string;
  externalRef?: string;
}>;

export type Claim<Spec> = Lease & Readonly<{
  workId: string;
  run?: RunRef;
  stepId?: string;
  spec: Spec;
  purpose: Purpose;
  generation: string;
  expiresAt: string;
  checkpointVersionId?: string;
  existingOperation?: OperationRef;
}>;

export type Wait = Readonly<{
  reason: 'USER' | 'APPROVAL' | 'EXTERNAL' | 'RECONCILE' | 'DEVICE' | 'LIMIT' | 'TIMER' | 'RETRY';
  wakeAt?: string;
  deadlineAt?: string;
  refId?: string;
}>;

export type Report = Command & Lease & (
  | { outcome: 'CHECKPOINT'; checkpointVersionId: string; wait: Wait }
  | { outcome: 'WAITING'; wait: Wait; result?: unknown; checkpointVersionId?: string }
  | { outcome: 'SUCCEEDED'; result?: unknown; outputVersionIds?: readonly string[] }
  | { outcome: 'FAILED' | 'CANCELLED' }
);

export type OperationRequest = Command & Lease & Readonly<{
  connectorId: string;
  actionKind: string;
  params: unknown;
  expectedResourceVersion?: string;
}>;

export type Dispatch =
  | { permitted: true; operationId: string; dispatchGeneration: string; params: unknown }
  | { permitted: false; operationId: string; status: string };

export type Receipt = Command & Readonly<{
  operationId: string;
  connectorId: string;
  receiptKey: string;
  evidenceRef: string;
  dispatchGeneration?: string;
  externalRef?: string;
  externalSequence?: string;
  outcome?: TerminalOutcome | 'WAITING_EXTERNAL' | 'UNKNOWN';
  effect?: KnownEffect | 'UNKNOWN';
  reconciliation?: Lease;
  notSent?: Readonly<{ dispatchAttempt?: Lease }>;
}>;

export type ExecutionResult<T> =
  | { kind: 'confirmed'; value: T }
  | { kind: 'rejected'; code: string }
  | { kind: 'unavailable'; retryAfterMs?: number }
  | { kind: 'unknown' };

export type ExecutionPage = Readonly<{
  run: RunRef;
  mode: 'ACTIVE' | 'PAUSED' | 'CANCEL_REQUESTED' | 'SUPERSEDED';
  items: readonly { stepId: string; state: StepState; wait?: Wait;
    checkpointVersionId?: string; operation?: OperationRef }[];
  asOfSeq: string;
  nextCursor?: string;
}>;

interface Calls<Spec> {
  submit: { request: Command & { plan: ExecutionPlan }; value: { run: RunRef } };
  claim: { request: Command; value: Claim<Spec> | null };
  renew: { request: Command & Lease; value: { expiresAt: string } };
  report: { request: Report; value: { status: string } };
  prepareOperation: { request: OperationRequest; value: OperationRef & { paramsDigest: string; approvalId?: string } };
  authorizeDispatch: { request: Command & Lease & { operationId: string }; value: Dispatch };
  receipt: { request: Receipt; value: { status: OperationState } };
  getRun: { request: { run: RunRef; cursor?: string }; value: ExecutionPage };
}

export type ExecutionPort<Spec> = <Method extends keyof Calls<Spec>>(
  method: Method, request: Calls<Spec>[Method]['request'], signal?: AbortSignal,
) => Promise<ExecutionResult<Calls<Spec>[Method]['value']>>;

export declare function createExecution<Spec>(port: ExecutionPort<Spec>): {
  [Method in keyof Calls<Spec>]: (
    request: Calls<Spec>[Method]['request'], signal?: AbortSignal,
  ) => Promise<ExecutionResult<Calls<Spec>[Method]['value']>>;
};
```

### 端口语义与现有 Host 映射

Personal Agent 使用现有[工作器和回执接口](API.md)实现适配。SDK 的方法名和返回类型是调用方合同，传输适配层负责映射当前 HTTP 或 IPC 结构。

| SDK 操作 | 责任与现有入口 |
| --- | --- |
| `submit` | 接收指定执行的冻结计划。权威端在提交时校验当前需求版本、`plan_digest`、依赖和交付项，原子写入步骤与依赖。Personal Agent 在已绑定有效 `PLAN` 领取的适配端口调用 `work.report` 和 `Tasks.plan`。预检与权威校验使用相同规则。 |
| `claim`、`renew` | 绑定已认证的工作器。Host 的 `work.claim` 选择匹配能力和额度的工作，原子登记尝试、代次和租约。重放已确认的领取命令取得仍有效的原领取。`work.renew` 只延长同一有效领取。 |
| `report` | 复用 `work.report`。检查点引用已发布的产物版本。定时等待带 `wakeAt`，提交后释放领取。当前 Host 的工作器报告允许 `USER`、`DEVICE`、`LIMIT`、`TIMER`、`RETRY`。审批和外部等待由对应权威操作推进。带外部效果的工作由有效回执收口。 |
| `prepareOperation` | 复用 `work.prepareOperation`，在调用前固定原动作、参数摘要及适用资源版本。同一步骤的同一动作沿用原记录。适配器启用 `operationSnapshot`，从同一份权威快照取得状态、派发代次和外部引用。 |
| `authorizeDispatch` | 复用 `work.authorizeDispatch`。Host 在短事务内检查领取、当前执行、依赖、授权、资源和次数预算。已提交的首次有效许可对应一次实际外部调用。重复请求返回已登记状态。 |
| `receipt` | 复用 `work.receipt` 及现有来源回执入口。Host 核验连接、原操作、接入身份、回执键和适用代次。外部作业回执可以晚于原领取结束。主动核对携带有效的核对领取。计划步骤用 `notSent` 附原派发或核对领取，证实该派发未发送且无法再生效。 |
| `getRun` | 按授权读取已提交的执行视图和当前等待原因。Personal Agent 使用任务执行 trace 的 `view=steps`，校验查询结果中的任务、执行和版本。查询沿用工作区读权限。取消、暂停、恢复和改版使用已有任务控制命令。 |

调用前状态校验可返回 `rejected`。`unavailable` 用于可确认未受理或依赖暂不可用。传输在提交边界失去应答时返回 `unknown`。调用方沿原请求身份核对。取消信号结束本次等待，已在途的命令仍可能提交。命令的幂等作用域、租约凭据校验和全部状态变化由权威端落实。读取可以按剩余预算重试。

## 状态机与提交边界

工作状态和外部操作状态分别记录。[现有状态机](state-machines.md)定义完整转换。本 SDK 的通用视图将实际 Host 队列的 `RECONCILE` 映射为 `WAITING`，并保留等待原因和核对领取用途。现有宿主 API 的状态和返回形状继续适用。

| 对象 | 普通路径 | 失败与恢复 |
| --- | --- | --- |
| 步骤 | `BLOCKED → READY → RUNNING`。有效结果满足验收后进入 `SUCCEEDED`。 | 等待时记录原因和唤醒条件，释放领取。原尝试失效时，已确认安全且预算有效的工作回到 `READY`。可能存在外部效果时进入核对等待。 |
| 领取 | 由权威端原子登记 `ACTIVE`，报告完成或等待后 `CLOSED`。 | 到期、撤销或实例失联后由 Host 收口。新领取使用新尝试身份和更高代次。旧领取的普通报告不能推进步骤。 |
| 外部操作 | `PREPARED → DISPATCHED`。受理后可进入 `WAIT_EXTERNAL`。核实终态后进入 `RESOLVED`。 | 许可丢失、无法确认的超时、引用冲突或终态矛盾进入 `RECONCILE`。原供应方有效去重承诺，或能证明原调用未生效且无法再生效的证据，才具备同身份重试的条件。已有预算、授权和版本仍需核验。 |

核对时先处理代次和身份，再比较证据。过时报告或不匹配代次保留为原记录的证据，由权威端决定可否采信。有较小外部序号的回执不得推进较新状态。匹配已确认终态的重复回执保持原状态；有效终态相互矛盾时重新进入 `RECONCILE`。从较早备份恢复的操作需要对应的核对证明。核对领取只能提交证据，一次性派发仍需要符合条件的执行领取。

暂停与撤销在当前提交顺序内冻结新增业务派发。外部作业的取消按原操作建立授权控制，停止成功由证据确认。确定拒绝的外部动作可以收口，未知效果继续保护同一资源的冲突操作。部分生效按 `PARTIAL` 保留事实，依赖步骤要等补偿或人工核对。成功作业的产物取回失败时，后续步骤取回原产物，沿用已经确认的作业终态。

```mermaid
flowchart TD
    IN["计划或工具意图"] --> TX["Host 事务 · 校验版本、登记步骤与领取"]
    TX --> KIND{"调用需要外部写入？"}
    KIND -->|读取或隔离计算| RUN["执行器执行；结果或检查点入账"]
    KIND -->|需要| PREPARE["冻结操作身份与参数，核验授权和资源"]
    PREPARE -->|待批准或资源被占用| WAIT["登记等待和唤醒条件，释放领取"]
    PREPARE -->|可派发| PERMIT["Host 持久提交派发代次，签发一次许可"]
    PERMIT --> TOOL["工具或原生作业"]
    PERMIT -->|许可响应不明| VERIFY["按原操作核对；阻止冲突写入"]
    TOOL -->|外部作业已受理| FOLLOW["登记原作业编号，释放领取"]
    TOOL -->|丢失回执或效果未知| VERIFY
    FOLLOW -->|到期或回执到达| VERIFY
    TOOL -->|有可核验结果| DONE["提交证据并更新原步骤"]
    RUN -->|可继续的检查点| WAIT
    RUN -->|结果满足验收| DONE
    WAIT -->|条件满足，领取新尝试| TX
    VERIFY -->|已核验终态| DONE
    VERIFY -->|符合安全重试合同| PREPARE
```

## 现有源码的抽取边界

下表的路径指当前宿主的规则使用方。目标包结构见[技术架构](../architecture.md)。宿主侧 `packages/host/src/transport/execution.ts` 将同一适配绑定到已授权的 IPC 工作端口或现有设备 HTTP 路径。受管工作器启动时从 Host 上下文取得 `execution(planner?, query?)`。执行读取使用独立的查询授权。HTTP 通过 `/capabilities` 的 `executionSdk` 字段发现这组能力。

| 当前实现 | 抽到 `execution-sdk` | 由 Host 或业务域继续持有 |
| --- | --- | --- |
| `packages/host/src/domains/tasks/index.ts` 的 `Tasks.plan` | 计划步骤唯一性、依赖存在和无环性、已声明交付键检查。可用传入的当前交付键校验。 | 当前任务和需求版本、计划唯一提交、UUID 分配、实际能力与保留路由限制、依赖和步骤的事务写入。`Tasks.onWork` 的任务汇总继续由任务域执行。 |
| `packages/host/src/domains/execution/queue.ts` 的 `WorkQueue.expire`、`tick` | 基于已读取事实的失联去向、重试与截止时间判定。将时间、剩余额度、已提交检查点和已知操作状态作为输入。 | 候选队列 SQL、跨工作空间公平性、配额、计时、领取令牌、代次、事务写入与回合收口政策。回复已提交片段时如何收口仍由会话域决定。 |
| `packages/host/src/domains/execution/operations.ts` 的 `Operations.loss`、`receipt` | 从已绑定并经宿主核验的事实决定保留当前状态、等待外部、核对、同身份重试或确认终态。保留原先对乱序、冲突、恢复不确定等证据的判定次序。 | 回执验真、原连接和操作匹配、接入去重、主动核对领取校验、备份恢复标记、授权或幂等证据核验、JSONL 提交，以及操作、步骤、通知和产物投影。 |
| `Operations.prepare`、`dispatch` 和 `packages/host/src/storage/authority.ts` | SDK 提供类型化请求与结果语义。 | 冻结参数、原操作与审批绑定、资源键互斥、工作空间和代次检查、许可的事务式单次签发。由 Host 的现有 IPC 和 HTTP 入口调用。 |
| `packages/host/src/storage`、运行时与各工具适配器 | 通过公开端口访问。 | JSONL、索引、快照和恢复；扩展启停、授权以及 MCP 或本机工具的实际 I/O。 |

抽取判定函数接收当前事实和时间。Host 在原事务中读取事实并应用结果。只迁移可纯化的分支，替换调用后删除重复逻辑。`authority.ts` 的接入沿用现有队列、事件、故障隔离和 HTTP/IPC 合同。

| 可复用规则 | 输入和结果 |
| --- | --- |
| `validatePlan` | 输入计划和由调用方提供的交付键。返回唯一性、依赖、环路或交付键检查结果。宿主校验时使用当前需求版本的交付键。 |
| `decideWorkerLoss` | 输入持久操作状态、是否允许续接、当前时间、工作截止时间和剩余尝试次数。时间使用毫秒值。返回重新就绪、确认未执行并结束、普通失败或保持原操作待核对。已派发且未确认的动作优先保留核对状态。 |
| `decideReceipt` | 输入当前操作及其代次、外部引用、外部序号和终态，已绑定的回执，以及经权威端确认的核对与重试条件。返回保留现状、等外部、核对、同身份重试或确认终态。Host 执行证据保存、租约更新和同一笔提交。 |

恢复备份后，已登记派发代次的 Bash 工具仍要求核对回执匹配原代次。Host 核验设备能力及连接，再将该条件传给回执判定。

## 三条流程的实现验收

| 流程 | 验收步骤与结果 |
| --- | --- |
| 工具派发 | 先提交 `PLAN`，领取步骤并准备操作。缺授权时保留同一操作和参数。批准后以新尝试领取并取得一次许可。重复请求仅取得状态。验证一份有效许可对应一次实际调用。换回合对该资源再次发起写入时，未结操作继续约束派发。 |
| 长任务恢复 | 在工具执行中发布检查点并等待，或取得外部作业编号后释放领取。重启 Host，取回原 `runId`、`stepId`、检查点或作业引用，分配新尝试。旧尝试的报告被拒，原作业的匹配回执仍可处理。可继续计算使用检查点，已受理作业查询原身份。 |
| 失败兜底 | 分别在许可提交前、许可提交后但应答前、外部受理后中断。第一种可按原步骤重试，后两种只能在获得安全依据后重试。冲突或部分生效必须保留证据并约束后续写入。验证同连接其他资源的独立工作可继续，产物取回失败不会重新提交作业。 |

复用 `test/integration/authority.test.mjs` 的审批与冲突回执用例、检查点重启用例，以及 `test/e2e/gateway-recovery.test.mjs` 的未知发送、单次许可和重启用例。SDK 包外验收安装真实归档，注入调用方执行端口，观察同一合同的计划校验、成功、已知拒绝及未知结果。仅补充现有用例无法覆盖的跨运行资源保护和 SDK 独立安装回归。
