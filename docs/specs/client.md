# Client SDK 技术设计

产品应用使用这些端口的方式见 [Personal UI 技术设计](../design/personal-ui.md)。

`packages/client-sdk` 提供可独立安装的客户端能力。它拥有待发请求、查询调度、派生缓存、变更应用和恢复状态。`personal-ui` 持有草稿、界面焦点、布局、阅读位置和实际渲染。Host 持有输入受理、业务状态、权限及可回放变更。Personal Agent 通过现有 [HTTP API 和 SSE](API.md) 接入。其他应用可以注入自己的传输、存储和渲染端口。

## 模块与依赖

```mermaid
flowchart LR
    UI["personal-ui · 界面、草稿和焦点"] --> SDK["client-sdk · 请求、同步和恢复"]
    APP["外部应用 · 自有界面"] --> SDK
    SDK <-->|可注入的 HTTP 和 SSE 传输| H["Host · 受理、查询、提交和授权"]
    SDK <-->|只保存可恢复的本地待发记录| L["调用方的本地存储"]
    H -->|已授权的贡献描述| SDK
    SDK -->|受限挂载会话| M["调用方的渲染器"]
    M -->|不可用或已过期| FALLBACK["产品通用界面"]
```

SDK 核心由输入与命令、查询与缓存、变更订阅三个内部部分组成。UI 挂载是按需加载的入口。一个 SDK 实例在同一时刻只保持一个工作空间的活动变更流。打开、关闭和切换视图沿用宿主的焦点接口。释放客户端连接会释放浏览器侧资源，宿主继续持有任务和回合状态。

## 最小公开接口

`ClientScope` 来源于调用方已绑定的身份和工作空间。`principalKey` 是本地隔离键。权限代次由调用方据当前授权建立，收到授权变化时更新或使受影响范围失效。凭据由传输适配器供给。同一个 `inputId` 或 `commandId` 在生成时冻结工作空间、请求内容和发送锚点。序号和版本用十进制字符串，所有比较保持整数精度。

