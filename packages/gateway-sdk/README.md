# Personal Agent Gateway SDK

`@personal-agent/gateway-sdk` 是 Node.js 22.16 至 24 的 ESM 包。使用发布包时只需注入三个端口。

```ts
import { createGateway, type GatewayPorts } from '@personal-agent/gateway-sdk';

const ports: GatewayPorts = { admit, authorizeDispatch, send };
const gateway = createGateway(ports);

const intake = await gateway.receive(verifiedInput, signal);
if (intake.kind === 'committed' || intake.kind === 'duplicate') {
  await acknowledgeSource();
}

const delivery = await gateway.publish(claim, signal);
// 执行端把发送证据登记到原操作，或核对未确认的授权结果。
```

- `admit` 持久保存已核验的消息和原回复路线。按工作区、连接和来源消息键去重。同键内容变化须明确拒绝。已请求受理而无法确认时返回 `unknown`。渠道适配器在取得持久回执后确认消息，轮询渠道按安全前缀推进位点。
- `authorizeDispatch` 用原领取向持久执行端申请一次性许可。许可携带已冻结的操作编号、派发代次、目标和内容。只有首次有效授权返回 `permitted`。授权响应丢失返回 `authorization-unknown`，登记状态的重放返回 `not-permitted`。
- `send` 使用许可执行一次平台调用。`accepted` 需引用实际平台证据。已确认未发送时返回 `not-sent`。可能已经发送且缺少证据时返回 `unknown`。执行端使用原操作与派发代次登记证据，按原操作身份核对或在安全条件下重试。

端口使用传入的 `AbortSignal` 和调用期限。预期的传输失败、渠道拒绝和在途取消由端口按各阶段映射为上述结果。未处理的异常交给调用方隔离。SDK 在调用开始前遇到取消会停止准入。取得许可后、调用 `send` 前遇到取消会返回原许可代次的 `not-sent` 证据。在途结果由端口根据证据确定。

从仓库根目录执行 `pnpm --dir packages/gateway-sdk pack` 会先构建，再生成可在独立工程安装和导入的 `.tgz`。
