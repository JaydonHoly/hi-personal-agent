# Personal Agent 技术架构

本文件定义完整产品的模块归属、数据结构和事务边界。业务能力以扩展交付。安装、SDK、协作协议和生命周期见[扩展合同](specs/extensions.md)。并发、缓存和界面见[性能合同](specs/performance.md)。数据文件、系统配置和任务执行目录见[明文持久化合同](specs/storage.md)。产品范围见[产品设计](design/personal-agent.md)。外部调用和业务状态见 [API 合同](specs/API.md)及[状态机](specs/state-machines.md)。

## 运行方式

个人工作区在统一底座下运行。宿主入口提供工作台静态资源、同源 HTTP API 和 SSE，接入同一个权威事务进程。宿主管理入口负责启动、恢复和扩展管理。需要接入外部消息渠道时，再启用该渠道的网关扩展，通过相同的身份、授权和受理规则处理消息。客户端焦点、草稿和浏览位置保存在当前客户端。工作区接收在线焦点报告，用于归档计时。

服务使用仓库规定的 Node.js 版本和 TypeScript。每个工作空间使用 UTF-8 JSONL 保存权威提交。单个写入者校验关系与版本，把一次业务提交完整写入一行并同步文件。HTTP 处理、模型调用、大文件写入和设备调用在提交路径以外运行。状态快照与查询索引可从权威日志重建。系统私有配置文件位于运行数据目录。

任务步骤和计划检查时间保存在工作空间记录中。宿主调度到期且可领取的工作。事件读取、模型推理、文件解析、工具调用及结果核对由对应扩展承担。已公开的工业工具通过通用 MCP 连接器调用。原生软件和外部作业由提供方所在设备或服务管理。单机部署时各角色可以共用主机。受管部署按已认证的工作区隔离状态。权威日志和产物目录位于宿主控制的存储中。

## 包结构和依赖

产品、宿主、SDK 和随产品交付的扩展源码统一放在 `packages/`。每个顶层目录是一个 workspace 包。仓库级文档、验证和构建入口分别在 `docs/`、`test/` 和 `scripts/`。以下是目标目录结构。

```text
packages/
  personal-ui/
    src/{shell,state,contributions}/
  host/
    src/{runtime,transport,storage}/
    src/domains/{access,artifacts,events,execution,sessions,tasks}/
  protocol/
    schema/
    src/
  builtin/
    skills/{extension-creator,ind-bridge}/
    extensions/{agent-adapter,local-tools,mcp-connector}/
  channel-gateway/
  extension-sdk/
  agent-sdk/
  execution-sdk/
  gateway-sdk/
  client-sdk/
```

### 包依赖图

箭头指向被依赖的包。标有「产物」的箭头表示发布和装配依赖。运行时消息流见下文的数据流图。

```mermaid
flowchart LR
    UI["personal-ui · 产品界面"] --> C["client-sdk · 可复用客户端"]
    APP["外部应用"] --> C
    H["host · 统一底座"] -->|静态产物| UI
    H --> P["protocol · Schema 与编解码"]
    H --> E["extension-sdk · 宿主端口与生命周期入口"]
    E --> P
    H --> X["execution-sdk · 持久执行端口与逻辑"]
    E -.->|执行端口类型| X
    H -->|内置适配与装配| B["builtin · 内置 Skill 与扩展"]
    B -->|扩展产物| CG["channel-gateway · 产品渠道适配扩展"]
    B -->|创建与校验工具| E
    B -->|本机工具和 MCP 适配| E
    B -->|Agent 适配| A["agent-sdk · 单回合与模型能力"]
    H -->|工作区按摘要选装| O["外部扩展与固定版本 Skill"]
    O -->|进程扩展使用宿主端口| E
    CG --> E
    CG --> G["gateway-sdk · 渠道受理和投递"]
```

