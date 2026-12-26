/*
 * Edge TTS provider (M2): Microsoft's unofficial (free) neural TTS endpoint, as used by
 * the Edge "Read Aloud" feature. Implements the same TTSProvider interface as
 * BrowserSpeechTTS so the offscreen document can switch between them per sentence.
 *
 * Protocol facts verified against the live service on 2026-12-26 (see docs/TECH-NOTES.md §6):
 *  - WSS: wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1
 *    (works with any Origin — including chrome-extension:// — and without cookies;
 *    the api.msedgeservices.com alternative currently returns 403 and is kept as backup).
 *  - Sec-MS-GEC v2 token required (v1 SHA-256-only tokens are rejected with HTTP 403).
 *  - Voice list: same host + /voices/list, 309 voices total, 14 Chinese.
 *  - Audio: header-framed binary MP3 chunks (24 kHz / 48 kbit/s mono), turn ends with a
 *    "Path:turn.end" text frame. First-audio latency measured ≈1.3–1.4 s for short sentences.
 *
 * The TrustedClientToken below is the public token embedded in the Edge browser Read Aloud
 * client. It is not a secret and grants no account access (free anonymous endpoint).
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.EDGE_TTS ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});
  const E = (C && C.EDGE_TTS) || {};

  // ---------------------------------------------------------------------------
  // Sec-MS-GEC v2 token (port of the reference edge-tts drm.py, validated
  // byte-for-byte against it on 2026-12-26; see TECH-NOTES §6 for the algorithm).
  // ---------------------------------------------------------------------------
  const WIN_EPOCH = 11644473600;
  const U32 = 0xFFFFFFFF;

  const SHA256_INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const SHA256_STATE = [0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2];
  const SHA256_SCHEDULE = [0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6, 0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564];

  // Standard SHA-256 round constants (FIPS 180-4, 64 entries).
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  const SHA256_ADJUSTMENT = 0xc9dc06a7;
  const BLOCK_CONSTANTS = K.slice(0, 14).concat([SHA256_ADJUSTMENT], K.slice(15));
  const SIGMA0_ADJUSTMENT = 0x059c0b80;
  const SIGMA1_ADJUSTMENT = 0x000b92c0;

  const CS64_COEFFICIENTS = [
    [0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038], [0xc89c5933, 0xb328cbdf],
    [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c], [0xe92491b1, 0x607801c6], [0xf0a5b9d5, 0x82b2c1fb],
    [0x06064cf3, 0xfa51a3da], [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61],
    [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167]
  ];
  const CS64_FACTOR = 0x82893933;
  const CS64_ADJUSTMENT0 = 0xf2f90b1a;
  const CS64_ADJUSTMENT1 = 0x0b1a0000;

  function rol16(value) {
    value = value >>> 0;
    return (((value << 16) | (value >>> 16)) >>> 0);
  }

  // Small sigma (schedule expansion). ROTR halves must be OR-ed before XOR: Python's
  // arbitrary-precision `x >> n ^ x << (32-n)` trick silently truncates in JS.
  function sigma0(value) {
    return ((((value >>> 7) | (value << 25)) ^ ((value >>> 18) | (value << 14)) ^ (value >>> 3)) >>> 0);
  }
  function sigma1(value) {
    return ((((value >>> 17) | (value << 15)) ^ ((value >>> 19) | (value << 13)) ^ (value >>> 10)) >>> 0);
  }
  // Big sigma (compression rounds).
  function bigSigma0(x) {
    return ((((x >>> 2) | (x << 30)) ^ ((x >>> 13) | (x << 19)) ^ ((x >>> 22) | (x << 10))) >>> 0);
  }
  function bigSigma1(x) {
    return ((((x >>> 6) | (x << 26)) ^ ((x >>> 11) | (x << 21)) ^ ((x >>> 25) | (x << 7))) >>> 0);
  }

  function wordsLe4Even(data) {
    const paddedLen = data.length + ((4 - (data.length % 4)) % 4);
    const padded = new Uint8Array(paddedLen);
    padded.set(data);
    const words = [];
    const dv = new DataView(padded.buffer);
    for (let i = 0; i < paddedLen; i += 4) words.push(dv.getUint32(i, true));
    if (words.length % 2 !== 0) words.push(0);
    return words;
  }

  function sha256Rounds(state, words, constants, firstRound) {
    const start = firstRound || 0;
    let a = state[0], b = state[1], c = state[2], d = state[3];
    let e = state[4], f = state[5], g = state[6], h = state[7];
    for (let i = start; i < 64; i++) {
      const t1 = (h + bigSigma1(e) + (g ^ (e & (f ^ g))) + constants[i] + words[i]) >>> 0;
      const t2 = (bigSigma0(a) + ((a & b) | (c & (a | b)))) >>> 0;
      h = g; g = f; f = e;
      e = (d + t1) >>> 0;
      d = c; c = b; b = a;
      a = (t1 + t2) >>> 0;
    }
    return [a, b, c, d, e, f, g, h];
  }

  function expandSchedule(words, firstWord) {
    for (let i = firstWord; i < 64; i++) {
      const x = words[i - 2], y = words[i - 15];
      words.push((sigma1(x) + words[i - 7] + sigma0(y) + words[i - 16]) >>> 0);
    }
  }

  function beWord(data, start, end) {
    let v = 0;
    for (let i = start; i < end; i++) v = (((v << 8) | data[i]) >>> 0);
    return v;
  }

  const sha256InitCache = new Map();
  function sha256Init(data7) {
    const key = String(data7[0]) + ',' + String(data7[1]) + ',' + String(data7[2]) + ',' +
      String(data7[3]) + ',' + String(data7[4]) + ',' + String(data7[5]) + ',' + String(data7[6]);
    if (sha256InitCache.has(key)) return sha256InitCache.get(key);
    const words = new Array(14).fill(0);
    words.push(beWord(data7, 0, 3));
    words.push(beWord(data7, 3, 7));
    for (let index = 16; index < 30; index++) {
      let value = SHA256_SCHEDULE[index - 16];
      if (index - 2 >= 14) {
        value += (index === 16) ? ((sigma1(words[index - 2]) ^ SIGMA1_ADJUSTMENT) >>> 0) : sigma1(words[index - 2]);
      }
      if (index - 7 >= 14) value += words[index - 7];
      if (index - 15 >= 14) {
        value += (index === 29) ? ((sigma0(words[index - 15]) ^ SIGMA0_ADJUSTMENT) >>> 0) : sigma0(words[index - 15]);
      }
      words.push(value >>> 0);
    }
    words.push((sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - K[14]) >>> 0);
    expandSchedule(words, 31);
    // Rounds 0..13 are pre-baked into SHA256_STATE; resume at round 14 (drm.py first_round=14).
    const working = sha256Rounds(SHA256_STATE, words, BLOCK_CONSTANTS, 14);
    const state = SHA256_INITIAL.map(function (x, i) { return (x + working[i]) >>> 0; });
    sha256InitCache.set(key, state);
    return state;
  }

  function sha256Digest(data) {
    if (data.length < 7) throw new Error('Token salt must contain at least seven bytes');
    const length = 57 + data.length;
    const zeroCount = (((55 - length) % 64) + 64) % 64;
    const total = data.length - 7 + 1 + zeroCount + 8;
    const full = new Uint8Array(total);
    full.set(data.slice(7), 0);
    full[data.length - 7] = 0x80;
    const dv = new DataView(full.buffer);
    dv.setUint32(total - 8, Math.floor((length * 8) / 4294967296));
    dv.setUint32(total - 4, (length * 8) >>> 0);
    let state = sha256Init(data.slice(0, 7));
    for (let off = 0; off < total; off += 64) {
      const words = [];
      const block = new DataView(full.buffer, off, 64);
      for (let i = 0; i < 64; i += 4) words.push(block.getUint32(i));
      expandSchedule(words, 16);
      const working = sha256Rounds(state, words, K, 0);
      state = state.map(function (x, i) { return (x + working[i]) >>> 0; });
    }
    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    state.forEach(function (w, i) { odv.setUint32(i * 4, w >>> 0); });
    return out;
  }

  function cs64Digest(data, digest) {
    const ddv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
    const keyA = (ddv.getUint32(0, true) | 1) >>> 0;
    const keyB = (ddv.getUint32(4, true) | 1) >>> 0;
    const factors = [Math.imul(keyA, CS64_FACTOR) >>> 0, Math.imul(keyB, CS64_FACTOR) >>> 0];
    const terms = CS64_COEFFICIENTS.map(function (pair, index) {
      return Math.imul(pair[0], factors[index % 2]) >>> 0;
    });
    const offsets = CS64_COEFFICIENTS.map(function (pair) { return pair[1]; });
    const withLead = new Uint8Array(data.length + 1);
    withLead[0] = 0;
    withLead.set(data, 1);
    const words = wordsLe4Even(withLead);
    for (let index = 0; index < words.length; index++) {
      const word = words[index];
      let term = Math.imul(word, index % 2 === 0 ? keyA : keyB) >>> 0;
      let offset = Math.imul(rol16(word), index % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
      if (index === 0) {
        term = (term + Math.imul(CS64_ADJUSTMENT0, factors[0])) >>> 0;
        offset = (offset + CS64_ADJUSTMENT1) >>> 0;
      }
      terms.push(term);
      offsets.push(offset);
    }
    let swapAcc = 0, swapLast = 0, state = 0, acc = 0;
    for (let index = 0; index < terms.length; index += 2) {
      const x = terms[index], y = terms[index + 1];
      let t = rol16((offsets[index] + x) >>> 0);
      let q = Math.imul(t, 0x76f50f34) >>> 0;
      swapAcc = (swapAcc + (Math.imul(rol16(q), 0xc3efea97) + q)) >>> 0;
      t = rol16((offsets[index + 1] + y) >>> 0);
      q = Math.imul(t, 0x1881ce3c) >>> 0;
      swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
      swapAcc = (swapAcc + swapLast) >>> 0;

      state = (Math.imul(state, keyA) + x) >>> 0;
      state = Math.imul(rol16(state), 0xcf98b111) >>> 0;
      state = Math.imul(rol16(state), 0x87085b9f) >>> 0;
      state = Math.imul(rol16(state), 0x12ceb96d) >>> 0;
      state = Math.imul(rol16(state), 0x257e1d83) >>> 0;
      acc = (acc + state) >>> 0;
      let t2 = (Math.imul(state, keyB) + y) >>> 0;
      t2 = Math.imul(rol16(t2), 0xa27416f5) >>> 0;
      t2 = Math.imul(rol16(t2), 0xd38396ff) >>> 0;
      state = Math.imul(rol16(Math.imul(rol16(t2), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0;
      acc = (acc + state) >>> 0;
    }
    return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
  }

  const tokenHashCache = new Map();
  function tokenHash(data) {
    let key = '';
    for (let i = 0; i < data.length; i++) key += String.fromCharCode(data[i]);
    if (tokenHashCache.has(key)) return tokenHashCache.get(key);
    const digest = sha256Digest(data);
    const pair = cs64Digest(data, digest);
    const cs64 = new Uint8Array(8);
    const cdv = new DataView(cs64.buffer);
    cdv.setUint32(0, pair[0], true);
    cdv.setUint32(4, pair[1], true);
    let cs64Hex = '';
    for (let i = 0; i < 8; i++) cs64Hex += cs64[i].toString(16).padStart(2, '0');
    let digestHex = '';
    for (let i = 0; i < 32; i++) digestHex += digest[i].toString(16).padStart(2, '0');
    const out = [cs64Hex.toUpperCase(), digestHex.toUpperCase()];
    tokenHashCache.set(key, out);
    return out;
  }

  // ticks = (unixSeconds + WIN_EPOCH - ((unixSeconds + WIN_EPOCH) % 300)) * 1e7 (as doubles,
  // matching the reference implementation's float math bit-for-bit).
  function generateSecMsGec(unixSeconds) {
    let ticks = Number(unixSeconds);
    ticks += WIN_EPOCH;
    ticks -= ticks % 300;
    ticks *= 1e7; // S_TO_NS / 100
    const str = ticks.toFixed(0) + (E.TRUSTED_CLIENT_TOKEN || '6A5AA1D4EAFF4E9FB37E23D68491D6F4');
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xff;
    const pair = tokenHash(bytes);
    return pair[0] + '-' + pair[1];
  }

  function generateMuid() {
    const bytes = new Uint8Array(16);
    const cryptoObj = (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues)
      ? globalThis.crypto : null;
    if (cryptoObj) cryptoObj.getRandomValues(bytes);
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    let hex = '';
    for (let i = 0; i < 16; i++) hex += bytes[i].toString(16).padStart(2, '0').toUpperCase();
    return hex;
  }

  // ---------------------------------------------------------------------------
  // Protocol message builders + binary frame parser
  // ---------------------------------------------------------------------------
  function edgeDateHeader(date) {
    const d = date ? new Date(date) : new Date();
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const pad = function (n) { return String(n).padStart(2, '0'); };
    return days[d.getUTCDay()] + ' ' + months[d.getUTCMonth()] + ' ' + pad(d.getUTCDate()) + ' ' +
      d.getUTCFullYear() + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' +
      pad(d.getUTCSeconds()) + ' GMT+0000 (Coordinated Universal Time)';
  }

  function randomHexId() {
    const bytes = new Uint8Array(16);
    const cryptoObj = (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues)
      ? globalThis.crypto : null;
    if (cryptoObj) cryptoObj.getRandomValues(bytes);
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    let hex = '';
    for (let i = 0; i < 16; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
  }

  function buildEdgeTtsUrl(endpoint, nowMs) {
    const gec = generateSecMsGec((nowMs != null ? nowMs : Date.now()) / 1000);
    const version = E.SEC_MS_GEC_VERSION || ('2-' + (E.CHROMIUM_FULL_VERSION || '143.0.3650.75'));
    return endpoint +
      '?TrustedClientToken=' + (E.TRUSTED_CLIENT_TOKEN || '') +
      '&Sec-MS-GEC=' + gec +
      '&Sec-MS-GEC-Version=' + encodeURIComponent(version);
  }

  function buildSpeechConfigMessage(nowMs) {
    return 'X-Timestamp:' + edgeDateHeader(nowMs) + '\r\n' +
      'Content-Type:application/json; charset=utf-8\r\n' +
      'Path:speech.config\r\n\r\n' +
      '{"context":{"synthesis":{"audio":{"metadataoptions":' +
      '{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},' +
      '"outputFormat":"' + (E.OUTPUT_FORMAT || 'audio-24khz-48kbitrate-mono-mp3') + '"}}}}';
  }

  function escapeSsmlText(text) {
    return String(text == null ? '' : text)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function buildSsmlRequest(payload) {
    const voice = String(payload.voiceName || E.DEFAULT_VOICE || 'zh-CN-XiaoxiaoNeural');
    const rateNum = Math.max(0.5, Math.min(1.3, Number(payload.rate) || 1));
    const percent = Math.round((rateNum - 1) * 100);
    const rate = (percent >= 0 ? '+' : '') + percent + '%';
    const requestId = payload.requestId || randomHexId();
    // The trailing "Z" on X-Timestamp is intentionally kept: Microsoft's endpoint expects it.
    return 'X-RequestId:' + requestId + '\r\n' +
      'Content-Type:application/ssml+xml\r\n' +
      'X-Timestamp:' + edgeDateHeader(payload.nowMs) + 'Z\r\n' +
      'Path:ssml\r\n\r\n' +
      "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>" +
      "<voice name='" + escapeSsmlText(voice) + "'>" +
      "<prosody pitch='+0Hz' rate='" + rate + "' volume='+0%'>" +
      escapeSsmlText(payload.text) +
      '</prosody></voice></speak>';
  }

  // Binary WS frame: [2-byte BE header length][header text][payload bytes].
  function parseAudioFrame(data) {
    let bytes = null;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (data && data.buffer instanceof ArrayBuffer) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (!bytes || bytes.length < 2) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLen = dv.getUint16(0);
    if (2 + headerLen > bytes.length) return null;
    let header = '';
    for (let i = 0; i < headerLen; i++) header += String.fromCharCode(bytes[2 + i]);
    if (header.indexOf('Path:audio') === -1) return { path: 'other', audio: null };
    const audio = bytes.slice(2 + headerLen);
    return { path: 'audio', audio: audio.length ? audio : null };
  }

  function isTurnEndMessage(text) {
    return typeof text === 'string' && text.indexOf('Path:turn.end') !== -1;
  }

  // ---------------------------------------------------------------------------
  // Voice list: parsing, grouping, static fallback (verified data 2026-12-26)
  // ---------------------------------------------------------------------------
  const LOCALE_LABELS = {
    'zh-CN': '普通话（中国大陆）',
    'zh-CN-liaoning': '东北话（中国东北）',
    'zh-CN-shaanxi': '陕西话（中原官话）',
    'zh-TW': '国语（台湾）',
    'zh-HK': '粤语（香港）'
  };
  const BASE_LOCALE_LABELS = {
    'zh-CN': '普通话（中国大陆）',
    'zh-TW': '国语（台湾）',
    'zh-HK': '粤语（香港）'
  };
  const VOICE_DISPLAY_NAMES = {
    'zh-CN-XiaoxiaoNeural': '晓晓',
    'zh-CN-XiaoyiNeural': '晓伊',
    'zh-CN-YunjianNeural': '云健',
    'zh-CN-YunxiNeural': '云希',
    'zh-CN-YunxiaNeural': '云夏',
    'zh-CN-YunyangNeural': '云扬',
    'zh-CN-liaoning-XiaobeiNeural': '晓北',
    'zh-CN-shaanxi-XiaoniNeural': '晓妮',
    'zh-HK-HiuGaaiNeural': '曉佳',
    'zh-HK-HiuMaanNeural': '曉曼',
    'zh-HK-WanLungNeural': '雲龍',
    'zh-TW-HsiaoChenNeural': '曉臻',
    'zh-TW-YunJheNeural': '雲哲',
    'zh-TW-HsiaoYuNeural': '曉雨'
  };
  const BASE_LOCALE_ORDER = { 'zh-CN': 0, 'zh-TW': 1, 'zh-HK': 2 };

  function normalizeVoiceEntry(entry) {
    const name = String(entry.ShortName || entry.shortName || entry.name || '');
    if (!name) return null;
    const locale = String(entry.Locale || entry.locale || (name.split('-').slice(0, 2).join('-')) || 'zh-CN');
    const gender = String(entry.Gender || entry.gender || '');
    const categories = (entry.VoiceTag && entry.VoiceTag.ContentCategories) || entry.categories || [];
    const personalities = (entry.VoiceTag && entry.VoiceTag.VoicePersonalities) || entry.personalities || [];
    const displayName = VOICE_DISPLAY_NAMES[name] || name;
    const baseLocale = locale.split('-').slice(0, 2).join('-');
    const localeLabel = LOCALE_LABELS[locale] || BASE_LOCALE_LABELS[baseLocale] || locale;
    return {
      name: name,
      locale: locale,
      baseLocale: baseLocale,
      localeName: String(entry.LocaleName || entry.localeName || ''),
      localeLabel: localeLabel,
      gender: gender,
      genderLabel: gender === 'Male' ? '男' : gender === 'Female' ? '女' : '',
      friendlyName: String(entry.FriendlyName || entry.friendlyName || ''),
      categories: Array.isArray(categories) ? categories : [],
      personalities: Array.isArray(personalities) ? personalities : [],
      displayName: displayName,
      label: displayName + '（' + localeLabel + (gender === 'Male' ? ' · 男' : gender === 'Female' ? ' · 女' : '') + '）',
      default: name === (E.DEFAULT_VOICE || 'zh-CN-XiaoxiaoNeural')
    };
  }

  function parseVoicesList(json) {
    const entries = Array.isArray(json) ? json : [];
    const out = [];
    for (let i = 0; i < entries.length; i++) {
      const v = normalizeVoiceEntry(entries[i]);
      if (v && /^zh(?:[-_]|$)/i.test(v.locale)) out.push(v);
    }
    out.sort(function (a, b) {
      const baseDiff = (BASE_LOCALE_ORDER[a.baseLocale] != null ? BASE_LOCALE_ORDER[a.baseLocale] : 9) -
        (BASE_LOCALE_ORDER[b.baseLocale] != null ? BASE_LOCALE_ORDER[b.baseLocale] : 9);
      if (baseDiff !== 0) return baseDiff;
      // Default voice (晓晓) first inside its group, then dialects, then alphabetical.
      if (a.default !== b.default) return a.default ? -1 : 1;
      const aDialect = a.locale !== a.baseLocale ? 1 : 0;
      const bDialect = b.locale !== b.baseLocale ? 1 : 0;
      if (aDialect !== bDialect) return aDialect - bDialect;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    return out;
  }

  function groupVoicesByLocale(voices) {
    const groups = [];
    const byBase = new Map();
    const list = voices || [];
    for (let i = 0; i < list.length; i++) {
      const base = list[i].baseLocale || list[i].locale;
      if (!byBase.has(base)) {
        const group = { locale: base, label: BASE_LOCALE_LABELS[base] || base, voices: [] };
        byBase.set(base, group);
        groups.push(group);
      }
      byBase.get(base).voices.push(list[i]);
    }
    groups.sort(function (a, b) {
      const ao = BASE_LOCALE_ORDER[a.locale] != null ? BASE_LOCALE_ORDER[a.locale] : 9;
      const bo = BASE_LOCALE_ORDER[b.locale] != null ? BASE_LOCALE_ORDER[b.locale] : 9;
      return ao - bo;
    });
    return groups;
  }

  // Static fallback: full Chinese voice list fetched from the live service on 2026-12-26
  // (14 voices incl. Cantonese / Taiwan / 东北话 / 陕西话). Used when the fetch fails.
  const FALLBACK_ZH_VOICES_RAW = [
    { ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Xiaoxiao Online (Natural) - Chinese (Mandarin, Simplified)', VoiceTag: { ContentCategories: ['News', 'Novel'], VoicePersonalities: ['Warm'] } },
    { ShortName: 'zh-CN-XiaoyiNeural', Locale: 'zh-CN', Gender: 'Female', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Xiaoyi Online (Natural) - Chinese (Mandarin, Simplified)', VoiceTag: { ContentCategories: ['Cartoon', 'Novel'], VoicePersonalities: ['Lively'] } },
    { ShortName: 'zh-CN-YunjianNeural', Locale: 'zh-CN', Gender: 'Male', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Yunjian Online (Natural) - Chinese (Mandarin, Simplified)', VoiceTag: { ContentCategories: ['Sports', 'Novel'], VoicePersonalities: ['Passion'] } },
    { ShortName: 'zh-CN-YunxiNeural', Locale: 'zh-CN', Gender: 'Male', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Yunxi Online (Natural) - Chinese (Mandarin, Simplified)', VoiceTag: { ContentCategories: ['Novel'], VoicePersonalities: ['Lively', 'Sunshine'] } },
    { ShortName: 'zh-CN-YunxiaNeural', Locale: 'zh-CN', Gender: 'Male', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Yunxia Online (Natural) - Chinese (Mandarin, Simplified)', VoiceTag: { ContentCategories: ['Cartoon', 'Novel'], VoicePersonalities: ['Cute'] } },
    { ShortName: 'zh-CN-YunyangNeural', Locale: 'zh-CN', Gender: 'Male', LocaleName: 'Chinese (Mandarin, Simplified)', FriendlyName: 'Microsoft Yunyang Online (Natural) - Chinese (Mandarin, Simplified)', VoiceTag: { ContentCategories: ['News'], VoicePersonalities: ['Professional', 'Reliable'] } },
    { ShortName: 'zh-CN-liaoning-XiaobeiNeural', Locale: 'zh-CN-liaoning', Gender: 'Female', LocaleName: 'Chinese (Northeastern Mandarin, Simplified)', FriendlyName: 'Microsoft Xiaobei Online (Natural) - Chinese (Northeastern Mandarin)', VoiceTag: { ContentCategories: ['Dialect'], VoicePersonalities: ['Humorous'] } },
    { ShortName: 'zh-CN-shaanxi-XiaoniNeural', Locale: 'zh-CN-shaanxi', Gender: 'Female', LocaleName: 'Chinese (Zhongyuan Mandarin Shaanxi, Simplified)', FriendlyName: 'Microsoft Xiaoni Online (Natural) - Chinese (Zhongyuan Mandarin Shaanxi)', VoiceTag: { ContentCategories: ['Dialect'], VoicePersonalities: ['Bright'] } },
    { ShortName: 'zh-TW-HsiaoChenNeural', Locale: 'zh-TW', Gender: 'Female', LocaleName: 'Chinese (Taiwanese Mandarin, Traditional)', FriendlyName: 'Microsoft HsiaoChen Online (Natural) - Chinese (Taiwanese Mandarin)', VoiceTag: { ContentCategories: ['General'], VoicePersonalities: ['Friendly', 'Positive'] } },
    { ShortName: 'zh-TW-HsiaoYuNeural', Locale: 'zh-TW', Gender: 'Female', LocaleName: 'Chinese (Taiwanese Mandarin, Traditional)', FriendlyName: 'Microsoft HsiaoYu Online (Natural) - Chinese (Taiwanese Mandarin)', VoiceTag: { ContentCategories: ['General'], VoicePersonalities: ['Friendly', 'Positive'] } },
    { ShortName: 'zh-TW-YunJheNeural', Locale: 'zh-TW', Gender: 'Male', LocaleName: 'Chinese (Taiwanese Mandarin, Traditional)', FriendlyName: 'Microsoft YunJhe Online (Natural) - Chinese (Taiwanese Mandarin)', VoiceTag: { ContentCategories: ['General'], VoicePersonalities: ['Friendly', 'Positive'] } },
    { ShortName: 'zh-HK-HiuGaaiNeural', Locale: 'zh-HK', Gender: 'Female', LocaleName: 'Chinese (Cantonese, Traditional)', FriendlyName: 'Microsoft HiuGaai Online (Natural) - Chinese (Cantonese, Traditional)', VoiceTag: { ContentCategories: ['General'], VoicePersonalities: ['Friendly', 'Positive'] } },
    { ShortName: 'zh-HK-HiuMaanNeural', Locale: 'zh-HK', Gender: 'Female', LocaleName: 'Chinese (Cantonese, Traditional)', FriendlyName: 'Microsoft HiuMaan Online (Natural) - Chinese (Cantonese, Traditional)', VoiceTag: { ContentCategories: ['General'], VoicePersonalities: ['Friendly', 'Positive'] } },
    { ShortName: 'zh-HK-WanLungNeural', Locale: 'zh-HK', Gender: 'Male', LocaleName: 'Chinese (Cantonese, Traditional)', FriendlyName: 'Microsoft WanLung Online (Natural) - Chinese (Cantonese, Traditional)', VoiceTag: { ContentCategories: ['General'], VoicePersonalities: ['Friendly', 'Positive'] } }
  ];
  const FALLBACK_ZH_VOICES = parseVoicesList(FALLBACK_ZH_VOICES_RAW);

  // ---------------------------------------------------------------------------
  // EdgeSpeechTTS provider
  // ---------------------------------------------------------------------------
  function noop() {}
  function utf8Bytes(str) {
    const enc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    if (enc) return enc.encode(str);
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) { bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
      else { bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
    }
    return new Uint8Array(bytes);
  }

  function concatBytes(list) {
    let total = 0;
    for (let i = 0; i < list.length; i++) total += list[i].length;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < list.length; i++) { out.set(list[i], off); off += list[i].length; }
    return out;
  }

  function prefetchKey(text, voiceName, rate) {
    return voiceName + '|' + Math.round((Number(rate) || 1) * 100) + '|' + String(text);
  }

  // Playback output: MediaSource streaming when available (first audio plays while the
  // rest is still synthesizing), whole-buffer Blob playback otherwise.
  function createAudioOutput(deps) {
    const AudioCtor = deps.AudioCtor;
    const MediaSourceCtor = deps.MediaSource;
    const createUrl = deps.createObjectUrl;
    const revokeUrl = deps.revokeObjectUrl;
    const audio = new AudioCtor();
    audio.preload = 'auto';
    let ended = false, error = null, started = false, stopped = false;
    let onEnded = noop, onError = noop, onStarted = noop;
    audio.addEventListener('ended', function () { ended = true; onEnded(); });
    audio.addEventListener('error', function () {
      if (stopped) return; // our own stop() can surface as a media error; ignore
      error = (audio.error && audio.error.message) || 'audio-error';
      onError(error);
    });
    audio.addEventListener('playing', function () {
      if (started || stopped) return;
      started = true;
      onStarted();
    });

    let ms = null, sourceBuffer = null, sourceOpen = false;
    let appendQueue = [], appending = false, finalizePending = false;
    let blobUrl = null;
    const buffered = [];
    const useMse = !!(MediaSourceCtor && MediaSourceCtor.canPlayType && MediaSourceCtor.canPlayType('audio/mpeg'));

    if (useMse) {
      try {
        ms = new MediaSourceCtor();
        blobUrl = createUrl(ms);
        audio.src = blobUrl;
        ms.addEventListener('sourceopen', function () {
          try {
            sourceBuffer = ms.addSourceBuffer('audio/mpeg');
            sourceOpen = true;
            pump();
          } catch (e) {
            // MSE setup failure: fall back to whole-buffer playback.
            ms = null; sourceOpen = false;
            playBlob();
          }
        });
      } catch (e) {
        ms = null;
      }
    }

    function pump() {
      if (!sourceBuffer || appending || stopped) return;
      if (!appendQueue.length) {
        if (finalizePending) {
          finalizePending = false;
          try { if (ms && ms.readyState === 'open') ms.endOfStream(); } catch (e) { /* ignore */ }
        }
        return;
      }
      const chunk = appendQueue.shift();
      appending = true;
      try {
        sourceBuffer.addEventListener('updateend', function handler() {
          sourceBuffer.removeEventListener('updateend', handler);
          appending = false;
          pump();
        });
        sourceBuffer.appendBuffer(chunk);
      } catch (e) {
        appending = false;
        // Append failure: drop MSE and fall back to whole-buffer playback.
        ms = null; sourceBuffer = null; sourceOpen = false;
        appendQueue = [];
        playBlob();
      }
    }

    function playBlob() {
      try {
        const bytes = concatBytes(buffered.splice(0, buffered.length));
        const blob = new Blob([bytes], { type: 'audio/mpeg' });
        if (blobUrl && revokeUrl) { try { revokeUrl(blobUrl); } catch (e) {} }
        blobUrl = createUrl ? createUrl(blob) : null;
        audio.src = blobUrl;
        const p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(function (err) {
          if (stopped) return;
          onError((err && err.message) || 'play-failed');
        });
      } catch (e) {
        onError((e && e.message) || 'blob-play-failed');
      }
    }

    return {
      audio: audio,
      append: function (bytes) {
        if (stopped || !bytes || !bytes.length) return;
        buffered.push(bytes);
        if (ms && sourceOpen && sourceBuffer) {
          appendQueue.push(bytes);
          pump();
          if (!started) {
            const p = audio.play();
            if (p && typeof p.catch === 'function') p.catch(function () { /* started via user-less autoplay in offscreen */ });
          }
        }
      },
      finalize: function () {
        if (stopped) return;
        if (ms && sourceOpen && sourceBuffer) { finalizePending = true; pump(); }
        else if (!started) playBlob();
        else if (!ms) { /* blob already playing */ }
      },
      play: function () {
        const p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(function () { });
      },
      pause: function () { try { audio.pause(); } catch (e) {} },
      resume: function () { this.play(); },
      get started() { return started; },
      get ended() { return ended; },
      setHandlers: function (h) {
        onEnded = h.onEnded || noop;
        onError = h.onError || noop;
        onStarted = h.onStarted || noop;
      },
      stop: function () {
        stopped = true;
        try { audio.pause(); } catch (e) {}
        try { audio.removeAttribute('src'); if (audio.load) audio.load(); } catch (e) {}
        if (blobUrl && revokeUrl) { try { revokeUrl(blobUrl); } catch (e) {} }
        blobUrl = null;
        appendQueue = [];
        buffered.length = 0;
      }
    };
  }

  class EdgeSpeechTTS {
    constructor(options) {
      const o = options || {};
      this.id = 'edge-tts';
      this.onEvent = o.onEvent || noop;
      // Temporary handshake diagnostics: pass a callback to enable; omit in normal builds.
      // Records endpoint host/index and lifecycle metadata only, never the signed URL.
      this.onSocketDiagnostic = typeof o.onSocketDiagnostic === 'function' ? o.onSocketDiagnostic : null;
      this.WS = o.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
      this.AudioCtor = o.AudioCtor || (typeof Audio !== 'undefined' ? Audio : null);
      // bind: a detached global fetch throws "Illegal invocation" in browsers.
      this.fetchFn = o.fetchFn || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
      this.MediaSource = o.MediaSource || (typeof MediaSource !== 'undefined' ? MediaSource : null);
      this.createObjectUrl = o.createObjectUrl || (typeof URL !== 'undefined' && URL.createObjectURL
        ? function (x) { return URL.createObjectURL(x); } : null);
      this.revokeObjectUrl = o.revokeObjectUrl || (typeof URL !== 'undefined' && URL.revokeObjectURL
        ? function (x) { URL.revokeObjectURL(x); } : null);
      this.storageArea = o.storageArea || (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
      this.firstAudioTimeoutMs = o.firstAudioTimeoutMs != null ? o.firstAudioTimeoutMs : (E.FIRST_AUDIO_TIMEOUT_MS || 3000);
      this.connectTimeoutMs = o.connectTimeoutMs != null ? o.connectTimeoutMs : (E.CONNECT_TIMEOUT_MS || 4000);
      this.turnTimeoutMs = o.turnTimeoutMs != null ? o.turnTimeoutMs : (E.TURN_TIMEOUT_MS || 20000);
      this.voicesFetchTimeoutMs = o.voicesFetchTimeoutMs != null ? o.voicesFetchTimeoutMs : (E.VOICES_FETCH_TIMEOUT_MS || 6000);
      this.voicesStorageTtlMs = o.voicesStorageTtlMs != null ? o.voicesStorageTtlMs : (E.VOICES_STORAGE_TTL_MS || (7 * 24 * 3600 * 1000));
      this.prefetchMax = o.prefetchMax != null ? o.prefetchMax : (E.PREFETCH_MAX_ENTRIES || 4);
      this.defaultVoice = o.defaultVoice || (E.DEFAULT_VOICE || 'zh-CN-XiaoxiaoNeural');

      this.token = 0;
      this.currentId = null;
      this.current = null;        // active playback session
      this.paused = false;
      this.prefetchCache = new Map();   // key -> {bytes, createdAt}
      this.prefetchPending = new Map(); // key -> Promise
      this.voicesMem = null;      // {voices, source, fetchedAt}
    }

    setDefaultVoice(name) {
      if (typeof name === 'string' && name) this.defaultVoice = name;
    }

    _emit(id, event, error) {
      try { this.onEvent({ id: id, event: event, error: error || null }); } catch (e) {}
    }

    _diagnoseSocket(index, endpoint, event, ws, extra) {
      if (!this.onSocketDiagnostic) return;
      let host = '';
      try { host = new URL(endpoint).host; } catch (e) { host = 'invalid-endpoint'; }
      const record = {
        endpointIndex: index,
        host: host,
        event: event,
        readyState: ws && Number.isFinite(ws.readyState) ? ws.readyState : null
      };
      if (extra && Number.isFinite(extra.code)) record.closeCode = extra.code;
      if (extra && typeof extra.reason === 'string') record.closeReason = extra.reason.slice(0, 160);
      try { this.onSocketDiagnostic(record); } catch (e) {}
    }

    _clearTimer(s, name) {
      if (s && s.timers && s.timers[name]) {
        clearTimeout(s.timers[name]);
        s.timers[name] = null;
      }
    }

    _setTimer(s, name, ms, fn) {
      if (!s.timers) s.timers = {};
      s.timers[name] = setTimeout(function () {
        s.timers[name] = null;
        fn();
      }, ms);
    }

    _fail(s, code) {
      if (!s || s.failed || s.done) return;
      s.failed = true;
      this._teardown(s);
      this._emit(s.id, 'error', code);
    }

    _teardown(s) {
      if (!s) return;
      ['connect', 'firstAudio', 'turn'].forEach((k) => this._clearTimer(s, k));
      if (s.ws) {
        s.ws.onopen = null; s.ws.onmessage = null; s.ws.onerror = null; s.ws.onclose = null;
        try { s.ws.close(); } catch (e) {}
        s.ws = null;
      }
      if (s.output) {
        s.output.setHandlers({});
        if (!s.done) s.output.stop();
        s.output = null;
      }
    }

    _finish(s) {
      if (!s || s.done || s.failed) return;
      s.done = true;
      ['connect', 'firstAudio', 'turn'].forEach((k) => this._clearTimer(s, k));
      if (s.ws) {
        s.ws.onopen = null; s.ws.onmessage = null; s.ws.onerror = null; s.ws.onclose = null;
        try { s.ws.close(); } catch (e) {}
        s.ws = null;
      }
    }

    // Shared WSS session: opens a socket (with endpoint fallback), sends config + SSML,
    // streams audio chunks to onAudio, resolves on turn.end.
    _runSession(opts) {
      const self = this;
      const WS = opts.WebSocket || this.WS;
      const endpoints = (E.WSS_ENDPOINTS && E.WSS_ENDPOINTS.length)
        ? E.WSS_ENDPOINTS : [];
      if (!WS || !endpoints.length) {
        return Promise.reject(new Error('edge-unavailable'));
      }
      const state = { epIndex: 0, ws: null, timers: {}, gotAudio: false, opened: false, ended: false, finished: false, chunks: [] };
      const ssml = buildSsmlRequest({ text: opts.text, voiceName: opts.voiceName, rate: opts.rate });
      const config = buildSpeechConfigMessage();

      function cleanup() {
        ['connect', 'firstAudio', 'turn'].forEach(function (k) {
          if (state.timers[k]) { clearTimeout(state.timers[k]); state.timers[k] = null; }
        });
        if (state.ws) {
          state.ws.onopen = null; state.ws.onmessage = null; state.ws.onerror = null; state.ws.onclose = null;
          try { state.ws.close(); } catch (e) {}
          state.ws = null;
        }
      }

      function finish(err) {
        if (state.finished) return;
        state.finished = true;
        cleanup();
        if (err) {
          const wrapped = new Error(err.code || 'edge-error');
          wrapped.code = err.code || 'edge-error';
          wrapped.detail = err.detail || '';
          wrapped.closeCode = err.closeCode || 0;
          reject(wrapped);
        } else {
          resolve(concatBytes(state.chunks));
        }
      }

      let resolve, reject;
      const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });

      function openSocket(index) {
        if (state.finished) return;
        state.epIndex = index;
        let ws;
        try {
          ws = new WS(buildEdgeTtsUrl(endpoints[index], Date.now()));
        } catch (e) {
          self._diagnoseSocket(index, endpoints[index], 'construct-exception', null, { reason: String((e && e.message) || e) });
          tryNextEndpoint('edge-connect-failed', String((e && e.message) || e));
          return;
        }
        state.ws = ws;
        ws.binaryType = 'arraybuffer';
        self._diagnoseSocket(index, endpoints[index], 'construct', ws);
        self._setTimer(state, 'connect', self.connectTimeoutMs, function () {
          tryNextEndpoint('edge-connect-timeout', 'connect timeout');
        });
        ws.onopen = function () {
          self._diagnoseSocket(index, endpoints[index], 'open', ws);
          if (state.finished) return;
          self._clearTimer(state, 'connect');
          state.opened = true;
          try {
            ws.send(config);
            ws.send(ssml);
          } catch (e) {
            finish({ code: 'edge-send-failed', detail: String((e && e.message) || e) });
            return;
          }
          self._setTimer(state, 'firstAudio', self.firstAudioTimeoutMs, function () {
            finish({ code: 'edge-first-audio-timeout' });
          });
          self._setTimer(state, 'turn', self.turnTimeoutMs, function () {
            finish({ code: 'edge-turn-timeout' });
          });
        };
        ws.onmessage = function (ev) {
          if (state.finished) return;
          if (typeof ev.data === 'string') {
            if (isTurnEndMessage(ev.data)) {
              if (!state.gotAudio) {
                finish({ code: 'edge-no-audio' });
                return;
              }
              self._clearTimer(state, 'turn');
              self._clearTimer(state, 'firstAudio');
              finish(null);
            }
            return;
          }
          const frame = parseAudioFrame(ev.data);
          if (frame && frame.path === 'audio' && frame.audio && frame.audio.length) {
            if (!state.gotAudio) {
              state.gotAudio = true;
              self._clearTimer(state, 'firstAudio');
            }
            state.chunks.push(frame.audio);
            opts.onAudio(frame.audio);
          }
        };
        ws.onerror = function () {
          self._diagnoseSocket(index, endpoints[index], 'error', ws);
          tryNextEndpoint('edge-connect-failed', 'websocket error');
        };
        ws.onclose = function (ev) {
          self._diagnoseSocket(index, endpoints[index], 'close', ws, { code: ev && ev.code, reason: ev && ev.reason });
          if (state.finished) return;
          const code = ev && ev.code;
          if (state.gotAudio) {
            // Mid-stream close without turn.end: incomplete audio, do not treat as success.
            finish({ code: 'edge-stream-interrupted', detail: 'closed before turn.end (code=' + code + ')' });
          } else {
            tryNextEndpoint('edge-connect-failed', 'closed before audio (code=' + code + ')', code);
          }
        };
      }

      function tryNextEndpoint(code, detail, closeCode) {
        if (state.finished) return;
        const next = state.epIndex + 1;
        if (next < endpoints.length) {
          cleanup();
          openSocket(next);
        } else {
          finish({ code: code, detail: detail, closeCode: closeCode || 0 });
        }
      }

      openSocket(0);
      return promise;
    }

    // --- prefetch -----------------------------------------------------------
    prefetch(payload) {
      const key = prefetchKey(payload.text, payload.voiceName || this.defaultVoice, payload.rate);
      if (this.prefetchCache.has(key)) return Promise.resolve({ cached: true });
      if (this.prefetchPending.has(key)) return this.prefetchPending.get(key);
      const promise = this._runSession({
        text: payload.text,
        voiceName: payload.voiceName || this.defaultVoice,
        rate: payload.rate,
        onAudio: function () {}
      }).then(function (bytes) {
        this.prefetchPending.delete(key);
        this._storePrefetch(key, bytes);
        return { cached: false, bytes: bytes.length };
      }.bind(this)).catch(function (err) {
        this.prefetchPending.delete(key);
        throw err;
      }.bind(this));
      this.prefetchPending.set(key, promise);
      return promise;
    }

    _storePrefetch(key, bytes) {
      this.prefetchCache.set(key, { bytes: bytes, createdAt: Date.now() });
      while (this.prefetchCache.size > this.prefetchMax) {
        const oldest = this.prefetchCache.keys().next().value;
        this.prefetchCache.delete(oldest);
      }
    }

    clearPrefetch() {
      this.prefetchCache.clear();
      this.prefetchPending.clear();
    }

    // --- speak --------------------------------------------------------------
    speak(payload) {
      const id = payload.id || ('edge-' + Date.now());
      const text = String(payload.text || '').trim();
      if (!text) {
        setTimeout(() => this._emit(id, 'error', 'empty text'), 0);
        return;
      }
      if (!this.WS || !this.AudioCtor) {
        setTimeout(() => this._emit(id, 'error', 'edge-unavailable'), 0);
        return;
      }
      this._abortCurrent();
      const voiceName = payload.voiceName || this.defaultVoice;
      const rate = Math.max(0.5, Math.min(1.3, Number(payload.rate) || 1));
      const key = prefetchKey(text, voiceName, rate);
      const cached = this.prefetchCache.get(key);
      if (cached) {
        // Refresh LRU order.
        this.prefetchCache.delete(key);
        this.prefetchCache.set(key, cached);
        this._startPlayback({ id: id, text: text, voiceName: voiceName, rate: rate, bytes: cached.bytes, fromPrefetch: true });
        return;
      }
      const self = this;
      const session = { id: id, token: ++this.token, synthesizing: true, output: null, done: false, failed: false, timers: {}, started: false, collected: [] };
      this.currentId = id;
      this.current = session;
      this.paused = false;
      this._runSession({
        text: text,
        voiceName: voiceName,
        rate: rate,
        onAudio: function (bytes) {
          if (session.failed || session.done) return;
          session.collected.push(bytes);
          if (!session.output) {
            session.output = createAudioOutput({
              AudioCtor: self.AudioCtor,
              MediaSource: self.MediaSource,
              createObjectUrl: self.createObjectUrl,
              revokeObjectUrl: self.revokeObjectUrl
            });
            self._bindOutput(session);
          }
          session.output.append(bytes);
        }
      }).then(function () {
        if (session.failed || session.done) return;
        session.synthesizing = false;
        // Complete MP3 becomes a prefetch entry for a potential repeat / identical next unit.
        if (session.collected.length) self._storePrefetch(key, concatBytes(session.collected));
        if (session.output) session.output.finalize();
      }).catch(function (err) {
        if (session.failed || session.done) return;
        session.failed = true;
        if (session.output) { session.output.setHandlers({}); session.output.stop(); session.output = null; }
        self.currentId = null;
        self.current = null;
        self._emit(id, 'error', (err && err.code) || 'edge-error');
      });
    }

    _bindOutput(session) {
      const self = this;
      session.output.setHandlers({
        onStarted: function () {
          if (session.failed || session.done) return;
          if (!session.started) {
            session.started = true;
            self._emit(session.id, 'start');
          }
        },
        onEnded: function () {
          if (session.failed || session.done) return;
          session.done = true;
          self._finish(session);
          self.currentId = null;
          self.current = null;
          self.paused = false;
          self._emit(session.id, 'end');
        },
        onError: function (errText) {
          if (session.failed || session.done) return;
          session.failed = true;
          self._finish(session);
          self.currentId = null;
          self.current = null;
          self.paused = false;
          self._emit(session.id, 'error', errText || 'audio-error');
        }
      });
    }

    _startPlayback(opts) {
      const self = this;
      const session = {
        id: opts.id, token: ++this.token, synthesizing: false, started: false,
        done: false, failed: false, timers: {}, collected: null
      };
      this.currentId = opts.id;
      this.current = session;
      this.paused = false;
      session.output = createAudioOutput({
        AudioCtor: this.AudioCtor,
        MediaSource: this.MediaSource,
        createObjectUrl: this.createObjectUrl,
        revokeObjectUrl: this.revokeObjectUrl
      });
      this._bindOutput(session);
      session.output.append(opts.bytes);
      session.output.finalize();
      session.output.play();
    }

    _abortCurrent() {
      const s = this.current;
      if (s) {
        s.failed = true;
        this._teardown(s);
      }
      this.current = null;
      this.currentId = null;
      this.paused = false;
    }

    pause() {
      if (this.current && this.current.output && !this.paused) {
        this.current.output.pause();
        this.paused = true;
      }
    }

    resume() {
      if (this.current && this.current.output && this.paused) {
        this.current.output.play();
        this.paused = false;
      }
    }

    cancel() {
      this._abortCurrent();
      this.clearPrefetch();
    }

    // --- voices -------------------------------------------------------------
    async fetchEdgeVoices() {
      const endpoints = (E.VOICES_LIST_ENDPOINTS && E.VOICES_LIST_ENDPOINTS.length) ? E.VOICES_LIST_ENDPOINTS : [];
      if (!this.fetchFn || !endpoints.length) throw new Error('edge-unavailable');
      let lastErr = null;
      for (let i = 0; i < endpoints.length; i++) {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, this.voicesFetchTimeoutMs) : null;
        try {
          const url = endpoints[i] +
            '?trustedclienttoken=' + (E.TRUSTED_CLIENT_TOKEN || '') +
            '&Sec-MS-GEC=' + generateSecMsGec(Date.now() / 1000) +
            '&Sec-MS-GEC-Version=' + encodeURIComponent(E.SEC_MS_GEC_VERSION || ('2-' + (E.CHROMIUM_FULL_VERSION || '143.0.3650.75')));
          const res = await this.fetchFn(url, ctrl ? { signal: ctrl.signal } : {});
          if (timer) clearTimeout(timer);
          if (!res.ok) { lastErr = new Error('HTTP ' + res.status); continue; }
          const json = await res.json();
          const voices = parseVoicesList(json);
          if (!voices.length) { lastErr = new Error('empty voice list'); continue; }
          return voices;
        } catch (e) {
          if (timer) clearTimeout(timer);
          lastErr = e;
        }
      }
      throw lastErr || new Error('edge-voices-fetch-failed');
    }

    async _readVoicesStorage() {
      if (!this.storageArea) return null;
      try {
        const items = await new Promise(function (resolve, reject) {
          this.storageArea.get(E.VOICES_STORAGE_KEY, function (items) {
            const err = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError;
            if (err) reject(new Error(err.message)); else resolve(items || {});
          }.bind(this));
        }.bind(this));
        const entry = items && items[E.VOICES_STORAGE_KEY];
        if (entry && Array.isArray(entry.voices) && entry.voices.length) return entry;
      } catch (e) { /* ignore */ }
      return null;
    }

    async _writeVoicesStorage(voices) {
      if (!this.storageArea) return;
      try {
        await new Promise(function (resolve, reject) {
          this.storageArea.set(
            { [E.VOICES_STORAGE_KEY]: { voices: voices, fetchedAt: Date.now() } },
            function () {
              const err = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError;
              if (err) reject(new Error(err.message)); else resolve();
            }.bind(this)
          );
        }.bind(this));
      } catch (e) { /* ignore */ }
    }

    // Returns {voices, source: 'live'|'storage'|'fallback', fetchedAt?, error?}
    async getEdgeVoices(options) {
      const opts = options || {};
      const now = Date.now();
      if (this.voicesMem && now - this.voicesMem.fetchedAt < 3600 * 1000) {
        return { voices: this.voicesMem.voices, source: this.voicesMem.source, fetchedAt: this.voicesMem.fetchedAt };
      }
      if (opts.allowFetch !== false) {
        try {
          const voices = await this.fetchEdgeVoices();
          this.voicesMem = { voices: voices, source: 'live', fetchedAt: now };
          this._writeVoicesStorage(voices);
          return { voices: voices, source: 'live', fetchedAt: now };
        } catch (e) {
          void e;
        }
      }
      const stored = await this._readVoicesStorage();
      if (stored && (now - (stored.fetchedAt || 0)) < this.voicesStorageTtlMs) {
        const voices = parseVoicesList(stored.voices);
        if (voices.length) {
          this.voicesMem = { voices: voices, source: 'storage', fetchedAt: stored.fetchedAt || now };
          return { voices: voices, source: 'storage', fetchedAt: stored.fetchedAt };
        }
      }
      this.voicesMem = { voices: FALLBACK_ZH_VOICES, source: 'fallback', fetchedAt: now };
      return { voices: FALLBACK_ZH_VOICES, source: 'fallback', error: 'edge-voices-fetch-failed' };
    }

    async getVoices() {
      const res = await this.getEdgeVoices({ allowFetch: true });
      return res.voices.map(function (v) {
        return { name: v.name, lang: v.locale, local: false, default: !!v.default };
      });
    }

    // Test/diagnostic hook: run a synthesis session without playback.
    synthesizeToBytes(payload) {
      return this._runSession({
        text: payload.text,
        voiceName: payload.voiceName || this.defaultVoice,
        rate: payload.rate,
        onAudio: function () {}
      });
    }
  }

  const api = {
    generateSecMsGec: generateSecMsGec,
    generateMuid: generateMuid,
    buildEdgeTtsUrl: buildEdgeTtsUrl,
    buildSpeechConfigMessage: buildSpeechConfigMessage,
    buildSsmlRequest: buildSsmlRequest,
    escapeSsmlText: escapeSsmlText,
    parseAudioFrame: parseAudioFrame,
    isTurnEndMessage: isTurnEndMessage,
    parseVoicesList: parseVoicesList,
    groupVoicesByLocale: groupVoicesByLocale,
    normalizeVoiceEntry: normalizeVoiceEntry,
    FALLBACK_ZH_VOICES: FALLBACK_ZH_VOICES,
    VOICE_DISPLAY_NAMES: VOICE_DISPLAY_NAMES,
    LOCALE_LABELS: LOCALE_LABELS,
    prefetchKey: prefetchKey,
    EdgeSpeechTTS: EdgeSpeechTTS
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
