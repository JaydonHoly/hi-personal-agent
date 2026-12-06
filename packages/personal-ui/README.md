# Personal Agent 工作台

从仓库根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。将工作区私有 `config.json` 的 `staticDirectory` 设为本包 `dist` 的绝对路径。按 [Host 启动说明](../host/README.md) 配置私有数据目录、工作空间标识和凭据。运行 `pnpm start serve .data 8787`，然后打开配置的 `origin` 根地址。当前实现使用 Chromium 的安全上下文，即本地回环地址或 HTTPS。

工作台由可信浏览器启动方接入现有 Host 会话。启动方在同一来源设置 `pa_session` Cookie，使用 `HttpOnly`、`SameSite=Strict` 和 HTTPS 下的 `Secure`。进入根页面前，启动方在该标签页的 `sessionStorage` 写入 `personal-agent.bootstrap`。浏览器测试驱动在同源首个文档脚本执行前写入以下结构。

```js
sessionStorage.setItem('personal-agent.bootstrap', JSON.stringify({
  workspaceId,
  principalKey,
  authorizationGeneration,
  csrfToken,
}));
```

`workspaceId` 取私有配置中的工作空间 UUID，`principalKey` 取已认证主体（当前 Host 的 `ownerId`），`authorizationGeneration` 取启动方认证上下文的代次，基线单所有者夹具使用字符串 `"1"`。`csrfToken` 取该 Host 的写入令牌。启动方可提供每标签页唯一的 UUID `viewId`。省略时应用为本次装配生成新 ID。退出时由启动方撤下上下文和会话。静态页面缺少上下文时会显示认证状态。源代码和静态资源不包含运行凭据。

运行 `pnpm check` 执行构建及仓库测试。只验收工作台时，先运行 `pnpm build`，再运行 `node --test test/e2e/personal-ui.test.mjs`。可通过 `PERSONAL_UI_CHROME` 指定基于 Chromium 的浏览器可执行文件。测试使用独立临时浏览器上下文、真实 Host 端口和可控运行依赖。

设计见 [Personal UI 技术设计](../../docs/design/personal-ui.md)。交互与响应式布局见[原型](../../docs/design/personal-ui-prototype.html)。

从工作台顶栏打开「模型设置」。使用 Host 管理令牌读取当前工作空间的模型设置，再填写 OpenAI 兼容 API 地址、模型名和 API Key。API Key 留空时沿用同来源的已保存密钥。首次设置或更换来源时需要密钥。保存后重启 Host 生效。管理令牌仅在设置页内存中短期使用。

## 验收范围

浏览器用例通过 Host 的 `staticDirectory` 加载实际构建产物。请求使用真实 HTTP、工作区 Cookie、CSRF 令牌与 SSE。夹具仅控制模型、外部事件、浏览器边缘故障和可重复的任务结果。

| 场景 | 浏览器断言 |
| --- | --- |
| 工作区导航 | 桌面两栏独立折叠。窄屏抽屉打开时底层输入不可聚焦。读取与分页仍使用原事件范围。 |
| 本机草稿与真实归属 | A → B → A 保持各自草稿及工具展开状态。持久化拒绝后在原会话保留可编辑的原文及版本引用。丢弃原受理回执后按原输入识别，历史只出现一条。 |
| 任务与回合 | 空白输入收到真实归属后开启普通会话。显式任务从事件建立关联，改名后原事件同步。跨工作空间解析使用 Host 的目标范围，目标用户从授权来源读取原话。长回复保持已读正文，停止命令固定原回合。 |
| 详情与扩展 | 从原需求版本的已分页 trace 打开报告和日志。Chromium 的 iframe 请求收到授权 HTML。换版本、到期、撤权、换焦点和无效包回落均保留通用内容。详情打开时可以发送。浏览器返回工作台后使用最新任务版本。 |
| 恢复与分页 | SSE 从原游标补回片段。预算耗尽后可手动恢复。浏览器重新认证一次即可继续原待发输入。分页后恢复旧消息位置。后续页已读和首屏插入均保留可见事件。 |
| 模型设置 | 使用真实 Host 管理鉴权保存模型。浏览器只显示密钥配置状态。重启后内置 Agent 使用保存的地址、名称和密钥完成原对话。 |

## 当前限制

工作台使用启动方选定的单一工作空间。跨空间归属需要目标工作空间及范围 ID，由 Host 核对。Markdown 通用预览支持标题、段落、列表和代码块。带引号或超出表格预览预算的 CSV 显示原文。大文件提供元数据及原版本下载。基线 Host 支持停止回合、暂停和取消任务。单独取消原外部作业需要 Host 提供 `operation.cancel`。旧日志按当时已持久化的字段显示。