| 包 | 职责与依赖边界 |
| --- | --- |
| `personal-ui` | 浏览器应用。负责三栏界面、设备焦点、导航、草稿和界面贡献挂载。通过 `client-sdk` 连接宿主。 |
| `host` | 产品宿主。负责公开 HTTP 与 SSE、工作空间和扩展生命周期、认证、配置、资源调度及权威 JSONL 提交。用 `protocol` 校验消息和清单，用 `extension-sdk` 驱动受管适配入口，用 `execution-sdk` 对接执行端口。 |
| `protocol` | 共享 Manifest、消息封套、端口输入输出和工作记录。提供类型、运行时校验和帧编解码。宿主、扩展客户端和宿主内部状态所有者共用合同。 |
| `builtin` | 私有产品包。提供默认 Skill、扩展及其产物清单。宿主使用现有扩展注册和 Skill 目录装配。每个非核心实例按各自的 Manifest 和运行环境启动。 |
| `channel-gateway` | 产品的渠道适配扩展。通过 `extension-sdk` 接入宿主，通过 `gateway-sdk` 复用受理、投递和核对合同。作为独立构建单元供 `builtin` 装配。 |
| `extension-sdk` | 供扩展作者声明入口、使用类型化宿主端口和注入传输。共享协议来自 `protocol`。可选的执行上下文引用 `execution-sdk` 的类型。安装、权限和实例状态由宿主维护。 |
| `agent-sdk` | 提供单回合运行、上下文装配、模型适配及工具调用端口。Personal Agent 适配器注入已归属输入、工具端口和回合事件接收方。 |
| `execution-sdk` | 提供计划提交、领取、派发、回执和查询合同，以及计划与接续判定。调用方注入权威执行端口。Personal Agent 的执行域持有权威记录。见[执行 SDK 技术设计](specs/execution.md)。 |
| `gateway-sdk` | 提供 `receive` 和 `publish`。调用方注入受理、一次性派发授权及发送端口。渠道适配器负责平台身份和回复路由。 |
| `client-sdk` | 持有派生客户端状态。提供发送、命令、查询、订阅、断线恢复和受限挂载会话。Personal Agent 的适配实现走公开 HTTP API 和 SSE。外部应用可以注入传输、待发存储和渲染器。见 [Client SDK 设计](specs/client.md)。 |

四个业务 SDK 使用各自的公开类型和注入端口。通过 Personal Agent 宿主运行时，由适配层映射工作空间、协议消息和业务状态。`extension-sdk` 与 `protocol` 可独立打包，提供兼容宿主协议所需的合同。五个 SDK 的接口见 [SDK 合同](specs/sdk.md)。

### 内置资源与扩展

`builtin/skills/extension-creator` 使用 Extension SDK 的模板和校验。`builtin/skills/ind-bridge` 提供 IAP-SDK 独立发布资源的选装清单。工作区按摘要批准并安装完整的上游归档。宿主用相同的 Skill 目录登记身份和版本，按有效的回合或计划领取提供选中的内容。

`builtin/extensions/agent-adapter` 将已领取的对话回合交给 `agent-sdk`，通过宿主端口将输出归入原回合。当前适配由宿主在进程内加载，模型配置、凭据解析和工作领取校验由宿主提供。独立 SDK 唯一内置工具是 Bash。配对工作器收到执行域的一次性许可后运行脚本。`local-tools` 和 `mcp-connector` 是工具执行和 MCP 接入的目标位置。

插件可选地引用已登记的 MCP 连接、Skill 和上下文来源，也可提供版本固定的 Skill 或登记 UI 挂载位置。宿主从启用的 Manifest 构造贡献目录。工具继续走执行域的领取、派发和回执。上下文根据工作领取确定作用域。UI 描述绑定对象版本、启用代次和授权到期时间，前端在开放位置隔离挂载。适配器或贡献失效时，宿主撤下受影响的入口，原业务记录与通用详情继续可用。

### 宿主内的业务所有者

可信事务扩展随 `host` 构建。按域保留原有状态所有权和事务边界。

