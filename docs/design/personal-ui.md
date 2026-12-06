# Personal UI 技术设计

`packages/personal-ui` 是 Personal Agent 的浏览器应用。交互与视觉以[可操作原型](personal-ui-prototype.html)为准。正式界面通过 `@personal-agent/client-sdk` 与 Host 协作。Host 提供真实的受理、权限、任务、产物和扩展状态。前端用当前对象和这些状态组织时间轴及查看器。

## 模块与依赖

```mermaid
flowchart LR
    SHELL["personal-ui · shell<br/>三栏、焦点、草稿和阅读位置"] --> VIEW["state · SDK 通知到界面投影"]
    VIEW <-->|公开 client-sdk 端口| SDK["client-sdk · 发送、查询、恢复和挂载"]
    SDK <-->|同源 HTTP 与 SSE| HOST["Host · 持久受理、状态和授权"]
    SHELL --> DETAIL["contributions · 对话旁的资源查看器"]
    DETAIL -->|当前对象与版本| SDK
    SDK -->|授权描述或失效通知| DETAIL
    DETAIL -->|挂载不可用| BASIC["通用内容查看器"]
```

| 位置 | 责任 |
| --- | --- |
| `src/shell/` | 同一对话工作区中的事件栏、时间轴、任务栏。负责焦点、返回、历史、输入区、折叠和阅读位置。 |
| `src/state/` | 创建 Client SDK 实例和 HTTP/SSE 适配器。按已提交的通知更新前端投影，传入本地待发存储。 |
| `src/contributions/` | 以资源身份打开并排查看器，匹配通用视图或宿主授权贡献，负责挂载和卸载。 |

应用维护一个活动 Client SDK 实例。产品包构建静态页面、样式和浏览器可加载的 ESM 产物。宿主通过已有 `staticDirectory` 提供同源页面。构建时解析 SDK 的包入口并随产物提供，其他工作区包和私有配置由宿主运行时管理。

启动方提供已认证的 `pa_session`、同源写入所需的 CSRF 头，以及调用方从可信配置获得的 `ClientScope`。静态产物只包含应用代码和界面资源。验收夹具使用隔离 Host 和独立浏览器上下文准备会话。应用访问失败时显示真实授权状态，并保留当前草稿。

## 三栏与布局

| 区域 | 显示及操作 |
| --- | --- |
| 左侧事件 | 显示外部与 Agent 发起的事件。通过 `eventItems` 和 `events` 查询。点击取列表项的 `scopeId` 并打开原事件，未读事件另提交 `event.read`。仅查看时保留原归属。 |
| 中间时间轴 | 一次显示一个普通会话、事件范围、用户任务或空白草稿。顶部提供对象标题、返回和对话历史入口。底部是两行起步的输入区，发送目标、引用和执行控制位于输入区底部。 |
| 右侧任务 | 显示 `origin=USER` 的任务。通过 `taskItems` 和 `tasks` 查询。最近与归档使用 Host 的 `recent`、`archived` 条件。点击取 `scopeId` 或已查询的 `homeScopeId`。事件关联的执行仍从原事件查看。 |
| 并排查看器 | 在用户点开报告、文件、曲线或日志时打开。查看内容与输入框同时可用。查看器选择独立于当前会话焦点。 |

左右栏是同一对话工作区的组成部分。默认左侧可见、右侧收起。两侧可分别折叠，空出的宽度给时间轴。窄屏使用临时抽屉，尊重用户折叠状态。参考原型的 1200px 任务栏、760px 事件栏和 960px 并排查看器断点。窄屏查看器落在对话下方；短横屏仍可并排。点击视口外的查看内容时使之可见。

侧栏保留标题、来源或状态和未读标记。视觉使用原型的亮白、浅蓝灰和淡蓝点缀。输入区从两行开始，随内容增长且有高度上限。新消息、流式新增文字和查看器入场使用短动效，系统减弱动效设置时保留即时渲染。控件支持键盘操作，展开抽屉时阻止底层输入区接受操作。

## 焦点、输入与客户端对接

使用 `createClient` 和 `createHttpTransport`。先注册 `client.subscribe`，再 `client.open(scope, focus)`。`scope` 使用已知的 `principalKey`、`authorizationGeneration`、`workspaceId` 和 `viewId`。`focus` 包含 `scopeId` 与单调递增的 `focusSeq`。本设备的草稿、阅读锚点、展开的工具组和选中的查看资源以主体、工作空间和会话范围为键。空白草稿使用本地草稿 ID 作为范围键，Host 焦点为 `scopeId=null`。

```ts
import type { Focus } from '@personal-agent/client-sdk';

type ViewTarget = { kind: 'blank'; draftId: string } | { kind: 'scope'; scopeId: string };
type ViewerResource =
  | { kind: 'artifact'; artifactId: string; versionId: string }
  | { kind: 'turn'; turnId: string; operationId?: string }
  | { kind: 'run'; runId: string; revisionNo: string }
  | { kind: 'task'; taskId: string; version: string };
type ReadingAnchor = { recordId: string; offsetPx: number };

type WorkbenchView = {
  target: ViewTarget;
  focus: Focus;
  rails: { eventsOpen: boolean; tasksOpen: boolean };
  viewer?: { resource: ViewerResource; generation: number };
};
```

