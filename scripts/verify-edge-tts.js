#!/usr/bin/env node
'use strict';
/*
 * Real-network verification of the Edge TTS service used by M2 (docs/TECH-NOTES.md §6).
 *
 * Uses the extension's own src/shared/edge-tts.js module (the code that actually ships):
 *  1. Sec-MS-GEC v2 token generation (format + 5-minute window property).
 *  2. Chinese voice list fetch from the live service (count, names, source).
 *  3. A real synthesis of a sample Chinese sentence over WSS: audio bytes, MP3 magic,
 *     first-audio latency and total duration.
 *
 * Node's built-in (undici) WebSocket is rejected by the endpoint (missing Edge-like
 * handshake headers); the Chrome extension connects with the browser's own WebSocket,
 * which sends chrome-extension:// Origin + Chrome UA and is accepted (verified).
 * For this probe we therefore inject a minimal raw-TLS WebSocket client that reproduces
 * the accepted handshake.
 *
 * Nothing is persisted unless --save <path> is given (synthesized audio is never cached
 * by the extension; this script only writes where you explicitly ask it to).
 *
 * Usage:
 *   node scripts/verify-edge-tts.js
 *   node scripts/verify-edge-tts.js --voice zh-CN-YunxiNeural --text "你好世界" --save /tmp/sample.mp3
 */
const tls = require('node:tls');
const crypto = require('node:crypto');
require('../src/shared/constants.js');
const YTZH = globalThis.YTZH;
const E = require('../src/shared/edge-tts.js');

const CHROMIUM_FULL_VERSION = YTZH.EDGE_TTS.CHROMIUM_FULL_VERSION;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/' + CHROMIUM_FULL_VERSION.split('.').slice(0, 1)[0] + '.0.0.0 Safari/537.36 Edg/' +
  CHROMIUM_FULL_VERSION.split('.').slice(0, 1)[0] + '.0.0.0';

// ---------------------------------------------------------------------------
// Minimal raw-TLS WebSocket client (client frames are masked per RFC 6455).
// Implements the small surface EdgeSpeechTTS uses: url, binaryType, send(text),
// close(), onopen/onmessage/onerror/onclose, message events shaped {data}.
// ---------------------------------------------------------------------------
class RawTlsWebSocket {
  constructor(url) {
    this.url = url;
    this.binaryType = 'arraybuffer';
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._destroyed = false;
    const u = new URL(url);
    if (u.protocol !== 'wss:') throw new Error('only wss supported');
    const key = crypto.randomBytes(16).toString('base64');
    const req = [
      'GET ' + u.pathname + u.search + ' HTTP/1.1',
      'Host: ' + u.host,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: ' + key,
      'Sec-WebSocket-Version: 13',
      'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      'Pragma: no-cache',
      'Cache-Control: no-cache',
      'Accept-Encoding: gzip, deflate, br',
      'Accept-Language: en-US,en;q=0.9',
      'User-Agent: ' + USER_AGENT,
      '\r\n'
    ].join('\r\n');
    this._buf = Buffer.alloc(0);
    this._handshaken = false;
    this._fragments = [];
    this._sock = tls.connect({ host: u.hostname, port: 443, servername: u.hostname }, () => {
      this._sock.write(req);
    });
    this._sock.setTimeout(30000, () => this._fail('timeout'));
    this._sock.on('data', (d) => this._feed(d));
    this._sock.on('error', () => this._fail('socket error'));
    this._sock.on('close', () => {
      if (this._destroyed) return;
      this._destroyed = true;
      if (this.onclose) this.onclose({ code: 1006, reason: '' });
    });
  }

  _fail(msg) {
    if (this._destroyed) return;
    this._destroyed = true;
    try { this._sock.destroy(); } catch (e) { /* ignore */ }
    if (this.onerror) this.onerror({ message: msg });
  }