| `host/src/domains/` | 权威状态 |
| --- | --- |
| `sessions` | 会话、原文、范围、时间轴、回合与已提交片段。 |
| `events` | 订阅、来源游标、事件、处置与通知记录。 |
| `tasks` | 任务版本、当前执行、依赖计划、成果和归档。 |
| `execution` | 工作领取、尝试、外部操作、回执与核对。 |
| `access` | 业务授权和审批。宿主管理实际凭据。 |
| `artifacts` | 上传、产物版本、完整性和受授权读取。 |

跨域由宿主通过已登记的能力合同调用状态所有者。Tasks 的计划包含步骤依赖和状态。Execution 保存领取、操作和回执事实。Tasks 判断该事实对步骤和任务的影响。Events 根据明确办理条件和对应结果收口。Sessions 按已绑定的范围提供上下文。可信扩展保留原业务事务边界。外部扩展通过命令和持久事实协作。查询接口返回限于调用者权限的视图。

非核心扩展故障只撤下其能力路由及受影响的依赖。受影响的任务进入等待或核对。宿主控制面继续管理扩展和冻结派单。进程、权限、配额和前端回落的验收边界见[扩展合同](specs/extensions.md)。

### 现有目录归并

宿主位于 `packages/host`，六个可信事务域位于 `packages/host/src/domains/`，渠道扩展位于 `packages/channel-gateway`。包名、Manifest 身份、公开 URL 和工作空间存储路径沿用原合同。Agent 适配位于 `packages/builtin/extensions/agent-adapter`，独立 SDK 位于 `packages/agent-sdk`。

```mermaid
flowchart LR
    H["宿主 HTTP、SSE、实例和配置管理"] --> W["对应工作空间的唯一写入者"]
    W --> D["会话、事件、任务、执行、授权和产物所有者"]
    D --> J["JSONL 提交日志"]
    J --> P["内存查询索引与快照"]
    H -->|先核对连接、工作领取和权限| K["系统私有 config.json"]
    J -->|完整记录损坏| F["冻结该工作空间的受理和派发"]
```

## 前端工作台

三栏、焦点、工具过程和并排资源查看的实现合同见 [Personal UI 技术设计](design/personal-ui.md)。

客户端接口、请求调度、游标恢复和界面挂载见 [Client SDK 技术设计](specs/client.md)。

前端由 `packages/personal-ui` 提供。左侧事件和右侧用户任务默认可折叠。中间保留一个输入入口，按当前焦点显示普通对话、事件详情或任务对话。普通会话从中间顶部的历史入口找回。进度、待办和产物使用通用组件。详细步骤从原任务或事件展开。

| 前端模块 | 职责 |
| --- | --- |
| `shell` | 负责三栏、焦点、草稿与阅读位置、发送和返回。用同一组通用视图显示事件、任务、进度、执行详情和产物。 |
| `state` | 用 [Client SDK](specs/client.md) 提交命令、读取快照和订阅变更。工作台提供当前焦点和本地待发存储。SDK 固定发送锚点，管理派生缓存和已应用游标。 |
| `contributions` | 消费宿主的 UI 挂载描述。绑定当前对象版本和焦点，隔离挂载产物预览或任务详情。权限变化、授权到期、插件停用或对象切换时关闭原挂载并重新校验。 |

前端立即回显输入，以持久接收回执显示是否已发送。任务状态、权限判定和外部结果以宿主提交的状态为准。切换视图保留原草稿、回复及后台执行。SSE 断线后按工作区游标接续。对象快照只覆盖自身状态。

前端扩展业务视图时，先使用对应状态所有者的公开查询和变更记录。Agent 输出可引用同一批授权数据与产物版本。回合装配、凭据解析和数据扩展边界见 [Agent SDK 技术设计](specs/agent.md)。

