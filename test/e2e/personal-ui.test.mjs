import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { eventually, fixture, lease } from '../fixtures/host.mjs';
import { browser, browserEdge, browserPath } from '../fixtures/workbench-browser.mjs';

const staticDirectory = fileURLToPath(new URL('../../packages/personal-ui/dist/', import.meta.url));
const spec = title => ({ title, objective: title, inputRefs: [], constraints: [],
  acceptance: { criteria: [], outputs: [], reviewRequired: false } });

async function worker(host, kinds) {
  const registration = await host.command('device.register', { kind: 'worker', label: 'Workbench fixture',
    capabilities: kinds.map(capability => ({ capability, major: 1 })) });
  assert.equal(registration.status, 200, JSON.stringify(registration.data));
  const id = registration.data.targetId;
  const pair = await host.api('/devices/' + id + '/pair', { method: 'POST', payload: { pairCode: registration.data.pairCode } });
  assert.equal(pair.status, 200);
  const headers = { authorization: 'Bearer ' + pair.data.token };
  return {
    headers,
    async claim() {
      const result = await host.api('/workers/' + id + '/claims', { method: 'POST', payload: { commandId: randomUUID() }, headers });
      assert.ok([200, 204].includes(result.status), JSON.stringify(result.data));
      return result.data;
    },
    async report(claim, payload) {
      const result = await host.api('/attempts/' + claim.attemptId + '/report', { method: 'POST', headers,
        payload: { commandId: randomUUID(), leaseToken: claim.leaseToken, outcome: 'SUCCEEDED', ...payload } });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      return result.data;
    },
  };
}

async function publish(host, headers, title, text, artifactId) {
  const file = Buffer.from(text);
  const upload = await host.api('/uploads', { method: 'POST', headers, payload: { commandId: randomUUID(),
    size: file.length, sha256: createHash('sha256').update(file).digest('hex'), mime: 'text/markdown' } });
  assert.equal(upload.status, 200, JSON.stringify(upload.data));
  const path = '/uploads/' + upload.data.uploadId;
  assert.equal((await host.api(path + '/content', { method: 'PUT', binary: file, headers })).status, 204);
  const result = await host.api(path + '/publish', { method: 'POST', headers, payload: { commandId: randomUUID(), title, artifactId } });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data;
}

async function task(host, title) {
  const created = await host.command('task.create', spec(title));
  assert.equal(created.status, 200, JSON.stringify(created.data));
  return (await host.api('/tasks/' + created.data.targetId + '/runs')).data.task;
}

async function observe(host, sourceKeys) {
  const observation = { kind: 'observations', observations: sourceKeys.map(sourceKey => ({
    sourceKey, occurredAt: new Date().toISOString(), payloadRef: 'fixture/events/verification',
  })) };
  const signature = 'sha256=' + createHmac('sha256', host.receiptToken)
    .update(host.connectorA + '\n' + JSON.stringify(observation)).digest('hex');
  const response = await host.api('/connectors/' + host.connectorA + '/ingress', { method: 'POST', payload: observation,
    headers: { 'x-personal-agent-signature': signature } });
  assert.equal(response.status, 200, JSON.stringify(response.data));
}

