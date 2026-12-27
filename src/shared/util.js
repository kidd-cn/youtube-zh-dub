/*
 * Small pure helpers shared by content script, background, offscreen, popup and tests.
 */
(function (root) {
  'use strict';

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function normalizeWhitespace(s) {
    return String(s == null ? '' : s)
      .replace(/[\u00a0\u200b]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…',
    mdash: '—', ndash: '–', middot: '·'
  };

  function decodeHtmlEntitiesOnce(str) {
    return String(str == null ? '' : str).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, function (m, body) {
      if (body[0] === '#') {
        const isHex = body[1] === 'x' || body[1] === 'X';
        const num = parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
        if (!Number.isFinite(num) || num < 0 || num > 0x10ffff) return m;
        try { return String.fromCodePoint(num); } catch (e) { return m; }
      }
      const key = body.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : m;
    });
  }

  // YouTube timedtext occasionally double-encodes entities (e.g. "&amp;#39;").
  function decodeHtmlEntities(str, passes) {
    let out = String(str == null ? '' : str);
    const n = passes == null ? 2 : passes;
    for (let i = 0; i < n; i++) {
      const next = decodeHtmlEntitiesOnce(out);
      if (next === out) break;
      out = next;
    }
    return out;
  }

  function hashString(str) {
    // FNV-1a 32-bit, hex string. Used only for cache keys, not security.
    let h = 0x811c9dc5;
    const s = String(str == null ? '' : str);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function truncate(str, max) {
    const s = String(str == null ? '' : str);
    if (s.length <= max) return s;
    return s.slice(0, Math.max(0, max)).trimEnd() + '…';
  }

  // Remove symbols that shouldn't be read aloud or sent to TTS.
  function stripNonSpeech(text) {
    let s = String(text == null ? '' : text);
    s = s.replace(/\[[^\]]{0,40}\]/g, ' '); // [Music], [Applause], [laughter]
    s = s.replace(/(?:♪|♫|♬|♩)+/g, ' ');
    s = s.replace(/\((?:music|applause|laughter|inaudible|sighs?|cheering)\)/gi, ' ');
    return normalizeWhitespace(s);
  }

  // Strip markdown / wrapper artifacts from model output so TTS reads naturally.
  function cleanTranslation(raw) {
    let s = String(raw == null ? '' : raw);
    s = s.trim();
    // Remove reasoning blocks if a model ever leaks them.
    s = s.replace(/<think>[\s\S]*?<\/think>/gi, '');
    s = s.replace(/^```[a-zA-Z]*\s*/,'').replace(/\s*```$/,'');
    s = s.replace(/^\s*[-*•]\s+/,'');
    // Remove markdown emphasis / code markers before stripping a possible label prefix.
    s = s.replace(/[*_`#]/g, '');
    s = s.replace(/^\s*(?:中文翻译|翻译|译文|口播文本|输出)\s*[:：]\s*/,'');
    // Remove wrapping quotes if they wrap the whole line.
    s = s.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '');
    // Parentheses are not read well; keep their content without brackets.
    s = s.replace(/[（(]([^()（）]{1,30})[)）]/g, '$1');
    s = s.replace(/\s*\n+\s*/g, ' ');
    s = normalizeWhitespace(s);
    return s;
  }

  function estimateTtsDurationSec(text, rate) {
    const s = String(text == null ? '' : text);
    const r = Math.max(0.2, Number(rate) || 1);
    const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    const latinWords = (s.match(/[A-Za-z0-9]+(?:[.'’-][A-Za-z0-9]+)*/g) || []).length;
    const pauses = (s.match(/[，,。.!！?？；;：:、]/g) || []).length;
    const units = cjk + latinWords * 1.7;
    if (units <= 0) return 0.3;
    return Math.max(0.3, units / (4.6 * r) + (pauses * 0.09) / r);
  }

  function isEnglishLanguageCode(code) {
    return /^en(?:[-_]|$)/i.test(String(code || ''));
  }

  // GLM keys are usually pasted from a console/chat; strip wrappers, invisible chars and
  // line-wrap whitespace that otherwise cause confusing 401s.
  function normalizeApiKey(value) {
    let s = String(value == null ? '' : value)
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .trim();
    s = s.replace(/^(?:api\s*key|key)\s*[:：]\s*/i, '').trim();
    s = s.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
    s = s.replace(/^bearer\s+/i, '').trim();
    s = s.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
    return s.replace(/\s+/g, '');
  }

  function describeApiKey(value) {
    const key = normalizeApiKey(value);
    if (!key) return { present: false, length: 0, masked: '' };
    const masked = key.length >= 12
      ? key.slice(0, 4) + '…' + key.slice(-4) + '（长度 ' + key.length + '）'
      : '长度 ' + key.length;
    return { present: true, length: key.length, masked: masked };
  }

  // 连续内容安全拦截只保留一条并累计次数/更新为最新句，避免 30+ 句错误刷屏。
  function pushCoalescedError(list, entry, maxLen) {
    const arr = Array.isArray(list) ? list : [];
    const e = Object.assign({}, entry || {});
    const code = e.code || 'error';
    const last = arr.length ? arr[arr.length - 1] : null;
    if (code === 'content_safety' && last && last.code === 'content_safety') {
      last.count = (last.count || 1) + 1;
      last.time = e.time != null ? e.time : Date.now();
      if (e.message) last.message = e.message;
      if (e.status != null) last.status = e.status;
      if (e.detail != null) last.detail = e.detail;
      return arr;
    }
    arr.push(e);
    const limit = maxLen > 0 ? maxLen : 0;
    if (limit && arr.length > limit) arr.splice(0, arr.length - limit);
    return arr;
  }

  function makeError(code, message, extra) {
    return Object.assign({ code: code || 'error', message: message || '未知错误' }, extra || {});
  }

  function formatDurationMs(ms) {
    const total = Math.max(0, Math.round(Number(ms) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m > 0 ? m + '分' + s + '秒' : s + '秒';
  }

  let idCounter = 0;
  function nextLocalId(prefix) {
    idCounter += 1;
    return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + idCounter;
  }

  const api = {
    clamp: clamp,
    sleep: sleep,
    normalizeWhitespace: normalizeWhitespace,
    decodeHtmlEntitiesOnce: decodeHtmlEntitiesOnce,
    decodeHtmlEntities: decodeHtmlEntities,
    hashString: hashString,
    truncate: truncate,
    stripNonSpeech: stripNonSpeech,
    cleanTranslation: cleanTranslation,
    estimateTtsDurationSec: estimateTtsDurationSec,
    isEnglishLanguageCode: isEnglishLanguageCode,
    normalizeApiKey: normalizeApiKey,
    describeApiKey: describeApiKey,
    pushCoalescedError: pushCoalescedError,
    makeError: makeError,
    formatDurationMs: formatDurationMs,
    nextLocalId: nextLocalId
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