界面贡献加载失败时，工作台回到通用详情。渠道网关暂不可用时，工作台继续使用宿主入口。宿主业务提交暂不可用时，前端保存待发输入并标注旧快照的时间，按实际权限展示可用操作。历史、长日志和重型预览按需加载，正文与进度按批次更新。具体隔离和验收见[前端性能合同](specs/performance.md)。

## 渠道网关与交互复用

渠道网关通过 `gateway-sdk` 复用输入受理和投递合同，渠道驱动负责主体映射和消息规范化。输入到达宿主后，由同一个会话与任务模型处理。渠道消息重发复用源消息身份。渠道线程用自身的已确认引用确定对象，浏览器焦点属于浏览器视图。接口和隔离规则见[渠道网关技术设计](specs/gateway.md)。

渠道的回复路线在受理输入时绑定。回合在创建时确定回复哪条输入。提交可投递的最终回复时，宿主在同一个事务中创建渠道投递记录。渠道回复和主动提醒共用持久投递和操作核对机制。渠道扩展停用后，宿主仍可查询已保存的输入、最终回复和投递结果。

普通工具、Skill 和声明式插件沿用工作台的输入、状态、决定和结果入口。新能力优先贡献通用视图能显示的数据。确有新的交互需求时，在原对象内增加局部预览或操作。同一外部动作的待确认、受理和结果在原记录中跟进。

## 数据流和提交点

执行端口、可复用规则与宿主的事务边界见 [Execution SDK 技术设计](specs/execution.md)。

`host` 提供逻辑上的命令与数据总线。浏览器通过公开 HTTP API 和 SSE 通信。受管扩展通过 `extension-sdk` 调用宿主端口，传输按 `protocol` 编解码。宿主在授权后发出工作领取，接收计划、回复片段、进度和回执。状态由各业务所有者提交，再发布订阅可见的增量。大文件和产物使用受权版本引用。

```mermaid
flowchart TD
    UI["personal-ui"] --> CLIENT["client-sdk"]
    CLIENT -->|公开 HTTP API| IN["host · 命令与事实入口"]
    CLIENT -->|位置、对象与版本| CATALOG["host · 启用清单、当前授权和贡献目录"]
    CATALOG -->|受权挂载描述| UI
    CATALOG -->|贡献缺失、过期或文件不可用| FALLBACK["通用对象详情与历史"]
    INSTALL["已审批摘要与 Manifest"] -->|验证包、启用并核对依赖| CATALOG
    PLATFORM["外部渠道"] --> GATEWAY["channel-gateway · gateway-sdk"]
    GATEWAY -->|extension-sdk 与内部协议| IN
    IN --> CHECK{"身份、结构和操作身份可校验？"}
    CHECK -->|失败或权威提交不可用| REJECT["按已确认状态返回 · 保留未受理输入身份或待核对回执"]
    CHECK -->|通过| TX["host · 权威事务和 JSONL 提交"]
    TX --> ACK["受理确认与可回放的视图变更"]
    ACK -->|SSE 与快照| CLIENT
    CLIENT -->|待发请求和原代次| STORE["调用方待发存储"]
    CLIENT -->|游标失效后取工作台和当前对象| IN
    IN -->|已授权的贡献描述| CLIENT
    CLIENT -->|受限挂载桥| RENDER["调用方渲染器"]
    RENDER -->|挂载失败或授权失效| UI
    CLIENT -->|增量与恢复快照| UI
    TX --> READY["host · 调度到期工作"]
    READY --> EXEC["execution-sdk · 执行计划与领取端口"]
    EXEC --> GRANT{"版本、领取、能力、授权和预算满足？"}
    CATALOG -->|活动连接、当前健康| GRANT
    GRANT -->|等待或拒绝| TX
    GRANT -->|对话回合| AGENT["builtin/agent-adapter · agent-sdk"]
    GRANT -->|受管回复或计划| WORKER["受管 Agent 扩展 · extension-sdk"]
    WORKER -->|按有效领取查询| CATALOG
    CATALOG -->|当前范围的历史、所选 Skill 和授权工具| WORKER
    AGENT <-->|注入的模型端口| MODEL["模型服务"]
    AGENT -->|回合片段、终态或 Bash 意图| IN
    GRANT -->|目标已有未核对操作| REVIEW
    GRANT -->|外部写入| FREEZE["事务：固定操作参数和派发授权"]
    GRANT -->|已授权的查询或计算| TOOL["工具或渠道适配器"]
    FREEZE -->|一次性许可| TOOL
    TOOL --> IO["本地工具、MCP 服务或外部渠道"]
    IO -->|有效回执或已核验结果| IN
    IO -->|确认未派发或可安全重试的读取故障| RETRY["按预算记录等待及唤醒条件"]
    IO -->|外部效果未知| REVIEW["保存待核对 · 按原身份查询"]
    IO -->|部分生效或产物缺失| IN
    RETRY --> TX
    REVIEW --> READY
```