test('the model settings page persists a working model and activates changes on Host restart',
  { timeout: 75_000, skip: browserPath ? false : 'Chromium missing; set PERSONAL_UI_CHROME' }, async t => {
    const requested = [];
    const initialKey = 'fixture-model-initial-key';
    const rotatedKey = 'fixture-model-rotated-key';
    const model = createServer(async (req, res) => {
      let raw = '';
      for await (const part of req) raw += part;
      const input = JSON.parse(raw);
      if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
      const credential = req.headers.authorization;
      const accepted = credential === 'Bearer ' + initialKey ? 'initial' :
        credential === 'Bearer ' + rotatedKey ? 'rotated' : 'invalid';
      const prompt = input.messages.at(-1).content;
      requested.push({ name: input.model, accepted, prompt });
      if (accepted === 'invalid') return res.writeHead(401).end();
      if (prompt === '保持未完成的原模型回合') return;
      const delta = { choices: [{ delta: { content: '模型已响应 ' + input.model }, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(delta) + '\n\ndata: [DONE]\n\n');
    });
    await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
    });
    const edge = await browserEdge(t);
    const host = await fixture(t, { extensions: false, configure(config) {
      delete config.modelConnectorId;
      Object.assign(config, { staticDirectory, origin: edge.origin });
    } });
    edge.connect(host.baseUrl);
    const api = '/runtime/v1/workspaces/' + host.config.workspaceId + '/config/model';
    const ui = await browser(t, edge.origin, { ...host.config, viewId: randomUUID() });
    const baseURL = 'http://127.0.0.1:' + model.address().port + '/v1';
    const status = text => ui.until('document.querySelector("#model-status")?.textContent.includes(' +
      JSON.stringify(text) + ')', 'Model settings show ' + text);
    async function openSettings() {
      await ui.click('a[href="/model-settings.html"]');
      await ui.until('location.pathname === "/model-settings.html" && document.querySelector("#model-read")?.disabled === false',
        'Model settings page loaded');
    }
    async function unlock(token = host.config.adminToken) {
      await ui.fill('#management-token', token);
      await ui.click('#model-read');
    }
    async function returnAndSend(text, response) {
      await ui.click('a[href="/"]');
      await ui.until('document.querySelector("#connection")?.textContent.includes("已连接")', 'Workbench ready after model settings');
      await ui.click('#new-chat');
      await ui.fill('#draft', text);
      await ui.click('#send');
      await ui.until('document.querySelector("#timeline")?.textContent.includes(' + JSON.stringify(response) + ')',
        'The configured model replied through the Host');
    }
    await openSettings();
    assert.equal(await ui.evaluate('fetch(' + JSON.stringify(api) + ').then(response => response.status)'), 401);
    await unlock('invalid-management-token-value');
    await status('管理令牌无效');
    await unlock();
    await status('尚未配置模型');
    await ui.fill('#model-base', baseURL);
    await ui.fill('#model-name', 'fixture-model-one');
    await ui.fill('#model-secret', initialKey);
    await ui.click('#model-save');
    await status('重启 Host 后生效');
    assert.equal(await ui.evaluate('document.querySelector("#model-secret").value'), '');
    const saved = await host.runtime('/config/model');
    assert.equal(saved.data.name, 'fixture-model-one');
    assert.equal(saved.data.hasApiKey, true);
    assert.equal(JSON.stringify(saved.data).includes(initialKey), false);
    for (const invalid of [
      { baseURL: baseURL + '/' + '模型'.repeat(128) },
      { apiKey: '不可作为请求头的模型密钥' },
      { apiKey: host.config.adminToken },
    ]) {
      const response = await host.runtime('/config/model', { method: 'PUT', payload: {
        baseURL, name: saved.data.name, expectedRevision: saved.data.revision, ...invalid,
      } });
      assert.equal(response.status, 400);
    }
    assert.equal((await host.runtime('/config/credentials/another-test-credential', { method: 'PUT', payload: {
      connectorId: randomUUID(), extensionId: 'fixture.other', apiKey: 'fixture-unrelated-key',
    } })).status, 200);
    await host.restart(undefined, { reloadConfig: true });
    assert.equal((await host.runtime('/config/model')).data.restartRequired, false);
    await returnAndSend('验证新配置', '模型已响应 fixture-model-one');
    assert.deepEqual(requested.at(-1), { name: 'fixture-model-one', accepted: 'initial', prompt: '验证新配置' });

    await openSettings();
    await unlock();
    await status('已读取当前设置');
    await ui.fill('#model-base', 'http://localhost:' + model.address().port + '/v1');
    await ui.click('#model-save');
    await status('Enter an API key');
    assert.equal((await host.runtime('/config/model')).data.baseURL, baseURL);

    await ui.fill('#model-base', baseURL);
    await ui.fill('#model-name', 'fixture-model-two');
    await ui.fill('#model-secret', rotatedKey);
    await ui.click('#model-save');
    await status('重启 Host 后生效');
    const { modelCredentialRef: stagedRef } = JSON.parse(await readFile(join(host.config.dataDirectory, 'config.json'), 'utf8'));
    const activeConnector = (await host.api('/capabilities')).data.configuredConnectors.find(row => row.kind === 'model');
    const exposed = (await host.runtime('/config/credentials')).data.items;
    assert(!exposed.some(binding => binding.credentialRef === stagedRef));
    const rebind = await host.command('connector.put', { kind: 'model', settings: {}, credentialRef: stagedRef },
      { targetId: activeConnector.id, expectedVersion: activeConnector.version });
    assert.equal(rebind.status, 409, JSON.stringify(rebind.data));
    await returnAndSend('验证当前进程仍用原配置', '模型已响应 fixture-model-one');
    assert.deepEqual(requested.at(-1), { name: 'fixture-model-one', accepted: 'initial', prompt: '验证当前进程仍用原配置' });

    const before = edge.inputs.length;
    await ui.click('#new-chat');
    await ui.fill('#draft', '保持未完成的原模型回合');
    await ui.click('#send');
    await eventually(() => requested, items => items.some(item => item.prompt === '保持未完成的原模型回合'), 'Old model received the original reply');
    const receipt = edge.inputs[before];
    const oldScope = (await host.api('/inputs/' + receipt.inputId)).data.boundScopeId;
    const oldTurn = (await host.api('/scopes/' + oldScope)).data.timeline.find(item => item.kind === 'turn').recordId;
    await openSettings();
    await host.restart(undefined, { reloadConfig: true });
    await returnAndSend('验证轮换后的配置', '模型已响应 fixture-model-two');
    assert.deepEqual(requested.at(-1), { name: 'fixture-model-two', accepted: 'rotated', prompt: '验证轮换后的配置' });
    const stopped = await eventually(() => host.api('/turns/' + oldTurn + '/chunks'),
      result => result.data?.status === 'FAILED', 'Retired model reply sealed without changing provider');
    assert.equal(stopped.data.failure.code, 'MODEL_CONFIGURATION_CHANGED');
    assert.equal(requested.filter(item => item.prompt === '保持未完成的原模型回合').length, 1);
    assert.deepEqual(ui.errors, []);
  });

