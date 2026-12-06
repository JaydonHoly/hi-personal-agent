# hi-agent 组件来源

随包分发的组件来自 hi-agent 提交 `b579a5658569bef95dff38b41d029a447ca09557`。上游各组件的源码包版本为 `0.1.0`。MIT 许可和版权见 [LICENSE.hi-agent](LICENSE.hi-agent)。 [上游提交](https://github.com/JaydonHoly/hi-agent/tree/b579a5658569bef95dff38b41d029a447ca09557)

| 上游路径 | 随包构建的范围 |
| --- | --- |
| `packages/agent-loop/src` | `core.ts` 的 `LoopHost` 和 `AgentLoop`，以及它所需的调度、重试和状态模块。 |
| `packages/model` | 公共请求与结果校验、Chat Completions 流、OpenAI 兼容及 DeepSeek 适配器。 |
| `packages/context/src` | 消息装配、估算、裁剪与压缩。 |
| `packages/tools/src`、`packages/extension-protocol/src` | `tools/core` 的运行依赖、工具参数和输出 Schema、效果错误与类型。 |

源码快照位于 `upstream/`。包间导入改用同一 SDK 内的相对模块路径。上游代码使用独立 TypeScript 项目及其原有宽松类型配置。公开封装使用仓库的严格类型检查。更新上游时，以固定提交重新复制表中所需文件，检查导入闭包，然后构建并在外部项目安装制品。

`@hi-agent/harness@0.2.0-build-a61d5726244e2231` 是恢复场景的对照制品。它只导出 Harness 入口，循环和上下文已编入该入口。制品版本后缀对应构建指纹，源码快照以本页的 Git 提交为准。独立 SDK 的制品包含上述闭包的 JavaScript 和声明。其运行依赖由 Node.js 提供。