```ts
export type Cursor = Readonly<{ streamEpoch: string; seq: string }>;
export type ClientScope = Readonly<{
  principalKey: string; authorizationGeneration: string; workspaceId: string; viewId: string;
}>;
export type Focus = Readonly<{ scopeId: string | null; focusSeq: string }>;
export type Ref = Readonly<{ kind: string; id: string; versionId?: string }>;
export type Input = Readonly<{
  inputId: string; text: string; refs: readonly Ref[];
  target?: { scopeId: string; taskId?: string; expectedVersion?: string };
}>;
export type Command = Readonly<{
  commandId: string; type: string; targetId?: string; expectedVersion?: string; args: unknown;
}>;
export type InputReceipt = Readonly<{
  inputId: string; status: 'RECEIVED' | 'NEEDS_TARGET' | 'BOUND'; receivedSeq: string;
  boundScopeId?: string; boundTaskId?: string; boundWorkspaceId?: string;
}>;
export type CommandReceipt = Readonly<{
  commandId: string; status: 'APPLIED' | 'ACCEPTED'; targetId?: string; version?: string; changeSeq?: string;
  linkId?: string; pairCode?: string;
}>;
export type Pending = Readonly<{ scope: ClientScope; streamEpoch?: string } & (
  | { kind: 'input'; input: Input; focus: Focus }
  | { kind: 'command'; command: Command }
)>;

export type Query = Readonly<{
  key: string; args: Readonly<Record<string, unknown>>; objectKey?: string;
  cursor?: string; limit?: number;
}>;
export type Snapshot<T> = Readonly<{ streamEpoch: string; asOfSeq: string; value: T; nextCursor?: string | null }>;
export type Change<T> = Readonly<{
  seq: string; kind: string; objectId: string; scopeId?: string; version?: string; data: T;
}>;
export type StreamFrame<T> =
  | { kind: 'opened' }
  | { kind: 'change'; cursor: Cursor; change: Change<T> }
  | { kind: 'reset-required' }
  | { kind: 'too-large' }
  | { kind: 'closed'; reason: 'unavailable' | 'unauthenticated' | 'forbidden'; retryAfterMs?: number };

export type ServerResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'rejected'; code: string; currentVersion?: string }
  | { kind: 'unavailable'; retryAfterMs?: number }
  | { kind: 'unknown'; retryAfterMs?: number };

export interface ClientPort<Board, Page, Delta> {
  workbench(scope: ClientScope, signal: AbortSignal): Promise<ServerResult<Snapshot<Board>>>;
  query(scope: ClientScope, request: Query, signal: AbortSignal, floor?: Cursor): Promise<ServerResult<Snapshot<Page>>>;
  submitInput(pending: Pending & { kind: 'input' }, signal: AbortSignal): Promise<ServerResult<InputReceipt>>;
  inputStatus(scope: ClientScope, inputId: string, signal: AbortSignal): Promise<ServerResult<InputReceipt>>;
  command(pending: Pending & { kind: 'command' }, signal: AbortSignal): Promise<ServerResult<CommandReceipt>>;
  reportFocus(scope: ClientScope, focus: Focus, signal: AbortSignal, streamEpoch?: string):
    Promise<ServerResult<Focus & { expiresAt?: string }>>;
  openChanges(scope: ClientScope, after: Cursor, signal: AbortSignal): AsyncIterable<StreamFrame<Delta>>;
  download?(scope: ClientScope, versionId: string, sink: WritableStream<Uint8Array>,
    signal: AbortSignal): Promise<ServerResult<void>>;
  queryObjectKey?(query: Query): string | undefined;
  affectsQuery?(query: Query, change: Change<Delta>, snapshot?: Snapshot<Page>): boolean;
  mergeQuery?(query: Query, snapshot: Snapshot<Page>, changes: readonly Change<Delta>[]): Snapshot<Page> | undefined;
}

export interface PendingStore {
  load(scope: ClientScope): Promise<readonly Pending[]>;
  put(request: Pending): Promise<void>;
  remove(request: Pending): Promise<void>;
}

export type Connection = 'IDLE' | 'RESTORING' | 'CATCHING_UP' | 'LIVE' | 'BACKOFF' | 'PAUSED';
export type Submission = 'QUEUED' | 'SENDING' | 'VERIFYING' | 'CONFIRMED' | 'REJECTED' | 'NEEDS_REVIEW';
export type ClientNotice<Board, Delta, Page = unknown> =
  | { kind: 'connection'; state: Connection }
  | { kind: 'workbench'; snapshot: Snapshot<Board> }
  | { kind: 'query'; query: Query; focus: Focus; result: ServerResult<Snapshot<Page>> }
  | { kind: 'changes'; items: readonly Change<Delta>[]; appliedThrough: Cursor }
  | { kind: 'invalidated'; code: string; objectKey?: string; query?: Query }
  | { kind: 'sync-error'; code: string }
  | { kind: 'submission'; request: Pending; state: Submission; code?: string;
      receipt?: InputReceipt | CommandReceipt };

export declare function createClient<Board, Page, Delta>(options: ClientOptions<Board, Page, Delta>): {
  open(scope: ClientScope, focus: Focus): Promise<void>;
  setFocus(focus: Focus): void;
  send(input: Input): Promise<Submission>;
  command(command: Command): Promise<Submission>;
  query(request: Query, options?: { signal?: AbortSignal; priority?: 'visible' | 'prefetch' }): Promise<ServerResult<Snapshot<Page>>>;
  download(versionId: string, sink: WritableStream<Uint8Array>,
    options?: ReadOptions): Promise<ServerResult<void>>;
  subscribe(listener: (notice: ClientNotice<Board, Delta, Page>) => void): () => void;
  mount(scope: MountScope, port: UiPort, renderer: Renderer, signal?: AbortSignal): Promise<MountResult>;
  restore(): Promise<void>;
  close(): void;
  stats(): ClientStats;
};
```

### 传输与接入

包入口 `@personal-agent/client-sdk` 接收注入端口。子入口 `@personal-agent/client-sdk/http` 提供 `createHttpTransport`。可选的 `ClientOptions` 包含 `pendingStore`、预算覆盖、控制命令登记、当前对象查询映射和挂载命令绑定。调用方的本地存储按主体、工作空间、写入种类与请求身份原子更新，保留请求原视图。SDK 只在匹配的授权代次下激活待发记录。