| 事务 | 要一起提交的记录 |
| --- | --- |
| 接入用户输入 | 写入原文、发送锚点、幂等回执和待分配状态。提交后返回已接收。自然语言识别在此事务之后。 |
| 绑定输入 | 以输入编号条件写入唯一归属，必要时同时创建会话或任务。写入时间轴引用和变更行。 |
| 接入外部来源 | 在一页归一化事件提交后推进对应来源游标。事件、订阅命中、明确处理目标和通知计划保持一致。 |
| 派发外部动作 | 条件检查有效尝试、原任务版本、当前执行、控制状态、授权和预算。持久化派发状态后才允许调用。 |
| 接入回执 | 保存原始证据引用、操作状态及有效步骤结果。只有命中当前任务版本与当前执行时才更新当前结果。 |
| 发布产物 | 先验证已保存的文件大小和摘要，再写产物版本、执行引用与变更行。 |

提交路径内校验并追加相关状态变化。网络等待、文件扫描、模型响应和求解过程在提交路径以外进行。完成文件同步后才推送 SSE。订阅重新连接后可以重读持久变更。外部工具是否成功由其有效证据确定。

## 数据结构

### 扩展记录与工作绑定

| 表 | 字段 | 关键约束 |
| --- | --- | --- |
| `extension_installations` | `extension_id`, `package_version`, `package_digest`, `manifest`, `state`, `desired_enabled`, `config_version`, `blocked_reason?` | 主键 `(workspace_id, extension_id)`。包按摘要核验，状态由宿主管理。 |
| `capability_bindings` | `capability_id`, `contract_major`, `provider_extension_id`, `provider_version`, `binding_generation`, `state` | 主键包含工作区、能力、主版本和绑定代次。每个工作区、能力和主版本只有一个活动绑定。历史绑定供核对与审计。 |
| `extension_instances` | `instance_id`, `extension_id`, `provider_version`, `generation`, `placement`, `state`, `expires_at?` | 实例身份用于登记通信、健康与回收。领取还有独立的截止时间与身份。 |
| `extension_subscriptions` | `extension_id`, `consumer_key`, `filter`, `stream_epoch`, `applied_seq`, `status` | 状态型消费者在应用事实和推进其游标时共同提交。远程消费者按消息身份去重。 |

已登记步骤及调用保存 `capability_id`、契约主版本、选中的提供方与绑定代次。尝试记录实际领取实例及其代次。操作还保存原工具连接身份和参数摘要。路由变化不改写历史。非终态工作只有在明确的迁移与核对条件满足后才接续到新提供方。

### 通用字段和约束