```mermaid
flowchart TD
    SELECT["打开事件、任务、历史或新对话"] --> SAVE["UI 保存原草稿、阅读锚点和查看状态"]
    SAVE --> FOCUS["UI 更新焦点和焦点序号"]
    FOCUS --> SDK["client.setFocus · 取消旧读取与挂载"]
    SDK --> SNAP["query 通知 · 当前范围快照与变更"]
    SNAP -->|焦点仍匹配| V["渲染当前时间轴和草稿"]
    SNAP -->|异步结果已过期| CACHE["保持原对象归属 · 仅更新对应数据"]
    V --> SEND["client.send · 固定输入身份、锚点与引用"]
    SEND --> ACK["Host 回执和 SSE 更新原对象"]
    V --> REF["打开文件或执行记录"]
    REF --> MOUNT["并排查看 · 授权版本资源或插件"]
    MOUNT -->|失效或撤权| FALLBACK["卸载旧内容，显示通用可读状态"]
```

### SDK 通知与应用动作

| 接口或通知 | 应用行为 |
| --- | --- |
| `client.open`、`setFocus` | 切换前保存原草稿及阅读位置，递增焦点序号。`setFocus` 取消旧范围的前台查询和挂载，SDK 的默认 `focusQuery` 读取当前 `scope`。UI 用 `query` 通知填充时间轴。 |
| `workbench`、`query` | 工作台快照填充列表。范围快照只覆盖对应范围与页面。只把与当前 `focusSeq` 匹配的结果放进中间视图。 |
| `client.query` | 展开历史、步骤、回合片段或产物时按需查询。沿用已注册的 `events`、`tasks`、`chats`、`scope`、`turn.chunks`、`task.runs`、`run.trace`、`input` 和 `artifact.version`。后续页透传 `nextCursor`，用 `mergePageItems` 按原记录身份去重。 |
| `client.send`、`submission` | 为一次发送分配 `inputId`，附引用和适用目标版本。立即回显，后续按同一身份合并 SDK 和 Host 的状态。已确认后按 `boundScopeId` 开启或更新原范围。 |
| `client.command` | 事件已读、归档、恢复、停止回复等使用既有命令。每次用户操作分配自己的 `commandId`。停止固定当前 `turnId`。暂停或取消任务固定任务 ID、执行 ID 与适用版本。命令结果的身份和版本从匹配 `commandId` 的 `submission.receipt` 读取。 |
| `changes`、`invalidated`、`sync-error` | 应用已合并的有序增量。只刷新受影响的对象和视图。清掉撤权或失效的投影与挂载。连接失败显示 SDK 已知状态，保留当前草稿及待核对请求。 |
| `client.restore`、`close` | 通过 SDK 恢复待发和变更。释放视图时关闭本地连接与资源，后台工作继续由 Host 管理。 |

已收纳对象按本地阅读锚点恢复。新对话先显示独立空白草稿，收到 Host 的真实 `BOUND` 后才出现正式范围；页面仍在原草稿和原发送焦点时才自动打开该范围。A → B → A 的两次 A 有不同焦点序号。旧回执更新原输入。Host 返回 `NEEDS_TARGET` 时在原发送位置展示待确认归属，选择后使用 `input.resolve`；跨空间继续按公开协议授权和关联。

事件内继续讨论沿用事件范围。用户另起任务时，可通过右侧「新建任务」提交现有 `task.create` 命令。显式创建使用填写的原目标和引用。收到任务身份后查 `task.runs` 取得主范围，仍处于原创建界面时打开该任务。普通输入继续使用 `client.send` 让 Host 归属，两条入口分别提交一次。

## 工具过程和阅读位置

对话首先显示用户原话、Agent 正文及可点击的资源。把属于同一回合或同一执行的工具过程收在一条默认折叠的记录里。展开后列出可核对的步骤、结果和原记录入口。时间轴中的工具、回执和状态以现有记录为准。上下滚动阅读历史时保存稳定的行锚点与偏移。用户接近底部时随新增正文滚动。查看旧内容时保留阅读位置，显示回到最新的操作。

| 显示内容 | 数据来源与身份 |
| --- | --- |
| 原话和回复 | `scope.timeline` 的 `recordId` 与 `seq`。原话引用使用 `input` 查询；回复正文从 `turn.chunks` 取已提交片段。实时片段按 `turnId` 和 `chunkSeq` 合并。 |
| 对话内工具 | 使用 `turn.chunks.operations`。按 `turnId` 加 `operationId`，或在操作创建前按已知 `callRef` 识别同一动作。展示实际状态、效果、失败原因和证据。 |
| 长任务执行 | 使用 `task.runs` 与 `run.trace`。折叠组绑定 `runId`，步骤以实际 `stepId` 去重。旧执行及参考产物保留需求版本和执行标识。 |
| 只有摘要或查询未加载 | 展示「查看执行记录」或当前可核实的状态。按需加载详细记录。 |