| 端口 | Personal Agent 映射 |
| --- | --- |
| `workbench`、`query` | 使用工作台、时间轴、回合片段、执行详情和产物查询。传输适配按实际响应归一分页。`Query.key` 绑定登记的读方法和参数。 |
| `submitInput`、`inputStatus` | 使用 `POST /inputs` 和 `GET /inputs/{inputId}`。以宿主回执或同一输入的已提交变更确认受理。 |
| `command`、`reportFocus` | 用 `POST /commands` 提交业务操作，以 `PUT /views/{viewId}` 报告焦点。焦点合并只适用于同一视图尚未发送的焦点报告。 |
| `openChanges` | 使用 `GET /changes?after={epoch:seq}`。收到可用流的响应头后发出 `opened`，随后交付变更。将 `410` 和 `reset-required` 归一为恢复信号。重连由 SDK 使用已应用游标发起。 |
| `pendingStore` | 由宿主应用提供允许使用的本地存储。省略时使用内存，待发状态随本次客户端实例存续。 |

SDK 核心依赖上述端口。HTTP 适配器遵守公开协议和当前工作空间地址。产品包提供身份、浏览器持久化策略和页面渲染。关闭或切换工作空间后，以连接代次隔离迟到的异步工作。

传输可实现 `queryObjectKey` 归一对象身份，并通过 `affectsQuery` 声明变更与页的依赖。显式对象身份须与传输的查询寻址匹配。可实现 `mergeQuery` 将覆盖点之后的增量合入一页，合并函数返回该页新覆盖点。合并不可用时 SDK 使该页失效，按预算重读。对象读取被明确拒绝时，清理该对象的页、在途读取和挂载。页请求的 `floor` 表示请求开始前已知的应用游标。HTTP 适配器仅对没有快照序号的权威读取使用它作为覆盖下界。工作台和变更流决定当前工作空间代次。

## 发送和同步状态机

调用方为用户的发送动作分配 `inputId` 并立即回显原文。SDK 先保存本地待发记录，再发网络请求。有当前可信工作空间代次时固定该代次。重建该工作空间时保留最后已知代次，写入等待受信快照。首次离线发送尚无代次时等待受信快照，首次发送前绑定该代次一次。已绑定请求始终保留原代次。更新焦点、重试和重连都使用原请求内容。

| 当前和信号 | 下一步 |
| --- | --- |
| `QUEUED`，可用发送额度且具备工作空间代次 | `SENDING`，使用原请求身份。 |
| `SENDING`，收到 `202` 或同一输入的已提交变更 | `CONFIRMED`。用原 `inputId` 合并本地回显和服务端记录。`RECEIVED`、`NEEDS_TARGET` 和 `BOUND` 是 Host 的业务归属状态。 |
| `SENDING`，已确认未受理且收到限流或暂不可用 | 按等待预算回到 `QUEUED`，保留原发送身份。 |
| `SENDING`，请求中断，应答或提交未知 | `VERIFYING`。输入先按 `inputId` 查询，命令按 `commandId` 使用原请求核对。只有原代次允许时才按原请求重投。 |
| `VERIFYING`，恢复备份后 Host 返回 `RECOVERY_REQUIRED` | `NEEDS_REVIEW`。保留原请求及归属。用户明确重新发送时生成新身份。 |
| `SENDING`，Host 明确拒绝 | `REJECTED`。显示原因和可用操作。编辑后重新提交时生成新身份。 |

ServerResult 的 `unavailable` 用于已确认未受理的暂时故障。`unknown` 表示可能已提交。查询得到的 `404` 只表示当前无可访问记录。重复命令或输入经过 Host 的权限、幂等和代次校验。`input.changed` 按 `objectId` 识别已持久受理的输入；缺失字段通过查询补齐。SSE 确认先于 HTTP 回包时，晚到结果不能反转本地已确认状态。

```mermaid
flowchart TD
    UI["用户发送 · 固定身份和焦点"] --> Q["SDK 保存待发记录并回显"]
    Q --> IN["Host · 权限与幂等检查"]
    IN --> TX["持久提交输入"]
    TX -->|202 或已提交变更| ACK["按原 inputId 确认"]
    TX -->|应答丢失| CHECK["按原身份核对"]
    CHECK -->|代次失效且结果未知| REVIEW["保留待核对输入"]
    CHECK -->|查到受理结果| ACK
    TX --> SSE["SSE · 已提交事实"]
    SSE --> APPLY["有界、按序应用到对象投影"]
    APPLY -->|断线或接收队列已满| RESUME["从最后已应用游标续接"]
    RESUME -->|游标有效| SSE
    RESUME -->|410 或 reset-required| SNAP["重取工作台 · 并发恢复当前对象"]
    SNAP -->|工作台游标| SSE
    APPLY -->|按对象合并通知| RENDER["personal-ui · 渲染当前视图"]
```