- `Id` 为不透明 UUID。客户端为用户输入和命令生成身份。服务为业务对象、执行和动作生成身份。
- 时间列为 UTC Unix 毫秒。需要当地时间的订阅规则另存 IANA 时区。时间戳用于展示与期限，提交次序使用服务端单调序号。
- 持久记录包含 `workspace_id`。除工作区本身，单键 `id` 的唯一身份为 `(workspace_id, id)`。所有跨记录引用携带 `workspace_id`。下文 `FK` 表示提交时校验的引用关系，并省略该前缀。
- `seq` 和实体 `version` 使用非负十进制字符串。`task_revision_no` 是同一任务的需求版本号。`tasks.version` 是修改控制用的记录版本。
- 除 `?` 字段外，表中字段为必填。名称和身份是字符串，计数和时间为整数，布尔使用 JSON 布尔值。规则、输入和证据可使用带 `schema_version` 的 JSON 结构。需要过滤的值有独立字段。二进制内容和大日志使用产物版本引用。

### 工作区、对话和视图

| 表 | 字段 | 关键约束 |
| --- | --- | --- |
| `workspaces` | `id`, `owner_id`, `title`, `state`, `version`, `stream_epoch`, `next_seq`, `min_replay_seq`, `archive_after_ms`, `created_at` | 工作区有唯一权威提交者。空闲资源回收与 `state` 独立。`archive_after_ms` 是空间内的任务归档期限。`stream_epoch` 在恢复较早备份时换新。见[工作空间合同](specs/storage.md)。 |
| `devices` | `id`, `principal_id`, `kind`, `capabilities`, `revoked_at?` | `kind` 为 `client` 或 `worker`。绑定后按主体签发凭据。 |
| `scopes` | `id`, `kind`, `title`, `last_activity_seq`, `deleted_at?` | `kind` 为 `chat`、`event`、`task`。普通会话以此表为其对象。 |
| `client_views` | `id`, `device_id`, `focus_scope_id?`, `focus_seq`, `expires_at` | 一个视图对应一个编辑窗口。焦点序号递增。在线状态由服务计算。 |
| `inputs` | `id`, `client_view_id?`, `anchor_scope_id?`, `anchor_focus_seq?`, `source_connector_id?`, `source_message_key?`, `reply_route?`, `refs`, `text`, `received_seq`, `status`, `bound_scope_id?`, `bound_task_id?`, `request_digest` | 浏览器与外部渠道是两种互斥来源。`reply_route` 保存来源渠道对应的会话、适用的线程和被回复消息引用。渠道输入按 `(workspace_id, source_connector_id, source_message_key)` 去重。原文只存一份，归属从无到有提交一次。修正保留来源和关联。 |
| `timeline_entries` | `scope_id`, `seq`, `kind`, `record_id` | 主键为 `(workspace_id, scope_id, seq)`。`kind` 与 `record_id` 指向输入、回合、明确的决定或关联记录。 |
| `turns` | `id`, `scope_id`, `through_input_seq`, `reply_input_id?`, `task_id?`, `task_revision_no?`, `status`, `last_chunk_seq`, `context_refs`, `provider_ref?`, `deadline_at` | 同一范围至多一个处于 `RUNNING` 的前台回合。任务上下文与特定版本绑定。原回复输入在回合创建时确定。只有回复路线相同的等待输入可合入同一回复。 |
| `turn_chunks` | `turn_id`, `chunk_seq`, `text` | 主键为 `(workspace_id, turn_id, chunk_seq)`。回合封存后只读。 |

事件有一个 `event` 范围。用户发起的任务有一个独立 `task` 范围。事件发起的任务引用起始事件的范围，使用任务编号区分同一事件内的不同处理。打开空白页时 `focus_scope_id` 为 `NULL`。首条消息归入普通会话时才创建 `chat` 范围。活动历史按 `(kind, last_activity_seq, id)` 查询。

### 事件、任务和执行

