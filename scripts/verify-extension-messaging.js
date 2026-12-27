#!/usr/bin/env node
'use strict';
/*
 * Headless Chrome extension messaging verification.
 *
 * Loads the unpacked MV3 extension, opens the popup, intercepts GLM requests inside the
 * service worker via CDP Fetch, and exercises the popup -> service worker TEST_API_KEY
 * response chain for success and failure cases (401/404/429/network/timeout/missing key),
 * plus the PING_BACKGROUND version handshake. No real API key or network request is needed.
 *
 * Usage:
 *   node scripts/verify-extension-messaging.js
 *   CHROME_PATH="/path/to/Chrome" node scripts/verify-extension-messaging.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* ignore */ }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method) {
      events.push(m);
    }
  };
  function send(method, params = {}) {
    return new Promise((resolve) => {
      const i = ++id;
      pending.set(i, resolve);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  }
  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) {
      throw new Error((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  }
  return { ws, send, evalJs, events };
}

async function listTargets(port) {
  const res = await fetch('http://127.0.0.1:' + port + '/json/list');
  return res.json();
}

async function waitForTarget(port, predicate, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const targets = await listTargets(port);
    const found = targets.find(predicate);
    if (found) return found;
    await sleep(150);
  }
  throw new Error('等待 Chrome 目标超时');
}

async function waitUntil(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(100);
  }
  throw new Error('等待超时：' + label);
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.error('未找到 Chrome，请设置 CHROME_PATH 环境变量后重试。');
    process.exitCode = 1;
    return;
  }
  const port = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytzh-messaging-'));
  const proc = spawn(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--enable-unsafe-extension-debugging',
    '--autoplay-policy=no-user-gesture-required',
    'about:blank'
  ], { stdio: 'ignore' });

  let browser = null;
  let sw = null;
  let popup = null;
  let exitCode = 0;
  try {
    let version = null;
    for (let i = 0; i < 60; i++) {
      try {
        version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
        break;
      } catch (e) { /* Chrome still starting */ }
      await sleep(250);
    }
    if (!version) throw new Error('无法连接 Chrome DevTools');
    browser = await connect(version.webSocketDebuggerUrl);
    const loaded = await browser.send('Extensions.loadUnpacked', { path: REPO });
    if (!loaded.result || !loaded.result.id) throw new Error('加载扩展失败：' + JSON.stringify(loaded));
    const extId = loaded.result.id;
    await sleep(800);

    const swTarget = await waitForTarget(port, (t) => t.type === 'service_worker' && t.url.includes('/src/background/service-worker.js'));
    sw = await connect(swTarget.webSocketDebuggerUrl);
    await sw.send('Runtime.enable');

    // Intercept GLM calls made by the service worker and return controlled responses.
    // Also intercept the legacy Azure/Edge voices endpoints so the M2 checks stay hermetic (no real network).
    let mockMode = 'success';
    let reqCount = 0;
    const seenAuth = [];
    const MOCK_EDGE_VOICES = [
      { ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Xiaoxiao Online (Natural)', VoiceTag: { ContentCategories: ['News'], VoicePersonalities: ['Warm'] } },
      { ShortName: 'zh-CN-YunxiNeural', Locale: 'zh-CN', Gender: 'Male', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Yunxi Online (Natural)', VoiceTag: { ContentCategories: ['Novel'], VoicePersonalities: ['Lively'] } },
      { ShortName: 'zh-HK-HiuMaanNeural', Locale: 'zh-HK', Gender: 'Female', LocaleName: 'Chinese (Cantonese, Traditional)', FriendlyName: 'Microsoft HiuMaan Online (Natural)', VoiceTag: { ContentCategories: ['General'], VoicePersonalities: ['Friendly'] } }
    ];
    sw.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method !== 'Fetch.requestPaused' || !m.params || !m.params.request) return;
      const url = m.params.request.url || '';
      if (url.includes('speech.platform.bing.com') || url.includes('api.msedgeservices.com')) {
        reqCount++;
        sw.ws.send(JSON.stringify({
          id: 800000 + reqCount,
          method: 'Fetch.fulfillRequest',
          params: {
            requestId: m.params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
            body: Buffer.from(JSON.stringify(MOCK_EDGE_VOICES)).toString('base64')
          }
        }));
        return;
      }
      if (!url.includes('open.bigmodel.cn')) {
        sw.ws.send(JSON.stringify({ id: 900000 + (++reqCount), method: 'Fetch.continueRequest', params: { requestId: m.params.requestId } }));
        return;
      }
      reqCount++;
      const headers = m.params.request.headers || {};
      seenAuth.push(headers.Authorization || headers.authorization || '');
      const respond = (code, body) => {
        sw.ws.send(JSON.stringify({
          id: 800000 + reqCount,
          method: 'Fetch.fulfillRequest',
          params: {
            requestId: m.params.requestId,
            responseCode: code,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Access-Control-Allow-Origin', value: '*' }
            ],
            body: Buffer.from(JSON.stringify(body)).toString('base64')
          }
        }));
      };
      if (mockMode === 'success') {
        respond(200, { choices: [{ message: { content: '连接测试成功。' } }], model: 'glm-4.7-flash' });
      } else if (mockMode === '401') {
        respond(401, { error: { message: '令牌已过期或验证不正确' } });
      } else if (mockMode === '404') {
        respond(404, { error: { message: 'model not found' } });
      } else if (mockMode === '429') {
        respond(429, { error: { message: 'rate limited' } });
      } else if (mockMode === 'network') {
        sw.ws.send(JSON.stringify({ id: 700000 + reqCount, method: 'Fetch.failRequest', params: { requestId: m.params.requestId, errorReason: 'ConnectionRefused' } }));
      } else if (mockMode === 'hang') {
        // Intentionally never fulfill; fetchWithTimeout must reject after 15s.
      }
    });
    await sw.send('Fetch.enable', { patterns: [{ urlPattern: '*open.bigmodel.cn*' }, { urlPattern: '*speech.platform.bing.com*' }, { urlPattern: '*api.msedgeservices.com*' }] });

    const popupTarget = await browser.send('Target.createTarget', { url: 'chrome-extension://' + extId + '/src/popup/popup.html' });
    await sleep(700);
    const popupInfo = await waitForTarget(port, (t) => t.id === popupTarget.result.targetId);
    popup = await connect(popupInfo.webSocketDebuggerUrl);
    await popup.send('Runtime.enable');
    await waitUntil(async () => (await popup.evalJs('document.readyState')) === 'complete', 5000, 'popup load');
    await sleep(500);

    const manifestVersion = await popup.evalJs('chrome.runtime.getManifest().version');
    if (manifestVersion !== '0.3.0') throw new Error('manifest 版本应为 0.3.0，实际 ' + manifestVersion);

    const ping = await popup.evalJs(`new Promise(function (resolve) {
      chrome.runtime.sendMessage({ type: 'PING_BACKGROUND' }, function (resp) {
        resolve({ resp: resp || null, err: chrome.runtime.lastError ? chrome.runtime.lastError.message : '' });
      });
    })`);
    if (!ping.resp || !ping.resp.ok || ping.resp.version !== manifestVersion) {
      throw new Error('PING_BACKGROUND 响应异常：' + JSON.stringify(ping));
    }
    await waitUntil(async () => {
      const t = await popup.evalJs(`document.getElementById('bg-status').textContent`);
      return t.indexOf('已就绪 · v' + manifestVersion) !== -1;
    }, 3000, 'bg-status ready');
    console.log('[PASS] PING_BACKGROUND -> v' + ping.resp.version);

    // Save a test key via the real popup UI.
    await popup.evalJs(`(function () {
      document.getElementById('input-apikey').value = 'mock-valid-key.12345';
      document.getElementById('btn-save-key').click();
      return true;
    })()`);
    await waitUntil(async () => {
      const s = await popup.evalJs(`document.getElementById('key-status').textContent`);
      return s.indexOf('已保存 Key：是') !== -1;
    }, 3000, 'save key');
    console.log('[PASS] popup saved mock key');

    async function runTestKeyCase(label, expectedTexts, waitMs) {
      await popup.evalJs(`(function () {
        const n = document.getElementById('key-note');
        n.textContent = '';
        n.hidden = true;
        document.getElementById('btn-test-key').click();
        return true;
      })()`);
      await waitUntil(async () => {
        const state = await popup.evalJs(`(function () {
          const b = document.getElementById('btn-test-key');
          const n = document.getElementById('key-note');
          return { disabled: b.disabled, text: n.textContent, hidden: n.hidden };
        })()`);
        return !state.disabled && !state.hidden && state.text.indexOf('Key 测试') === 0;
      }, waitMs || 5000, label);
      const note = await popup.evalJs(`document.getElementById('key-note').textContent`);
      for (const needle of expectedTexts) {
        if (note.indexOf(needle) === -1) {
          throw new Error(label + ' 缺少文本 "' + needle + '"，实际：' + note);
        }
      }
      console.log('[PASS] ' + label + ' -> ' + note);
      return note;
    }

    mockMode = 'success';
    const authBefore = reqCount;
    await runTestKeyCase('TEST_API_KEY success', ['Key 测试通过']);
    if (reqCount !== authBefore + 1) throw new Error('成功用例应发起 1 次 GLM 请求');
    if (seenAuth[seenAuth.length - 1] !== 'Bearer mock-valid-key.12345') {
      throw new Error('Authorization 头异常：' + seenAuth[seenAuth.length - 1]);
    }

    mockMode = '401';
    await runTestKeyCase('TEST_API_KEY 401', ['Key 测试失败', 'code=auth', 'HTTP 401', '令牌已过期或验证不正确']);

    mockMode = '404';
    await runTestKeyCase('TEST_API_KEY 404', ['Key 测试失败', 'code=not_found', 'HTTP 404', 'model not found']);

    mockMode = '429';
    // 429 = Key 认证已通过、免费模型限流/繁忙：提示以“Key 有效”开头并附回退链结果
    await runTestKeyCase('TEST_API_KEY 429', ['Key 有效', '限流/繁忙', 'code=rate_limit', 'HTTP 429', 'rate limited']);

    mockMode = 'network';
    await runTestKeyCase('TEST_API_KEY network', ['Key 测试失败', 'code=network', '网络请求失败']);

    mockMode = 'hang';
    await runTestKeyCase('TEST_API_KEY timeout', ['Key 测试失败', 'code=timeout', '超时'], 20000);

    // Missing key path (no network request).
    await popup.evalJs(`(function () {
      document.getElementById('input-apikey').value = '';
      document.getElementById('btn-save-key').click();
      return true;
    })()`);
    await waitUntil(async () => {
      const s = await popup.evalJs(`document.getElementById('key-status').textContent`);
      return s.indexOf('已保存 Key：否') !== -1;
    }, 3000, 'clear key');
    mockMode = 'success';
    const beforeMissing = reqCount;
    await runTestKeyCase('TEST_API_KEY missing key', ['Key 测试失败', '未填写 GLM API Key', 'code=auth']);
    if (reqCount !== beforeMissing) throw new Error('缺少 Key 时不应发起网络请求');

    // ------------------------- M2: multi-provider TTS wiring -------------------------
    // The popup's Azure voice list goes popup -> service worker -> offscreen -> voices
    // endpoint, exercising the real offscreen document lifecycle and message routing.
    // The offscreen document is its own CDP target (not interceptable via the SW session),
    // so this accepts both outcomes: live fetch (network available) or the embedded
    // fallback list (offline) — both prove the full wiring works.
    await waitUntil(async () => {
      const html = await popup.evalJs(`document.getElementById('select-azure-voice').innerHTML`);
      return html.includes('zh-CN-XiaoxiaoNeural');
    }, 15000, 'azure voice list populated (live or fallback)');
    const edgeSelectText = await popup.evalJs(`document.getElementById('azure-voice-hint').textContent`);
    if (!/已加载 \d+ 个中文音色/.test(edgeSelectText)) {
      throw new Error('Azure 音色提示异常：' + edgeSelectText);
    }
    const providerChecked = await popup.evalJs(`document.getElementById('provider-auto').checked`);
    if (!providerChecked) throw new Error('默认音源应为自动（按凭据优先级解析）');
    console.log('[PASS] M2 Azure voice list loaded via offscreen -> ' + edgeSelectText);

    // Preview through the popup with the browser provider (hermetic: no network involved).
    const previewResp = await popup.evalJs(`new Promise(function (resolve) {
      chrome.runtime.sendMessage({ type: 'TTS_PREVIEW', provider: 'browser', voiceName: '' }, function (resp) {
        resolve(resp || null);
      });
    })`);
    if (!previewResp || previewResp.ok !== true || !String(previewResp.previewId).startsWith('preview-')) {
      throw new Error('TTS_PREVIEW 响应异常：' + JSON.stringify(previewResp));
    }
    console.log('[PASS] M2 TTS_PREVIEW round-trip (popup -> SW -> offscreen)');

    // Provider state reflects manual switches and remembers the selected provider.
    const switchToBrowser = await popup.evalJs(`(function () {
      const el = document.getElementById('provider-browser');
      el.checked = true;
      el.dispatchEvent(new Event('change'));
      return true;
    })()`);
    void switchToBrowser;
    await waitUntil(async () => {
      const s = await popup.evalJs(`new Promise(function (resolve) {
        chrome.runtime.sendMessage({ type: 'TTS_PROVIDER_STATE' }, function (resp) { resolve(resp || null); });
      })`);
      return s && s.ok && s.preferred === 'browser' && s.selection === 'browser';
    }, 3000, 'provider switch to browser');
    const stateBrowser = await popup.evalJs(`(function () {
      const el = document.getElementById('provider-azure');
      el.checked = true;
      el.dispatchEvent(new Event('change'));
      return true;
    })()`);
    void stateBrowser;
    await waitUntil(async () => {
      const s = await popup.evalJs(`new Promise(function (resolve) {
        chrome.runtime.sendMessage({ type: 'TTS_PROVIDER_STATE' }, function (resp) { resolve(resp || null); });
      })`);
      // Azure selected manually without credentials resolves to browser built-in fallback.
      return s && s.ok && s.selection === 'azure' && s.preferred === 'browser';
    }, 3000, 'provider switch remembers azure selection');
    console.log('[PASS] M2 provider switch persists and reports via TTS_PROVIDER_STATE');

    const swExceptions = sw.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    const popupExceptions = popup.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    if (swExceptions.length || popupExceptions.length) {
      throw new Error('出现未捕获异常：SW=' + swExceptions.length + ' popup=' + popupExceptions.length);
    }
    console.log('[PASS] no uncaught SW/popup exceptions');
    console.log('All extension messaging checks passed.');
  } catch (err) {
    console.error('[FAIL]', err && err.stack ? err.stack : err);
    exitCode = 1;
  } finally {
    try { popup && popup.ws.close(); } catch (e) {}
    try { sw && sw.ws.close(); } catch (e) {}
    try { browser && browser.ws.close(); } catch (e) {}
    try { proc.kill('SIGTERM'); } catch (e) {}
    await sleep(200);
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  }
  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error('verify-extension-messaging fatal error:', err);
  process.exitCode = 1;
});