连接状态从 `IDLE` 进入 `RESTORING`，先取得工作台快照。用该快照的工作空间游标进入 `CATCHING_UP`。收到 `opened` 且本地已收增量应用完成后进入 `LIVE`，空流同样可以就绪。已连接后断流进入 `BACKOFF`，按有上限并带抖动的退避重建。登录失效或权限丢失进入 `PAUSED`，停止对应读写并释放授权视图。调用方重新获得可信授权后使用 `open`。快照越过已耗尽核对预算的输入时，按原身份再查一次回执。

重取工作台时关闭旧流，替换覆盖到工作台 `asOfSeq` 的列表和状态。SDK 以工作台游标开启新流，同时请求当前对象详情。对象查询的 `asOfSeq` 只覆盖该对象及返回的页面。读取期间到达的增量在同一内存预算下暂存，响应回来时用较新增量合并。超过预算时使相应查询失效，按新位置重读。当前视图按焦点序号校验响应。同步中其他对象继续按工作空间游标应用变更。

按同代次序号去重并应用变更。对 `input.changed`、`turn.chunk` 和授权变化执行对应的受理合并、片段追加与视图撤销。其他增量按对象身份和版本更新已覆盖的视图或使对应查询失效。需要重读时只更新受影响的对象。SDK 在成功合入本地视图后推进 `appliedThrough`。客户端独立记录这条游标，传输层已读位置只用于诊断。进程重启后只有恢复了与该游标对应的投影，才从持久保存的游标续接。内存投影缺失时先重建快照。草稿与待发记录按有效身份恢复。

## 分页、缓存、并发和背压

首屏拉取工作台摘要与当前对象首屏。历史、执行详情、回合片段和重文件预览按需读取。现有列表以 `nextCursor` 或历史 `before` 分页，默认 30 条，上限 100 条。缓存标记分页范围和 `asOfSeq`。页面重叠按原记录或片段身份去重。较新对象版本和已提交正文保持可读，异步旧页返回时按其覆盖范围合并。大产物通过授权内容入口读取，客户端状态保存引用和摘要。

调用方使用 `mergePageItems` 按记录或片段身份拼接页面。内容读取由 `download` 流式写入调用方的目标，消费完成前保留一个共享读取槽。失效通知给出受影响的页或整个视图。订阅回调同步接收一批变更，渲染调度由调用方管理。

缓存键包含身份、权限代次、工作空间、流代次、查询参数与对象版本。一个进程内共享相同只读请求。订阅者离开时解除其等待，所有订阅者离开才取消共同请求。用条目数和解码内容字节数限制派生缓存并按最近使用顺序淘汰。失效缩小到受影响对象。切换身份、撤权和代次变化时清理相应缓存与挂载。待发记录使用独立预算。

以下是单 SDK 实例的缺省预算。调用方可以按部署覆盖。验收记录实际传输量、队列和内存峰值。

| 资源 | 缺省 | 超限处理 |
| --- | --- | --- |
| 活动变更流 | 1 条 | 切换工作空间关闭旧流。每个模块从同一实例订阅投影。 |
| 控制、普通写和读槽 | 紧急控制 1，普通写 1，读取共享 2 | 停止等控制保留独立槽位。读取优先当前页面，预加载最多使用一个读槽。旧视图和低优先级读取可以取消。 |
| 等待开始的读取 | 32 项 | 合并重复只读请求。超限先丢弃预取并交回明确的暂不可用状态。 |
| 派生缓存 | 256 项且逻辑内容最多 16 MiB | 淘汰不在当前视图的旧页。超过缓存预算的单个结果通过分页或独立产物查询消费。 |
| 待发请求 | 64 项且逻辑内容最多 1 MiB | 在总额度中为紧急控制保留 1 项和最多 16 KiB。保留已经入队的身份。新增内容留在产品草稿并可见提示。 |
| 增量队列及恢复合并缓冲 | 共 256 条且 1 MiB | 关闭拥堵流，从 `appliedThrough` 恢复。持续无法接续时退避并重建快照，保留控制路径。 |
| 单次增量应用 | 至多 32 条或到 4 毫秒让出执行 | 下批继续处理。按对象合并通知，正文和回执仍按顺序应用。 |