| 表 | 字段 | 关键约束 |
| --- | --- | --- |
| `subscriptions` | `id`, `connector_id`, `task_id?`, `schedule`, `timezone`, `rule`, `grant_id?`, `source_cursor?`, `next_check_at?`, `expires_at?`, `poll_id?`, `poll_expires_at?`, `status`, `version` | 按 `(status, next_check_at)` 调度。一次轮询领取绑定当前游标，报告时核对领取和旧游标。规则编辑由 `version` 校验。 |
| `channel_checkpoints` | `connector_id`, `stream_key`, `cursor`, `version`, `updated_at` | 主键 `(workspace_id, connector_id, stream_key)`。由事件域管理，仅为需要游标的渠道保存。推进时校验有效接收实例代次及预期版本。 |
| `events` | `id`, `scope_id`, `connector_id`, `source_key`, `occurred_at`, `read_at?`, `disposition`, `payload_ref`, `version` | 唯一键 `(connector_id, source_key)`。一个事件范围只归一个事件。Agent 自主发现使用登记的内部来源身份。 |
| `subscription_hits` | `subscription_id`, `event_id`, `fired_at`, `rule_version`, `task_id?` | 主键 `(workspace_id, subscription_id, event_id)`。规则更新保留原命中记录。 |
| `event_tasks` | `event_id`, `task_id`, `purpose` | 主键 `(workspace_id, event_id, task_id, purpose)`。`purpose` 明确来源或办理关联。完成事件根据该办理关联和结果。 |
| `notifications` | `id`, `event_id?`, `turn_id?`, `channel_id`, `target_ref`, `target_key`, `reason_key`, `status`, `scheduled_at`, `claim_generation` | `event_id` 和 `turn_id` 恰有一个。分别以来源、渠道、目标键和原因唯一。目标引用冻结会话和适用的线程。外部发送关联操作身份。 |
| `tasks` | `id`, `home_scope_id`, `origin`, `origin_event_id?`, `title`, `current_revision_no`, `current_run_id`, `version`, `status`, `completed_at?`, `unfocused_since?`, `unarchived_at?`, `archived_at?` | `origin` 为 `USER` 或 `EVENT`。事件任务的 `home_scope_id` 等于起始事件的 `scope_id`。当前执行必须属于当前版本。归档独立于 `status`。 |
| `task_revisions` | `task_id`, `revision_no`, `objective`, `input_refs`, `constraints`, `acceptance`, `source_input_id?`, `created_at` | 主键 `(workspace_id, task_id, revision_no)`。写入后不可改。 |
| `runs` | `id`, `task_id`, `revision_no`, `mode`, `status`, `plan_digest?`, `budget`, `created_at` | FK `(task_id, revision_no)`。一次有意重跑使用新的 `run_id`。续接沿用原 `run_id`。 |
| `steps` | `id`, `run_id`, `step_key`, `kind`, `spec`, `required`, `status`, `wait_reason?`, `wake_at?`, `deadline_at?`, `checkpoint_ref?`, `claim_generation` | 唯一键 `(run_id, step_key)`。就绪和待唤醒状态建索引。计划确认后，依赖和输入规则固定。 |
| `step_dependencies` | `run_id`, `step_id`, `depends_on_step_id` | 两端属于同一执行。计划提交时校验无环。 |
| `attempts` | `id`, `step_id?`, `notification_id?`, `generation`, `purpose`, `worker_id`, `lease_token_hash`, `expires_at`, `status`, `started_at`, `ended_at?` | 两个所有者字段恰有一个，分别以所有者与 `generation` 唯一。续租和提交核对当前有效领取。 |
| `operations` | `id`, `step_id?`, `notification_id?`, `connector_id`, `action_kind`, `resource_key?`, `target_operation_id?`, `params`, `params_digest`, `approval_id?`, `grant_id?`, `status`, `dispatch_generation`, `external_ref?`, `outcome?`, `effect?` | 两个所有者字段恰有一个，分别唯一。每个步骤最多一个外部写操作。控制动作以 `target_operation_id` 指向原操作。同一资源的互斥写入以 `resource_key` 串行。 |
| `operation_receipts` | `id`, `operation_id?`, `connector_id`, `receipt_key`, `external_sequence?`, `evidence_ref`, `verified_at?` | 唯一键 `(connector_id, receipt_key)`。未知归属先保存证据，核对后关联。 |
| `execution_entries` | `run_id`, `seq`, `step_id?`, `attempt_id?`, `operation_id?`, `actor`, `kind`, `payload_ref` | 主键 `(workspace_id, run_id, seq)`。来源为真实状态变化，敏感参数在采集时脱敏。 |