  _feed(data) {
    this._buf = Buffer.concat([this._buf, data]);
    if (!this._handshaken) {
      const idx = this._buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = this._buf.slice(0, idx).toString();
      this._buf = this._buf.slice(idx + 4);
      this._handshaken = true;
      if (!head.split('\r\n')[0].includes('101')) {
        this._fail('handshake rejected: ' + head.split('\r\n')[0]);
        return;
      }
      if (this.onopen) this.onopen();
    }
    while (this._buf.length >= 2) {
      const b0 = this._buf[0], b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        len = Number(this._buf.readBigUInt64BE(2));
        off = 10;
      }
      if (this._buf.length < off + len) return;
      const payload = this._buf.slice(off, off + len);
      this._buf = this._buf.slice(off + len);
      if (opcode === 0x9) { // ping -> pong
        this._writeFrame(0xA, payload);
        continue;
      }
      if (opcode === 0x8) { // close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        this._destroyed = true;
        try { this._sock.destroy(); } catch (e) { /* ignore */ }
        if (this.onclose) this.onclose({ code: code, reason: '' });
        return;
      }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragments);
          this._fragments = [];
          let out;
          if (opcode === 0x1) {
            out = full.toString('utf8');
          } else {
            out = full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
          }
          if (this.onmessage) this.onmessage({ data: out });
        }
      }
    }
  }

  _writeFrame(opcode, payload) {
    const mask = crypto.randomBytes(4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    try { this._sock.write(Buffer.concat([header, mask, masked])); } catch (e) { /* ignore */ }
  }

  send(text) {
    this._writeFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  close() {
    if (this._destroyed) return;
    this._writeFrame(0x8, Buffer.from([0x03, 0xE8]));
    this._destroyed = true;
    setTimeout(() => { try { this._sock.destroy(); } catch (e) { /* ignore */ } }, 150);
  }
}

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

async function main() {
  console.log('Edge TTS 实网验证（speech.platform.bing.com 非官方接口）');
  console.log('Sec-MS-GEC-Version = 2-' + CHROMIUM_FULL_VERSION);

  // 1) Token generation
  const now = Date.now();
  const gec = E.generateSecMsGec(now / 1000);
  if (!/^[0-9A-F]{16}-[0-9A-F]{64}$/.test(gec)) throw new Error('Sec-MS-GEC 格式异常: ' + gec);
  const gecWindowBase = now - (now % 300000);
  const gec2 = E.generateSecMsGec((gecWindowBase + 1000) / 1000);
  if (gec2 !== gec) throw new Error('Sec-MS-GEC 5 分钟窗口内不恒定');
  console.log('\n[1] Sec-MS-GEC v2 令牌: ' + gec.slice(0, 20) + '…（窗口内恒定 ✓，格式 ✓）');

  // 2) Voice list
  const tts = new E.EdgeSpeechTTS({});
  const voicesT0 = Date.now();
  const res = await tts.getEdgeVoices({ allowFetch: true });
  const voicesMs = Date.now() - voicesT0;
  if (!res.voices.length) throw new Error('音色列表为空');
  const groups = E.groupVoicesByLocale(res.voices);
  console.log('\n[2] 中文音色列表: ' + res.voices.length + ' 个（source=' + res.source + ', ' + voicesMs + 'ms）');
  for (const g of groups) {
    console.log('    ' + g.label + ': ' + g.voices.map((v) => v.displayName + '/' + v.name).join(', '));
  }
  if (res.source === 'fallback') {
    console.log('    注意：实时拉取失败，以上为内置兜底清单（网络可能不通）');
  }

  // 3) Real synthesis (raw-TLS WebSocket injected; the extension uses the browser WebSocket)
  const text = argValue('--text', '大家好，欢迎收看本期节目。');
  const voice = argValue('--voice', 'zh-CN-XiaoxiaoNeural');
  const savePath = argValue('--save', null);
  console.log('\n[3] 真实合成: voice=' + voice + ' text="' + text + '"');
  let firstAudioMs = 0;
  let chunkCount = 0;
  const synthT0 = Date.now();
  const mp3 = await tts._runSession({
    text: text,
    voiceName: voice,
    rate: 1,
    WebSocket: RawTlsWebSocket,
    onAudio: function (chunk) {
      chunkCount += 1;
      if (!firstAudioMs) firstAudioMs = Date.now() - synthT0;
    }
  });
  const totalMs = Date.now() - synthT0;
  const magicOk = mp3.length >= 2 &&
    ((mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0) || (mp3[0] === 0x49 && mp3[1] === 0x44 && mp3[2] === 0x33));
  if (!mp3.length) throw new Error('未收到任何音频');
  if (!magicOk) throw new Error('音频不是有效的 MP3 流（magic 不符）');
  const durationSec = (mp3.length * 8) / 48000; // 48 kbit/s CBR
  console.log('    音频: ' + mp3.length + ' 字节（' + chunkCount + ' 个分块）≈ ' + durationSec.toFixed(1) + ' 秒 @48kbps');
  console.log('    首包延迟: ' + firstAudioMs + 'ms，合成总耗时: ' + totalMs + 'ms');
  console.log('    MP3 magic ✓');
  if (savePath) {
    const fs = require('node:fs');
    fs.writeFileSync(savePath, Buffer.from(mp3));
    console.log('    已保存到 ' + savePath + '（仅在显式要求时落盘）');
  }

  console.log('\nEdge TTS 验证通过。');
}

main().catch(function (err) {
  console.error('[FAIL] Edge TTS 验证失败:', (err && err.message) || err);
  process.exitCode = 1;
});