传输适配器保留 SDK 的并发槽隔离。停止、暂停、取消等控制命令按已登记类型获得紧急槽。工作台和插件共享实例请求预算。同源的大型内容传输最多使用一个读槽，独立内容服务使用其自身预算。预览和下载保持可中止。宿主限流时按 `retryAfterMs` 或有上限的抖动退避。超限的单个消息如果无法通过分页或快照恢复，暂停该流并报告同步错误，保留已应用游标和现有控制能力。

## 插件 UI 挂载

挂载入口候选在启用时注入客户端。Host 解析对象、授权、扩展版本和插槽适用性，提供可用贡献的描述。`personal-ui` 选择实际渲染位置。SDK 建立一次挂载会话，通过已有受控查询和标准命令提供数据交互。声明式视图由产品渲染；可执行视图由调用方提供受隔离的渲染器。见[前端扩展合同](performance.md)。

```ts
export type MountScope = Readonly<{
  client: ClientScope; focus: Focus; slot: string; object: Ref; objectVersion?: string;
}>;
export type Contribution = Readonly<{
  id: string; revision: string; slot: string; mode: 'declarative' | 'isolated';
  contentRef: string; queries: readonly string[]; commands: readonly string[];
}>;
export interface UiPort {
  resolve(scope: MountScope, signal: AbortSignal): Promise<ServerResult<readonly Contribution[]>>;
}
export interface UiBridge {
  query(request: Omit<Query, 'objectKey'>, signal?: AbortSignal): Promise<ServerResult<unknown>>;
  command(request: Readonly<{ type: string; args: unknown }>): Promise<Submission>;
}
export interface Renderer {
  mount(contribution: Contribution, bridge: UiBridge, signal: AbortSignal): Promise<() => void>;
}
export type MountResult = { kind: 'mounted'; dispose: () => void } | { kind: 'fallback'; code: string };
```

一次挂载的身份绑定工作空间、对象及版本、焦点序号、插槽和贡献版本。状态为 `RESOLVING → MOUNTING → MOUNTED`。焦点、权限或贡献版本变化时先关闭旧桥接并取消未完成加载，再释放渲染器。旧装配迟到完成时立即释放其资源。加载、挂载或授权失败进入 `FALLBACK`，显示宿主发布的通用状态和允许的操作。桥接把允许的查询和命令绑定已有对象范围，按命令合同填充目标、版本及新 `commandId`。Host 继续校验每个请求的权限。

贡献查询的 `args` 由 SDK 从对象引用填充。渲染器可给出分页参数。附加挂载命令由调用方提供显式参数绑定，绑定器校验参数和对象范围。

UI 目录通过 `UiPort` 注入。Personal Agent 工作台用现有 `GET /ui-contributions` 查询授权描述。收到宿主的 `access.changed` 且 `data.kind` 为 `extension-contributions` 时，SDK 释放旧挂载，工作台重新解析贡献并按授权期限管理渲染。见 [宿主挂载接口](API.md#查询)。

## 四类场景与验收

| 场景 | 通过条件 |
| --- | --- |
| 输入受理 | 在 A 发送后立即切到 B。丢弃一次 HTTP 回包，继续接收已提交变更，随后重连。A 中保留同一输入和回执。B 焦点保持，重复发送原身份只有一次受理。 |
| 断线恢复 | 断在已解析但尚未应用的增量处。从已应用游标重连，补齐正文和回执，去除重复。再触发 `410` 或 `reset-required`，恢复快照并合并获取期间的变更。旧备份代次的未知输入保留待核对。 |
| 插件挂载 | 给任务 A 的插槽发授权描述，令其渲染器迟到，再切到 B 并撤销 A 的许可。A 的端口关闭，迟到组件释放，B 使用自己的描述。加载失败显示通用详情。 |
| 大数据与混合并发 | 沿用同空间三客户端、四活跃后台步骤的参考负载，加入长历史、并行查询、预览和慢订阅。核对请求合并、控制槽保留、缓存与流队列上限、丢弃后恢复，以及无重复受理。性能指标见[性能合同](performance.md)。 |

现有 Host 回归覆盖输入持久受理与重放、备份换代、切换时的归属和混合并发持久受理。实现后用真实 Host 验证 SDK 的端口，并在同一并发模型下测客户端预算和游标恢复。用注入渲染器测试挂载、撤销和通用回退。外部安装验收使用打包产物，验证在仓库外应用中注入传输和渲染器即可接入。
