# Personal Agent SDK

从仓库根目录使用 Node.js `>=22.16.0 <25` 生成包。

```sh
pnpm build
pnpm --dir packages/agent-sdk pack
```

在任意独立项目安装生成于 `packages/agent-sdk/` 的 `personal-agent-agent-sdk-0.1.0.tgz`。

```sh
npm install /path/to/personal-agent-agent-sdk-0.1.0.tgz
```

```ts
import { runTurn } from '@personal-agent/agent-sdk/agent';
import { openaiCompatible } from '@personal-agent/agent-sdk/model';

const result = await runTurn({
  adapter: openaiCompatible({ baseURL: modelURL, name: modelName, apiKey }),
  async readContext() {
    return { system: 'Answer the current question.', history: [], input: { id: 'input-1', text: 'Hello' } };
  },
  async onEvent(event) {
    if (event.kind === 'delta') process.stdout.write(event.text);
  },
}, {
  turnId: 'turn-1', maxModelRequests: 4, maxToolCalls: 0, maxOutputTokens: 1024,
  signal: AbortSignal.timeout(30_000),
});
```

`bashTool(targets)` 是唯一内置工具定义。将它放入 `tools` 并提供 `invokeTool` 即可启用。工具参数为 `{ target, script }`。目标与授权由调用方配置。调用方的端口在实际运行前负责冻结业务身份、授权、隔离和派发。SDK 的 `callRef` 只用于关联事件。

`onEvent` 按顺序交付正文增量和经校验工具的结果，并等待调用方确认。工具返回 `pending` 或 `unknown` 时，`runTurn` 返回 `waiting`，其中包含原工作或操作引用。调用方持久化进度并核对外部效果。模型失败或回合取消时保留已交付片段。

`./session` 的 `assembleContext` 接收调用方已选好的历史与当前输入。`./model` 提供模型适配器及 `generate`。它在 `onProgress` 回调中交付正文快照，结束后返回工具调用与供应商提供的用量。

复用范围和版本见 [UPSTREAM.md](UPSTREAM.md)。
