/*
 * GLM API client helpers (translation + ASR), retry logic, prompts and parsing.
 * Pure enough to mock fetch in unit tests; runs in the MV3 service worker.
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.API_BASE ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.cleanTranslation ? root.YTZH
    : (typeof require === 'function' ? require('./util.js') : {});

  class GlmApiError extends Error {
    constructor(code, message, extra) {
      super(message || code);
      this.name = 'GlmApiError';
      this.code = code || 'api_error';
      this.status = extra && extra.status != null ? extra.status : 0;
      this.retryable = !!(extra && extra.retryable);
      this.detail = extra && extra.detail ? extra.detail : '';
    }
  }

  function authError(message) {
    return new GlmApiError('auth', message || 'GLM API Key 未填写或无效（401），请在扩展 popup 中填写/检查 Key', { retryable: false, status: 401 });
  }

  function translateSystemPrompt() {
    return [
      '你是一名专业的英译中口播翻译。把用户给出的英文字幕翻译成自然、口语化的中文，供语音朗读直接使用。',
      '必须遵守：',
      '1. 只输出中文译文本身，不要解释、不要总结、不要加引号、括号、markdown、编号或英文原文。',
      '2. 口语化、自然、适合朗读；不要书面语腔调；在语义准确的前提下尽量简短，不超过原句可朗读时长。',
      '3. 人名、品牌、产品名保留英文或采用通行译名，不要硬译；利用视频标题和简介统一人名、术语译法。',
      '4. 数字、单位、年份转成中文口语读法，例如 “1998 年”写成“一九九八年”，“3.5 million”写成“三百五十万”。',
      '5. 不添油加醋：不总结、不解释、不省略信息；口误或重复可以在翻译时顺带修正。',
      '6. 不要输出任何不可朗读的符号（括号、星号、井号、列表符号等）。'
    ].join('\n');
  }

  function trimContext(title, description, maxLen) {
    const limit = maxLen != null ? maxLen : C.CONTEXT_DESC_CHARS;
    const t = U.truncate ? U.truncate(String(title || '').replace(/\s+/g, ' ').trim(), 200) : String(title || '').slice(0, 200);
    const d = U.truncate ? U.truncate(String(description || '').replace(/\s+/g, ' ').trim(), limit) : String(description || '').slice(0, limit);
    return { title: t, description: d };
  }

  function buildTranslationMessages(input) {
    const ctx = trimContext(input.title, input.description);
    const user = [
      '视频标题：' + (ctx.title || '（未知）'),
      '视频简介（节选）：' + (ctx.description || '（无）'),
      '',
      '需要翻译的英文字幕：',
      String(input.text || '').trim(),
      '',
      '请只输出这一句的中文口语译文：'
    ].join('\n');
    return [
      { role: 'system', content: translateSystemPrompt() },
      { role: 'user', content: user }
    ];
  }

  function buildTranslationRequestBody(input) {
    return {
      model: input.model || C.TRANSLATION_MODEL || 'glm-4.7-flash',
      messages: buildTranslationMessages(input),
      thinking: { type: 'disabled' },
      temperature: 0.3,
      max_tokens: C.MAX_OUTPUT_TOKENS || 384,
      stream: false
    };
  }

  function parseTranslationResponse(json) {
    let content = '';
    try {
      const msg = json && json.choices && json.choices[0] && json.choices[0].message;
      if (msg) {
        if (typeof msg.content === 'string') content = msg.content;
        else if (Array.isArray(msg.content)) {
          content = msg.content.map(function (p) { return typeof p === 'string' ? p : (p && p.text) || ''; }).join('');
        }
      }
    } catch (e) { content = ''; }
    return U.cleanTranslation ? U.cleanTranslation(content) : String(content || '').trim();
  }

  function classifyHttpError(status, bodyText) {
    const body = String(bodyText || '').slice(0, 500);
    let detail = body;
    try {
      const j = JSON.parse(bodyText);
      if (j && j.error) detail = j.error.message || j.error.code || body;
    } catch (e) { /* keep raw body */ }
    if (status === 401) {
      return new GlmApiError('auth', 'GLM API Key 无效或已过期（HTTP 401），请在扩展 popup 检查/重新保存 Key' + (detail ? '：' + detail : ''), { status: status, retryable: false, detail: detail });
    }
    if (status === 403) {
      return new GlmApiError('auth', 'GLM API 拒绝访问（HTTP 403）：Key 无权限、账户受限或欠费，请检查 Key 与账户状态' + (detail ? '：' + detail : ''), { status: status, retryable: false, detail: detail });
    }
    if (status === 404) {
      return new GlmApiError('not_found', 'GLM API 接口或模型不存在（HTTP 404），请确认扩展版本与模型配置' + (detail ? '：' + detail : ''), { status: status, retryable: false, detail: detail });
    }
    if (status === 429) {
      return new GlmApiError('rate_limit', '智谱 API 限流或额度不足（HTTP 429），请稍后重试并检查账户额度' + (detail ? '：' + detail : ''), { status: status, retryable: true, detail: detail });
    }
    if (status >= 500) {
      return new GlmApiError('server', '智谱 API 服务错误（HTTP ' + status + '），请稍后重试' + (detail ? '：' + detail : ''), { status: status, retryable: true, detail: detail });
    }
    return new GlmApiError('api_error', '智谱 API 请求失败（HTTP ' + status + '）' + (detail ? '：' + detail : ''), { status: status, retryable: false, detail: detail });
  }

  async function fetchWithTimeout(url, options, timeoutMs, fetchImpl) {
    const f = fetchImpl || fetch;
    const ms = timeoutMs || C.TRANSLATE_TIMEOUT_MS || 15000;
    let timer = null;
    let controller = null;
    const opts = Object.assign({}, options || {});
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController();
      opts.signal = controller.signal;
      timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, ms);
    }
    try {
      return await f(url, opts);
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
        throw new GlmApiError('timeout', 'GLM 请求超时（' + Math.round(ms / 1000) + ' 秒），请检查网络/代理后重试', { retryable: true });
      }
      throw new GlmApiError('network', '网络请求失败（无法连接 open.bigmodel.cn）：' + (err && err.message ? err.message : String(err)), { retryable: true });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // The fetch abort timer stops once response headers arrive; a server can still stall while
  // sending the body. Guard the whole attempt so the MV3 message port always gets a response.
  function withHardTimeout(promise, ms, label) {
    const limit = ms || C.TRANSLATE_TIMEOUT_MS || 15000;
    return new Promise(function (resolve, reject) {
      let settled = false;
      const timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new GlmApiError('timeout', (label || 'GLM 请求') + '超时（' + Math.round(limit / 1000) + ' 秒），请检查网络/代理后重试', { retryable: true }));
      }, limit);
      Promise.resolve(promise).then(function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  async function withRetries(fn, options) {
    const opts = options || {};
    const retryCount = opts.retryCount != null ? opts.retryCount : (C.RETRY_COUNT != null ? C.RETRY_COUNT : 2);
    const baseDelay = opts.baseDelayMs != null ? opts.baseDelayMs : (C.RETRY_BASE_MS || 600);
    const sleepFn = opts.sleepFn || (U.sleep ? U.sleep : function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); });
    let attempt = 0;
    let lastErr = null;
    while (attempt <= retryCount) {
      try {
        return await fn(attempt);
      } catch (err) {
        lastErr = err;
        const retryable = !err || err.retryable !== false;
        if (!retryable || attempt === retryCount) break;
        if (typeof opts.onRetry === 'function') opts.onRetry(err, attempt + 1);
        await sleepFn(baseDelay * Math.pow(2, attempt));
        attempt += 1;
      }
    }
    throw lastErr || new GlmApiError('unknown', '未知错误', { retryable: false });
  }

  async function translateText(input) {
    const rawKey = String((input && input.apiKey) || '');
    const apiKey = U.normalizeApiKey ? U.normalizeApiKey(rawKey) : rawKey.trim();
    if (!apiKey) throw authError('未填写 GLM API Key，请在扩展 popup 中填写并保存');
    const model = input.model || C.TRANSLATION_MODEL || 'glm-4.7-flash';
    const endpoint = input.endpoint || C.TRANSLATION_ENDPOINT;
    const requestBody = buildTranslationRequestBody({
      text: input.text,
      title: input.title,
      description: input.description,
      model: model
    });
    const timeoutMs = input.timeoutMs || C.TRANSLATE_TIMEOUT_MS || 15000;
    const result = await withRetries(async function () {
      return withHardTimeout((async function () {
        const res = await fetchWithTimeout(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + apiKey
          },
          body: JSON.stringify(requestBody)
        }, timeoutMs, input.fetchImpl);
        if (!res.ok) {
          let text = '';
          try { text = await res.text(); } catch (e) { text = ''; }
          throw classifyHttpError(res.status, text);
        }
        let json = null;
        try { json = await res.json(); } catch (e) {
          throw new GlmApiError('invalid_response', '智谱 API 返回格式异常', { retryable: true });
        }
        const translation = parseTranslationResponse(json);
        if (!translation) throw new GlmApiError('invalid_response', '模型返回空译文', { retryable: true });
        return translation;
      })(), timeoutMs, 'GLM 翻译请求');
    }, {
      retryCount: input.retryCount,
      baseDelayMs: input.baseDelayMs,
      sleepFn: input.sleepFn,
      onRetry: input.onRetry
    });
    return result;
  }

  function base64ToUint8Array(base64) {
    const s = String(base64 || '').replace(/^data:[^,]*,/, '');
    if (typeof atob === 'function') {
      const bin = atob(s);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(s, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    throw new Error('无法解码 base64');
  }

  function uint8ArrayToBase64(bytes) {
    if (typeof Buffer !== 'undefined' && typeof btoa !== 'function') {
      return Buffer.from(bytes).toString('base64');
    }
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  async function transcribeAudio(input) {
    const rawKey = String((input && input.apiKey) || '');
    const apiKey = U.normalizeApiKey ? U.normalizeApiKey(rawKey) : rawKey.trim();
    if (!apiKey) throw authError('未填写 GLM API Key，请在扩展 popup 中填写并保存');
    const endpoint = input.endpoint || C.ASR_ENDPOINT;
    const model = input.model || C.ASR_MODEL || 'glm-asr-2512';
    const bytes = input.bytes || base64ToUint8Array(input.wavBase64 || '');
    if (!bytes || !bytes.length) throw new GlmApiError('invalid_audio', '音频分块为空', { retryable: false });
    if (bytes.length > (C.ASR ? C.ASR.MAX_WAV_BYTES : 25 * 1024 * 1024)) {
      throw new GlmApiError('audio_too_large', '音频分块超过 25MB 限制', { retryable: false });
    }
    const form = new FormData();
    const blob = new Blob([bytes], { type: 'audio/wav' });
    form.append('file', blob, input.filename || 'chunk.wav');
    form.append('model', model);
    form.append('stream', 'false');
    if (input.prompt) form.append('prompt', String(input.prompt).slice(0, 8000));

    const timeoutMs = input.timeoutMs || C.TRANSLATE_TIMEOUT_MS || 15000;
    return withRetries(async function () {
      return withHardTimeout((async function () {
        const res = await fetchWithTimeout(endpoint, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + apiKey
          },
          body: form
        }, timeoutMs, input.fetchImpl);
        if (!res.ok) {
          let text = '';
          try { text = await res.text(); } catch (e) { text = ''; }
          throw classifyHttpError(res.status, text);
        }
        let json = null;
        try { json = await res.json(); } catch (e) {
          throw new GlmApiError('invalid_response', 'ASR 返回格式异常', { retryable: true });
        }
        const text = U.normalizeWhitespace ? U.normalizeWhitespace(json && json.text || '') : String(json && json.text || '').trim();
        if (!text) throw new GlmApiError('empty_transcript', 'ASR 返回空文本', { retryable: true });
        return text;
      })(), timeoutMs, 'GLM ASR 请求');
    }, {
      retryCount: input.retryCount,
      baseDelayMs: input.baseDelayMs,
      sleepFn: input.sleepFn,
      onRetry: input.onRetry
    });
  }

  function buildCacheKey(videoId, sourceText) {
    const normalized = U.normalizeWhitespace ? U.normalizeWhitespace(sourceText) : String(sourceText || '').trim();
    const h = U.hashString ? U.hashString(normalized) : String(normalized.length);
    return String(videoId || 'unknown') + '::' + h;
  }

  const api = {
    GlmApiError: GlmApiError,
    authError: authError,
    translateSystemPrompt: translateSystemPrompt,
    trimContext: trimContext,
    buildTranslationMessages: buildTranslationMessages,
    buildTranslationRequestBody: buildTranslationRequestBody,
    parseTranslationResponse: parseTranslationResponse,
    classifyHttpError: classifyHttpError,
    fetchWithTimeout: fetchWithTimeout,
    withHardTimeout: withHardTimeout,
    withRetries: withRetries,
    translateText: translateText,
    transcribeAudio: transcribeAudio,
    base64ToUint8Array: base64ToUint8Array,
    uint8ArrayToBase64: uint8ArrayToBase64,
    buildCacheKey: buildCacheKey
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