所有当前版本和当前执行关联在同一批提交中完整建立，由写入者在追加日志前校验交叉引用。任务的主范围、起始事件关系和执行的版本归属是不可变的。回执提交后历史详情持续可查，当前结果更新受 `(task_id, current_revision_no, current_run_id)` 保护。

`steps.spec` 记录 `{ schemaVersion, action, connectorId?, inputRefs, outputKeys, resourceKey?, deadlineAt?, retryLimit, params? }`。`action` 是登记的模型、工具、人工等待或控制动作。`outputKeys` 对应需求版本的交付项。`inputRefs` 使用显式版本或同一执行中已声明的前置步骤产物。`params` 按连接器的登记结构校验。计划建立时验证输出引用、必需依赖和额度。可变工具参数在实际提交前冻结到 `operations`。

`runs.budget` 保存截止时间及本次执行允许的模型、工具、金额或求解资源额度。每次领取前核对适用额度。外部写入在派发事务中核对已经冻结的金额或资源上限，未确认的用量留到回执时结算。服务以自身时间判定领取和在线期限。默认工作领取有效 30 秒，工作器每 10 秒内续租。默认客户端在线焦点有效 60 秒，每 20 秒内续期。外部作业的等待期限由任务和连接器决定。

### 授权、产物和同步

| 表 | 字段 | 关键约束 |
| --- | --- | --- |
| `connectors` | `id`, `kind`, `credential_ref`, `capabilities`, `status`, `version` | 凭据字段引用系统私有配置项。能力包括回执查询、幂等期、取消、检查点与文件读写。 |
| `grants` | `id`, `principal_id`, `connector_id`, `resource_scope`, `actions`, `limits`, `expires_at?`, `revoked_at?`, `version` | 派发时查当前有效记录。撤销后可核验已发操作，所需权限按实际调用检查。 |
| `approvals` | `id`, `operation_id`, `params_digest`, `task_revision_no?`, `status`, `decided_by?`, `decided_at?`, `expires_at` | 只针对固定操作和参数。执行前核对有效状态、期限和适用的任务版本。 |
| `artifacts`、`artifact_versions` | 产物 `id`, `title`, `resource_scope`。版本 `id`, `artifact_id`, `sequence`, `sha256`, `size`, `mime`, `storage_key`, `producer_step_id?` | 唯一键 `(artifact_id, sequence)`。公开引用使用已发布版本。存储键由服务生成，读取重新校验当前权限。 |
| `uploads` | `id`, `owner_device_id`, `expected_sha256`, `expected_size`, `expires_at`, `published_version_id?` | 发布先校验内容。重复发布返回已建版本。未发布上传有独立期限。 |
| `command_receipts` | `principal_id`, `command_id`, `request_digest`, `status_code`, `response`, `committed_seq` | 主键 `(workspace_id, principal_id, command_id)`。同身份不同内容返回冲突。 |
| `workspace_changes` | `seq`, `kind`, `object_id`, `object_version?`, `payload`, `committed_at` | 主键 `(workspace_id, seq)`。同一事务的不同变更各分配一个 `seq`。事件流按 `seq` 正序读取。 |

索引覆盖工作台列表、范围时间轴、按当前版本读取任务执行、作业反查、待处理订阅、可领取步骤、待发通知及到期领取。列表及日志均以稳定排序键分页。备份覆盖一致的日志边界和产物版本清单。恢复较早备份时，发布新的 `stream_epoch` 并核对备份边界之后可能发生的操作。已知原身份和已提交结果继续查询。缺少证据的旧待发命令保留供核对，随后由用户明确决定实际下一步。