test('Personal UI uses the built assets, real Host HTTP, SSE and authorised contents in Chromium',
  { timeout: 120_000, skip: browserPath ? false : 'Chromium missing; set PERSONAL_UI_CHROME' }, async t => {
    const edge = await browserEdge(t);
    const connector = randomUUID();
    const name = 'fixture.personal-ui';
    const agent = 'fixture.ui-agent';
    const otherWorkspace = randomUUID();
    const streaming = process.platform === 'win32';
    const host = await fixture(t, {
      extensions: false, extraWorkspaces: [otherWorkspace], limits: { leaseMs: 30_000 },
      configure(config) { Object.assign(config, { staticDirectory, origin: edge.origin }); },
      extensionPackages: [{
        manifest: { manifestVersion: 1, id: name, version: '1.0.0', runtime: 'declarative', protocol: [1], sdkRange: '^1.0.0',
          provides: [], requires: [], permissions: ['ui.mount'], limits: { maxConcurrent: 2, maxQueueItems: 8 },
          entrypoints: { browser: 'panel.html' }, contributes: { ui: [
            { id: 'task', slot: 'task.detail', grantConnectorId: connector },
            { id: 'artifact', slot: 'artifact.preview', grantConnectorId: connector },
          ] } },
        files: { 'panel.html': '<main>授权内容夹具</main>' },
      }, ...(streaming ? [{
        manifest: { manifestVersion: 1, id: agent, version: '1.0.0', runtime: 'process', protocol: [1], sdkRange: '^1.0.0',
          provides: [{ capability: 'agent.reply', major: 1, schema: 'agent.reply@1' }], requires: [],
          permissions: ['work.claim', 'work.report', 'artifact.read'], limits: { maxConcurrent: 2, maxQueueItems: 8, memoryMiB: 192 },
          entrypoints: { backend: 'entry.mjs' } },
        files: { 'entry.mjs': await readFile(new URL('../fixtures/controlled-extension.mjs', import.meta.url), 'utf8') },
      }] : [])],
    });
    edge.connect(host.baseUrl);
    const execution = await worker(host, ['agent.plan', 'example.compute']);
    const resolver = await worker(host, ['agent.resolve']);
    const replier = streaming ? undefined : await worker(host, ['agent.reply']);
    const first = await task(host, '项目任务 A');
    const report = await publish(host, execution.headers, '来源报告', '# 原始版本\n\n<em id="injected">证据正文</em>');
    const later = await publish(host, execution.headers, '来源报告', '# 更新版本', report.artifactId);
    assert.notEqual(later.versionId, report.versionId);
    const plan = await eventually(execution.claim, value => value?.work.kind === 'PLAN', 'Planner claimed A');
    assert.equal(plan.work.runId, first.currentRunId);
    await execution.report(plan, { result: { steps: Array.from({ length: 17 }, (_, i) => ({
      key: 'work-' + i, capability: 'example.compute', major: 1, action: 'compute', dependsOn: [], outputKeys: [],
      required: true, retryLimit: 2,
    })) } });
    for (let i = 0; i < 17; i++) {
      const step = await execution.claim();
      assert.equal(step.work.runId, first.currentRunId);
      await execution.report(step, { result: 'Fixture completed', outputVersionIds: i === 0 ? [report.versionId] : [] });
    }
    const second = await task(host, '项目任务 B');
    const grant = (resourceScope, untilMs = 110_000) => host.command('grant.put', {
      connectorId: connector, resourceScope, actions: ['ui.mount:' + name], limits: {},
      expiresAt: new Date(Date.now() + untilMs).toISOString(),
    });
    await host.activate(name);
    const taskGrant = await grant(first.id);
    const artifactGrant = await grant(report.artifactId);
    assert.equal(taskGrant.status, 200, JSON.stringify(taskGrant.data));
    assert.equal(artifactGrant.status, 200, JSON.stringify(artifactGrant.data));
    await observe(host, ['外部验收事件']);
    const [event] = (await host.api('/collections/events')).data.items;

    const viewId = randomUUID();
    const start = performance.now();
    const ui = await browser(t, edge.origin, { ...host.config, viewId });
    const { click, fill, until, evaluate } = ui;
    const text = (selector, content, milliseconds) => until('document.querySelector(' + JSON.stringify(selector) + ')?.textContent.includes(' +
      JSON.stringify(content) + ')', selector + ' displays ' + content, milliseconds);
    const connected = () => text('#connection', '已连接');
    const taskA = () => click('#task-list button', first.title);
    const taskB = () => click('#task-list button', second.title);
    const heading = value => text('#scope-title', value);
    const openTaskDetail = async () => {
      await click('.task-actions summary');
      await click('.task-actions button', '任务详情');
    };
    await connected();
    t.diagnostic('Chromium launch to live workbench: ' + Math.round(performance.now() - start) + ' ms');

    await t.test('desktop rails, narrow drawer and original event', async () => {
      await until('!document.querySelector("#events-rail").hidden', 'Initial desktop left rail');
      assert.equal(await evaluate('document.querySelector("#tasks-rail").hidden'), true);
      await click('#tasks-toggle');
      const wide = await evaluate('document.querySelector(".conversation").clientWidth');
      await click('#events-toggle');
      assert(await evaluate('document.querySelector(".conversation").clientWidth') > wide);
      await click('#events-toggle');
      await ui.resize({ width: 670, height: 840 });
      await until('document.querySelector("#events-rail").hidden && document.querySelector("#tasks-rail").hidden', 'Both narrow rails are drawers');
      await click('#events-toggle');
      assert.equal(await evaluate('document.querySelector("#conversation").inert'), true);
      await evaluate('document.querySelector("#draft").focus()');
      assert.notEqual(await evaluate('document.activeElement.id'), 'draft');
      await click('#event-list button', '外部验收事件');
      await heading('外部验收事件');
      await text('#timeline', 'fixture/events/verification');
      assert.equal(await evaluate('document.querySelector("#conversation").inert'), false);
      await eventually(() => host.api('/collections/events'), result => result.data.items[0].readAt !== null, 'Host marked original event read');
      await eventually(() => host.api('/workbench?viewId=' + viewId),
        result => result.data.focus?.focusScopeId === event.scopeId, 'Host kept the original event focus');
      await ui.resize({ width: 1440, height: 930 });
      await until('!document.querySelector("#events-rail").hidden && !document.querySelector("#tasks-rail").hidden', 'Desktop preferences restored');
    });

    await t.test('versioned evidence, paged tools, parallel details, sandbox and revoke', async () => {
      await taskA();
      await heading(first.title);
      await text('#timeline', '执行过程');
      assert.equal(await evaluate('document.querySelector(".activity").open'), false);
      await click('#timeline summary', '执行过程');
      await click('#timeline button', '读取较早步骤');
      await click('#timeline button', '产物版本 · ' + report.versionId.slice(0, 8));
      await text('#inspector-content', '原始版本');
      assert.equal(await evaluate('Boolean(document.querySelector("#injected"))'), false);
      assert.equal(await evaluate('document.querySelector("#inspector-content").textContent.includes("更新版本")'), false);
      await until('document.querySelector("iframe")?.getAttribute("sandbox") === "" && ' +
        'document.querySelector("iframe")?.referrerPolicy === "no-referrer"', 'Mounted isolated artifact plugin');
      await eventually(() => edge.frames, frames => frames.some(frame => frame.url.includes('slot=artifact.preview') &&
        frame.status === 200 && frame.body.includes('授权内容夹具')), 'Chromium iframe navigation received the authorised HTML');
      await click('#quote-resource');
      await text('#compose-reference', '来源报告');
      await fill('#draft', 'A 的本地草稿');
      await click('#timeline button', '打开执行日志');
      await text('#inspector-content', 'work.changed');
      await openTaskDetail();
      await until('document.querySelector("iframe")?.src.includes("task.detail")', 'Mounted task detail');
      const oldFrame = await evaluate('document.querySelector("iframe").src');
      assert.match(oldFrame, new RegExp(first.id));
      const version = new URL(oldFrame).searchParams.get('version');
      const updated = await host.command('task.rename', { title: first.title }, { targetId: first.id, expectedVersion: version });
      assert.equal(updated.status, 200);
      await until('new URL(document.querySelector("iframe")?.src ?? location.href).searchParams.get("version") === ' +
        JSON.stringify(updated.data.version), 'Only the new task version mounts');
      await ui.navigate('/browser-return-fixture');
      await until('location.pathname === "/browser-return-fixture"', 'Browser left the workbench');
      const whileAway = await host.command('task.rename', { title: first.title },
        { targetId: first.id, expectedVersion: updated.data.version });
      assert.equal(whileAway.status, 200);
      await ui.back();
      await until('location.pathname === "/" && document.querySelector("#connection") !== null', 'Browser returned to the workbench');
      await connected();
      await until('new URL(document.querySelector("iframe")?.src ?? location.href).searchParams.get("version") === ' +
        JSON.stringify(whileAway.data.version), 'Page restoration reads the current task before mounting');
      const revoke = await host.command('grant.revoke', {}, { targetId: taskGrant.data.targetId, expectedVersion: taskGrant.data.version });
      assert.equal(revoke.status, 200);
      await until('!document.querySelector("iframe") && document.querySelector("#inspector-content").textContent.includes("需求版本")', 'Task fallback after revoke');
      const shortGrant = await grant(first.id, 2600);
      assert.equal(shortGrant.status, 200);
      await until('document.querySelector("iframe")?.src.includes("task.detail")', 'Short task grant mounted');
      await until('!document.querySelector("iframe") && document.querySelector("#inspector-content").textContent.includes("需求版本")',
        'Task fallback after grant expires without a revoke');
      await click('#inspector-tabs button', '产物');
      await until('document.querySelector("iframe")?.src.includes("artifact.preview")', 'Original artifact mounted again');
      await taskB();
      await heading(second.title);
      assert.equal(await evaluate('Boolean(document.querySelector("iframe"))'), false);
      await fill('#draft', 'B 的本地草稿');
      await taskA();
      await heading(first.title);
      await until('document.querySelector("#draft").value === "A 的本地草稿" && document.querySelector(".activity")?.open', 'A draft and open tool process restored');
      await text('#inspector-content', '原始版本');
      await writeFile(join(host.directory, name, 'panel.html'), '<main>Unapproved replacement</main>');
      await click('#inspector-tabs button', '任务详情');
      await click('#inspector-tabs button', '产物');
      await text('#inspector-content', '原始版本');
      await until('!document.querySelector("iframe")', 'Unavailable contribution fallback');
      await click('#close-inspector');
    });

    await t.test('new conversation, original reply stream and explicit task creation', async () => {
      await click('#new-chat');
      await heading('新对话');
      await fill('#draft', '真实新会话夹具');
      await click('#send');
      const claim = await eventually(resolver.claim, value => value?.work.kind === 'RESOLVE_INPUT', 'Host claimed blank input');
      await resolver.report(claim, { result: { kind: 'chat' } });
      await heading('真实新会话夹具');
      if (streaming) await host.activate(agent);
      const claimReply = replier?.claim ?? (() => host.action(agent, 'work', 'claim', randomUUID()));
      const reply = await eventually(claimReply, value => value?.work.kind === 'REPLY', 'Host claimed original reply');
      const sendChunk = async (chunkSeq, text) => {
        assert.deepEqual(await host.action(agent, 'turn', 'chunk', { ...lease(reply), chunkSeq, text }), { chunkSeq });
      };
      if (streaming) {
        await sendChunk('1', '第一段已提交正文。');
        await text('#timeline', '第一段已提交正文。');
        await click('#timeline summary', '查看执行记录');
        await click('#timeline button', '打开回合日志');
        await text('#inspector-content', '第一段已提交正文。');
      }
      const before = edge.cursors.length;
      edge.cut();
      await text('#connection', '正在重连');
      if (streaming) await sendChunk('2', '重连补回的第二段。');
      else await replier.report(reply, { result: { text: '重连补回的第二段。', artifactVersionIds: [] } });
      edge.resume();
      await connected();
      await text('#timeline', '重连补回的第二段。');
      if (streaming) await text('#inspector-content', '重连补回的第二段。');
      assert.equal(await evaluate('document.querySelector("#timeline").textContent.split("重连补回的第二段。").length - 1'), 1);
      assert(edge.cursors.length > before);
      if (streaming) {
        for (let seq = 3; seq <= 67; seq++) await sendChunk(String(seq), '片段 ' + seq + '。');
        await text('#timeline', '片段 67。');
        await text('#timeline', '第一段已提交正文。');
        await click('#inspector-content button', '读取较早记录');
        await text('#inspector-content', '片段 37。');
        await sendChunk('68', '片段 68。');
        await text('#inspector-content', '读取最新记录');
        await text('#inspector-content', '片段 37。');
        await click('#inspector-content button', '读取最新记录');
        await text('#inspector-content', '片段 68。');
        const completed = await host.action(agent, 'work', 'report', { ...lease(reply), outcome: 'SUCCEEDED',
          result: { text: '完整回复', artifactVersionIds: [report.versionId] } });
        assert.equal(completed.status, 'SUCCEEDED', JSON.stringify(completed));
        await click('#timeline button', '产物版本 · ' + report.versionId.slice(0, 8));
        await text('#inspector-content', '原始版本');
        await fill('#draft', '用于核对停止的第二次提问');
        await click('#send');
        await eventually(claimReply, value => value?.work.kind === 'REPLY', 'Host claimed the second reply');
        await click('#stop');
        await text('#timeline', '已停止');
      }
      await click('#history');
      await text('#history-list', '真实新会话夹具');
      await click('#close-dialog');
      await click('#event-list button', '外部验收事件');
      await heading('外部验收事件');
      await click('#new-task');
      await fill('#dialog input', '从界面新建的任务');
      await fill('#dialog textarea', '验收任务归属');
      await click('#dialog button[type="submit"]');
      await heading('从界面新建的任务');
      const real = await eventually(() => host.api('/collections/tasks'), result => result.data.items.some(row => row.title === '从界面新建的任务'), 'Host has UI-created task');
      assert.equal(real.data.items.filter(row => row.title === '从界面新建的任务').length, 1);
      await click('#back');
      await heading('外部验收事件');
      await text('#timeline', '从界面新建的任务');
      const linked = real.data.items.find(row => row.title === '从界面新建的任务');
      assert.equal((await host.command('task.rename', { title: '关联任务的新名称' },
        { targetId: linked.id, expectedVersion: linked.version })).status, 200);
      await text('#timeline', '关联任务的新名称');

      const epoch = (await host.api('/workbench', { workspace: otherWorkspace })).data.streamEpoch;
      const created = await host.api('/commands', { workspace: otherWorkspace, method: 'POST',
        headers: { 'x-workspace-epoch': epoch }, payload: { commandId: randomUUID(), type: 'task.create', args: spec('另一个空间的任务') } });
      assert.equal(created.status, 200, JSON.stringify(created.data));
      const destination = (await host.api('/tasks/' + created.data.targetId + '/runs', { workspace: otherWorkspace })).data.task;
      await click('#new-chat');
      await fill('#draft', '请核对另一个工作空间的目标');
      await click('#send');
      const pending = await eventually(resolver.claim, value => value?.work.kind === 'RESOLVE_INPUT', 'Host claimed ambiguous input');
      await resolver.report(pending, { result: { kind: 'needs_target' } });
      await click('#timeline button', '选择归属');
      await click('.target-workspace summary');
      await fill('.target-workspace label:nth-child(1) input', otherWorkspace);
      await fill('.target-workspace label:nth-child(2) input', destination.homeScopeId);
      await click('.target-workspace button', '确认归属');
      await text('#timeline', '已归属到其他工作空间');
      const binding = (await host.api('/inputs/' + pending.work.inputId)).data;
      assert.equal(binding.boundWorkspaceId, otherWorkspace);
      assert.equal(binding.boundScopeId, destination.homeScopeId);
      const other = await browser(t, edge.origin, { ...host.config, workspaceId: otherWorkspace, viewId: randomUUID() });
      await other.until('document.querySelector("#connection")?.textContent.includes("已连接")', 'Target workspace connected');
      await other.click('#tasks-toggle');
      await other.click('#task-list button', '另一个空间的任务');
      await other.click('#timeline button', '查看原话');
      await other.until('document.querySelector("#inspector-content")?.textContent.includes("请核对另一个工作空间的目标")',
        'Target timeline opens the authorised source message');
      assert.deepEqual(other.errors, []);
    });

    await t.test('lost receipt, A to B to A and timeline pagination', async () => {
      await taskA();
      await heading(first.title);
      await openTaskDetail();
      await text('#inspector-content', '需求版本');
      await click('#inspector-tabs button', '产物');
      await text('#inspector-content', '原始版本');
      await click('#quote-resource');
      await fill('#draft', '只属于 A 的待发消息');
      await evaluate('(() => { window.restoreSetItem = Storage.prototype.setItem; Storage.prototype.setItem = function() { ' +
        'throw new DOMException("fixture quota", "QuotaExceededError"); }; })()');
      await click('#send');
      await text('#compose-status', 'PENDING_STORE_UNAVAILABLE');
      await taskB();
      await taskA();
      await heading(first.title);
      assert.equal(await evaluate('document.querySelector("#draft").value'), '只属于 A 的待发消息');
      await text('#compose-reference', report.versionId.slice(0, 8));
      await evaluate('Storage.prototype.setItem = window.restoreSetItem');
      edge.loseNextReceipt();
      edge.cut();
      const index = edge.inputs.length;
      await until('!document.querySelector("#send").disabled', 'Original target is ready to send');
      const echoMs = await evaluate('new Promise(resolve => { const start = performance.now(); document.querySelector("#send").click(); ' +
        'requestAnimationFrame(() => resolve(document.querySelector("#timeline").textContent.includes("只属于 A 的待发消息") ' +
        '? performance.now() - start : null)); })');
      assert.notEqual(echoMs, null, 'Optimistic input is visible on the next frame');
      t.diagnostic('Browser send to next-frame echo: ' + echoMs.toFixed(1) + ' ms (one sample)');
      await taskB();
      await heading(second.title);
      assert.equal(await evaluate('document.querySelector("#draft").value'), 'B 的本地草稿');
      const receipt = await eventually(() => edge.inputs[index], value => Boolean(value?.inputId), 'Dropped browser POST after real receipt');
      edge.resume();
      await connected();
      assert.equal(await evaluate('document.querySelector("#timeline").textContent.includes("只属于 A 的待发消息")'), false);
      await taskA();
      await heading(first.title);
      await text('#timeline', '只属于 A 的待发消息');
      const bound = await eventually(() => host.api('/inputs/' + receipt.inputId), result => result.data?.status === 'BOUND', 'Host bound original send');
      assert.equal(bound.data.boundScopeId, first.homeScopeId);
      assert.deepEqual((await host.api('/inputs/' + receipt.inputId + '?include=content')).data.refs,
        [{ kind: 'artifact', id: report.artifactId, versionId: report.versionId }]);
      assert.equal(edge.inputs.filter(row => row.inputId === receipt.inputId).length, 1);
      assert.equal(await evaluate('document.querySelectorAll(' + JSON.stringify('[data-record-id="' + receipt.inputId + '"]') + ').length'), 1);
      const seedView = randomUUID();
      for (let i = 0; i < 34; i++) {
        const result = await host.api('/inputs', { method: 'POST', payload: { inputId: randomUUID(), text: '历史消息 ' + i,
          refs: [], viewId: seedView, focus: { scopeId: second.homeScopeId, focusSeq: '1' }, target: null } });
        assert.equal(result.status, 202, JSON.stringify(result.data));
      }
      await taskB();
      await heading(second.title);
      await text('#timeline', '历史消息 33');
      await click('#timeline button', '读取较早消息');
      await text('#timeline', '历史消息 4');
      await click('#timeline button', '读取较早消息');
      await text('#timeline', '历史消息 0');
      assert.equal(await evaluate('document.querySelectorAll("#timeline .message.user").length'), 34);
      const readingRecord = await evaluate('(() => { const row = document.querySelector("#timeline .message.user"); ' +
        'row.scrollIntoView({ block: "start" }); return row.dataset.recordId; })()');
      await taskA();
      await taskB();
      const selector = JSON.stringify('[data-record-id="' + readingRecord + '"]');
      await until('Math.abs(document.querySelector(' + selector + ')?.getBoundingClientRect().top - ' +
        'document.querySelector("#conversation-scroll").getBoundingClientRect().top) < 10', 'Older history reading position restored');
    });

    await t.test('manual recovery after the SDK retry budget is exhausted', async () => {
      await fill('#draft', '长断线期间的草稿');
      edge.cut();
      await text('#connection', '连接暂停', 16_000);
      edge.resume();
      await click('#connection');
      await connected();
      assert.equal(await evaluate('document.querySelector("#draft").value'), '长断线期间的草稿');
      const beforeAuth = edge.inputs.length;
      await fill('#draft', '会话重新认证后继续的原输入');
      await until('!document.querySelector("#send").disabled', 'Task version loaded before reauthentication case');
      edge.expireNextInputSession();
      await click('#send');
      await text('#connection', '连接暂停');
      assert.equal(edge.inputs[beforeAuth].error.code, 'UNAUTHENTICATED');
      await click('#connection');
      await connected();
      const accepted = await eventually(() => edge.inputs.slice(beforeAuth).find(row => row.inputId), Boolean,
        'One authenticated reconnect resumed the original outbox entry');
      assert.equal((await eventually(() => host.api('/inputs/' + accepted.inputId),
        result => result.data?.status === 'BOUND', 'Host bound the resumed input')).data.boundScopeId, second.homeScopeId);
    });

    await t.test('a changed or displaced row stays reachable across paged event lists', async () => {
      const eventNames = Array.from({ length: 33 }, (_, index) => '分页事件 ' + String(index).padStart(2, '0'));
      for (let first = 0; first < eventNames.length; first += 12) await observe(host, eventNames.slice(first, first + 12));
      await text('#event-list', '分页事件 32');
      await click('#event-list button', '加载更多事件');
      await click('#event-list button', '分页事件 00');
      await heading('分页事件 00');
      await until('[...document.querySelectorAll("#event-list .rail-item")].some(node => ' +
        'node.textContent.includes("分页事件 00") && !node.querySelector(".unread"))', 'Page two event remains after being read');
      await observe(host, ['插入新首页的事件']);
      await text('#event-list', '插入新首页的事件');
      assert.equal(await evaluate('document.querySelectorAll("#event-list .rail-item").length'), 35);
    });
    edge.resume();
    assert.deepEqual(ui.errors, []);
  });