展开状态属于 UI，按 `scopeId` 和回合或执行标识保存。流式更新保留当前展开状态及其内部键盘焦点。点击报告、工具日志或产物时，创建资源查看意图，保留时间轴焦点。回复停止、任务暂停和原作业取消分别使用原控制命令和对象身份。

## 并排详情与插件挂载

查看器采用稳定的资源身份。资源可以是产物版本、指定回合的工具记录或指定执行的日志。每个会话保存自己的当前资源页签。关闭、切换对象或切换资源时释放旧视图；旧异步装配结束后立即清理。对话、草稿和现有回复保持可用。

| 内容 | 查看方式 |
| --- | --- |
| 报告、文本与日志 | 由通用查看器显示 Markdown、只读文本和分页日志。通用 Markdown 过滤原始 HTML。 |
| 表格、图像或其他产物 | 查询 `artifact.version` 获取版本与类型。按需用 `download` 流式取内容，预览服从读取预算。显示受权的摘要和下载入口供回落。 |
| 插件预览 | 根据对象类别为 `task.detail` 或 `artifact.preview` 请求 Host 授权描述。描述按对象版本、扩展 ID、代次和期限使用。 |

挂载调用统一使用 `client.mount(MountScope, UiPort, Renderer, signal)`。`MountScope` 包含当前工作区、`Focus`、插槽、对象身份和实际版本。每次资源选择分配新的查看代次并取消原请求。查看代次独立于对话 `focusSeq`，所以同一任务的报告和曲线切换也能淘汰旧挂载。按以下规则接入当前 Host：

1. `UiPort.resolve` 调用 `/ui-contributions`。任务使用当前任务版本，产物使用属于该对象的不可变产物版本。只消费匹配目标和版本的描述。映射 `extensionId`、`contributionId`、`generation`、`expiresAt` 和同源 `src`。`src` 须指向当前工作空间的授权内容入口。现有 HTML 描述的 `queries` 和 `commands` 在 SDK 映射中均为空。
2. `Renderer` 用空 `sandbox` 和 `referrerpolicy="no-referrer"` 的 iframe 加载经同源检查的 `src`。Host 在内容入口重验授权、代次和包摘要，并用 CSP 限制脚本与外部资源。挂载失败显示通用查看器。需要判断 HTML HTTP 状态时，在当前挂载的读取预算内预检同一个授权 `src`，不依赖 iframe 的 `load` 事件来判断 HTTP 结果。
3. 到达 `expiresAt`、收到 `access.changed` 的 `data.kind=extension-contributions`、目标版本变化、切换对象或关闭查看器，都解除旧挂载和未完成读取。对应 SDK 回退状态由 `personal-ui` 显示。仍在当前资源且有授权时才重新解析。

查看器工具栏的「引用到对话」由 `personal-ui` 提供。把选中的 `artifactId` 和 `versionId` 加到当前草稿，再通过 `client.send` 送出。查看器内的 HTML 借用 Host 的资源展示能力。资料、聊天和授权命令仍使用工作台的标准入口。

## 性能、回退与交付验收

前端共享 Client SDK 的有限读槽、缓存、分页和 SSE。进入工作区先显示摘要与当前范围，再按用户展开读取步骤和文件。窗口折叠时释放不可见预览。对可见消息、进度和任务摘要按批次渲染。重型预览使用独立区域。使用 [Client SDK 技术设计](../specs/client.md)及[性能合同](../specs/performance.md)的并发和背压预算。

| 场景 | 实现通过条件 |
| --- | --- |
| 初次进入及三栏折叠 | 桌面可并排操作。左右栏独立折叠后，中间得到可用宽度。窄屏下抽屉不会让被覆盖的输入框响应键盘。查看器隐藏或失败时原对话仍可用。 |
| A → B → A 与输入丢应答 | 原草稿、阅读位置和已展开的工具过程在 A 恢复。晚到回执按原 `inputId` 归位，B 的焦点保持。丢应答恢复后同一消息只显示一次。 |
| 新对话与真实任务 | 空白页只保存本地草稿。收到真实归属后从历史打开。左侧事件的相关办理保留原归属，右侧只显示用户任务。归档只影响可见分类。 |
| 工具过程与并排查看 | 展开当前运行的一组步骤，点证据或结果进入查看器。时间轴可继续阅读和输入；打开旧执行结果时显示其原版本。未知效果显示待核对。 |
| 插件卸载和回落 | 使用真实 Host 授权描述加载沙箱 HTML。切换对象、到期、撤权、改变版本或故意让来源不可用时，原 iframe 移除，通用详情仍可访问。 |
| 断线和大数据 | 从原游标接续不重复正文。按页加载大历史和 trace。预览占用时继续发送或停止，旧快照或被撤销的贡献不会复活。 |

交付包含 `packages/personal-ui` 的可在真实 Host 下加载的静态产物、构建入口、会话接入说明和浏览器验收。用可控 Host 夹具覆盖上述正常及异常路径。已验收的 SDK/Host 用例可复用来确认服务端语义。实测浏览器首屏、交互响应和队列行为沿用性能合同。
