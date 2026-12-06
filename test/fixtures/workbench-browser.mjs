import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventually } from './host.mjs';

export const browserPath = process.env.PERSONAL_UI_CHROME ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync);

export async function browser(t, origin, config, viewport = { width: 1440, height: 930 }) {
  const profile = await mkdtemp(join(tmpdir(), 'pa-chrome-'));
  const chrome = spawn(browserPath, ['--headless', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const exit = Promise.race([once(chrome, 'exit'), once(chrome, 'error')]).catch(() => {});
  let ws;
  t.after(async () => {
    ws?.close();
    if (chrome.exitCode === null) chrome.kill();
    await exit;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const lines = await eventually(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).trim().split('\n'),
    rows => rows.length === 2, 'Chromium opened its local debugging port');
  ws = new WebSocket('ws://127.0.0.1:' + lines[0].trim() + lines[1].trim());
  await Promise.race([once(ws, 'open'), once(ws, 'error').then(() => { throw new Error('Chromium connection failed'); })]);
  const calls = new Map();
  const errors = [];
  let nextId = 0;
  ws.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data);
    if (reply.method === 'Runtime.exceptionThrown') errors.push(reply.params.exceptionDetails);
    const callback = calls.get(reply.id);
    if (!callback) return;
    calls.delete(reply.id);
    callback(reply);
  });
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    calls.set(id, reply => reply.error ? reject(new Error(method + ': ' + reply.error.message)) : resolve(reply.result));
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const { browserContextId } = await cdp('Target.createBrowserContext');
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const tab = (method, params) => cdp(method, params, sessionId);
  await tab('Page.bringToFront');
  const resize = async ({ width, height }) => tab('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await tab('Runtime.enable');
  await tab('Page.enable');
  await resize(viewport);
  const context = { workspaceId: config.workspaceId, principalKey: config.ownerId, authorizationGeneration: '1',
    viewId: config.viewId, csrfToken: config.csrfToken };
  await tab('Page.addScriptToEvaluateOnNewDocument', { source:
    'if (window === top && location.origin === ' + JSON.stringify(origin) + ') sessionStorage.setItem("personal-agent.bootstrap", ' +
      JSON.stringify(JSON.stringify(context)) + ');' });
  const setSession = async value => {
    const { success } = await tab('Network.setCookie', { name: 'pa_session', value, url: origin, httpOnly: true, sameSite: 'Strict' });
    assert.equal(success, true);
  };
  await setSession(config.sessionToken);
  await tab('Page.navigate', { url: origin });
  const evaluate = async expression => {
    const result = await tab('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const until = (expression, description, milliseconds) => eventually(() => evaluate(expression), Boolean, description, milliseconds);
  const click = async (selector, text) => {
    const match = '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(node => node.getClientRects().length && !node.disabled && (' +
      JSON.stringify(text ?? null) + ' === null || node.textContent.includes(' + JSON.stringify(text ?? '') + ')))';
    await until('Boolean(' + match + ')', 'Visible control ' + selector + ' ' + (text ?? ''));
    await evaluate('(' + match + ').click()');
  };
  const fill = (selector, value) => evaluate('(() => { const input = document.querySelector(' + JSON.stringify(selector) +
    '); input.value = ' + JSON.stringify(value) + '; input.dispatchEvent(new Event("input", { bubbles: true })); })()');
  const navigate = path => tab('Page.navigate', { url: new URL(path, origin).href });
  async function back() {
    const { entries, currentIndex } = await tab('Page.getNavigationHistory');
    await tab('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
  }
  return { evaluate, until, click, fill, resize, navigate, back, errors };
}

export async function browserEdge(t) {
  let getTarget;
  const streams = new Set();
  const cursors = [];
  const inputs = [];
  const frames = [];
  let disconnect = false, dropReceipt = false, expireInputSession = false;
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    const isStream = path.endsWith('/changes');
    const isInput = req.method === 'POST' && path.endsWith('/inputs');
    if (isStream) {
      cursors.push(new URL(req.url, 'http://edge.test').searchParams.get('after'));
      if (disconnect) { res.writeHead(503).end(); return; }
      streams.add(res);
      res.on('close', () => streams.delete(res));
    }
    const headers = isInput && expireInputSession ? { ...req.headers, cookie: 'pa_session=expired-fixture-session' } : req.headers;
    if (isInput) expireInputSession = false;
    const upstream = request(new URL(req.url, getTarget()), { method: req.method, headers }, host => {
      if (isInput) {
        const drop = dropReceipt;
        dropReceipt = false;
        let receipt = '';
        if (!drop) res.writeHead(host.statusCode, host.headers);
        host.on('data', part => { receipt += part; if (!drop) res.write(part); });
        host.on('end', () => {
          inputs.push(JSON.parse(receipt));
          if (drop) res.writeHead(host.statusCode, { ...host.headers, 'content-length': '0' }).end();
          else res.end();
        });
      } else {
        if (path.endsWith('/ui-contributions/content') && req.headers['sec-fetch-dest'] === 'iframe') {
          let body = '';
          host.on('data', part => { body += part; });
          host.on('end', () => frames.push({ url: req.url, status: host.statusCode, body }));
        }
        res.writeHead(host.statusCode, host.headers);
        if (isStream) res.flushHeaders();
        host.pipe(res);
      }
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(503).end(); else res.destroy(); });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    connect(target) { getTarget = target; },
    cut() { disconnect = true; for (const stream of streams) stream.destroy(); },
    resume() { disconnect = false; },
    loseNextReceipt() { dropReceipt = true; },
    expireNextInputSession() { expireInputSession = true; },
    inputs, cursors, frames,
  };
}
