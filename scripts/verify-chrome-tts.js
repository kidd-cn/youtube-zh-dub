#!/usr/bin/env node
'use strict';
/*
 * Local Chrome speechSynthesis probe (PRD §11.2).
 *
 * Usage:
 *   node scripts/verify-chrome-tts.js
 *   CHROME_PATH="/path/to/Chrome" node scripts/verify-chrome-tts.js
 *
 * Launches headless Chrome with CDP on a temporary profile and reports:
 *   - whether speechSynthesis exists
 *   - total voices and Chinese (zh*) voices (expected: system voices such as 婷婷 zh-CN)
 *   - state transitions for speak / pause / resume / cancel
 *
 * Note: headless environments often have no real audio output, so onstart may fire while
 * onend does not. Real audible playback and background-tab behavior must be checked manually
 * in desktop Chrome (see README manual E2E checklist).
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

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
  return new Promise(function (resolve, reject) {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', function () {
      const port = srv.address().port;
      srv.close(function () { resolve(port); });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectPage(port) {
  let wsUrl = null;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list');
      const list = await res.json();
      const page = list.find(function (t) { return t.type === 'page'; });
      if (page && page.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch (e) { /* Chrome still starting */ }
    await sleep(250);
  }
  if (!wsUrl) throw new Error('无法连接 Chrome DevTools 页面');
  const ws = new WebSocket(wsUrl);
  await new Promise(function (resolve, reject) { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = function (ev) {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  function send(method, params) {
    return new Promise(function (resolve) {
      const i = ++id;
      pending.set(i, resolve);
      ws.send(JSON.stringify({ id: i, method: method, params: params || {} }));
    });
  }
  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression: expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) {
      throw new Error((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  }
  return { send: send, evalJs: evalJs, close: function () { try { ws.close(); } catch (e) {} } };
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.error('未找到 Chrome，请设置 CHROME_PATH 环境变量后重试。');
    process.exitCode = 1;
    return;
  }
  const port = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytzh-chrome-tts-'));
  console.log('Chrome: ' + chrome);
  console.log('Profile: ' + profileDir);

  const proc = spawn(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--autoplay-policy=no-user-gesture-required',
    'about:blank'
  ], { stdio: 'ignore' });

  let client = null;
  let exitCode = 0;
  try {
    client = await connectPage(port);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Page.navigate', { url: 'data:text/html,<html><body>YTZH speechSynthesis probe</body></html>' });
    await sleep(800);

    const probe = await client.evalJs(`new Promise(async (resolve) => {
      const out = { available: typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined' };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      if (!out.available) { resolve(out); return; }
      let voices = speechSynthesis.getVoices();
      if (!voices.length) { await sleep(1500); voices = speechSynthesis.getVoices(); }
      out.totalVoices = voices.length;
      out.zhVoices = voices.filter((v) => /^zh(?:[-_]|$)/i.test(v.lang || '')).map((v) => ({
        name: v.name, lang: v.lang, local: !!v.localService, default: !!v.default
      }));
      const zh = voices.find((v) => /^zh-CN/i.test(v.lang || '') && v.default)
        || voices.find((v) => /^zh-CN/i.test(v.lang || ''))
        || voices.find((v) => /^zh/i.test(v.lang || '')) || null;
      out.selectedVoice = zh ? { name: zh.name, lang: zh.lang } : null;
      if (!zh) { resolve(out); return; }
      const events = [];
      const t0 = performance.now();
      const mark = (name, extra) => events.push(Object.assign({ t: Math.round(performance.now() - t0), name }, extra || {}));
      const u = new SpeechSynthesisUtterance('你好，这是一个中文语音合成测试。');
      u.voice = zh;
      u.lang = zh.lang;
      u.rate = 1;
      u.onstart = () => mark('start');
      u.onend = () => mark('end');
      u.onerror = (e) => mark('error', { error: e.error });
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
      await sleep(700);
      const beforePause = { speaking: speechSynthesis.speaking, paused: speechSynthesis.paused };
      speechSynthesis.pause();
      await sleep(350);
      const afterPause = { speaking: speechSynthesis.speaking, paused: speechSynthesis.paused };
      speechSynthesis.resume();
      await sleep(350);
      const afterResume = { speaking: speechSynthesis.speaking, paused: speechSynthesis.paused };
      speechSynthesis.cancel();
      await sleep(350);
      const afterCancel = { speaking: speechSynthesis.speaking, paused: speechSynthesis.paused };
      out.states = { beforePause, afterPause, afterResume, afterCancel };
      out.events = events;
      resolve(out);
    })`);

    console.log('speechSynthesis available: ' + probe.available);
    if (!probe.available) {
      exitCode = 1;
    } else {
      console.log('Total voices: ' + probe.totalVoices);
      console.log('Chinese voices (' + probe.zhVoices.length + '):');
      for (const v of probe.zhVoices) {
        console.log('  - ' + v.name + ' [' + v.lang + (v.local ? ', local' : ', remote') + (v.default ? ', default' : '') + ']');
      }
      console.log('Selected voice: ' + (probe.selectedVoice ? probe.selectedVoice.name + ' [' + probe.selectedVoice.lang + ']' : '(none)'));
      if (!probe.zhVoices.length) {
        console.log('ERROR: 未检测到任何中文语音。请在系统设置中安装中文语音后重试。');
        exitCode = 1;
      } else {
        console.log('States: ' + JSON.stringify(probe.states));
        console.log('Events: ' + JSON.stringify(probe.events));
        if (probe.states && probe.states.afterPause && probe.states.afterPause.paused !== true) {
          console.log('ERROR: pause() 未使 speechSynthesis.paused 变为 true');
          exitCode = 1;
        }
        if (probe.states && probe.states.afterResume && probe.states.afterResume.paused !== false) {
          console.log('ERROR: resume() 未使 speechSynthesis.paused 变为 false');
          exitCode = 1;
        }
        if (probe.states && probe.states.afterCancel && probe.states.afterCancel.speaking !== false) {
          console.log('ERROR: cancel() 未停止 speechSynthesis');
          exitCode = 1;
        }
      }
      console.log('');
      console.log('提示：无头环境通常没有真实音频输出，onstart/onend 与实际出声、后台标签页持续播放需在桌面 Chrome 中手动验证。');
    }
  } catch (err) {
    console.error('verify-chrome-tts failed:', err);
    exitCode = 1;
  } finally {
    if (client) client.close();
    try { proc.kill('SIGTERM'); } catch (e) {}
    await sleep(200);
    try { proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  }
  process.exitCode = exitCode;
}

main().catch(function (err) {
  console.error('verify-chrome-tts fatal error:', err);
  process.exitCode = 1;
});
