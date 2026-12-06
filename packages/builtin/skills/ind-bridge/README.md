# 选装 ind-bridge

此目录是 IAP-SDK Skill 的选装清单。它固定 `ind-bridge` 0.3.1。上游归档为 `ind-bridge-0.3.1.tar.gz`，SHA-256 为 `50541f9f124991e1a5c19f67b70f6728d4e0ce9c8741be6b5a2eefb80e488768`。

1. 把这里的 `manifest.json` 和 `README.md` 复制到空的暂存目录。将上游归档解压到同一目录，保留 `ind-bridge/SKILL.md` 和同级资料、脚本及离线依赖。
2. 用 `personal-agent-extension validate <目录>` 校验。用 `pnpm start package-digest <目录>` 生成待批准的摘要。
3. 按宿主现有流程批准摘要，安装并启用 `iap-sdk.ind-bridge`。需要工业适配流程的扩展可声明 `{ "id": "ind-bridge", "version": "0.3.1" }`。

选中 Skill 后，适配器从宿主得到正文和已批准的本地 Skill 目录。按正文中的相对路径读取指南和离线依赖。IAP 工具的连接、授权和执行沿用各自的 MCP 注册流程。
