'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../src/shared/constants.js');
require('../src/shared/util.js');
const A = require('../src/shared/api.js');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

function jsonResponse(obj, status = 200) {
  const text = JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return text; },
    async json() { return obj; },
    async arrayBuffer() { return new TextEncoder().encode(text).buffer; }
  };
}

function textResponse(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return text; },
    async json() { return JSON.parse(text); }
  };
}

test('translation request body: model, thinking disabled, system + user prompt with context', () => {
  const desc = 'A'.repeat(1000);
  const body = A.buildTranslationRequestBody({
    text: 'Hello world.',
    title: 'Neural Networks',
    description: desc
  });
  assert.equal(body.model, 'glm-4.7-flash');
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.stream, false);
  assert.equal(body.temperature, 0.3);
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /只输出中文译文/);
  assert.match(body.messages[0].content, /1998 年/);
  const user = body.messages[1].content;
  assert.match(user, /视频标题：Neural Networks/);
  assert.match(user, /视频简介（节选）：A{600}…/);
  assert.match(user, /Hello world\./);
  // Context description is trimmed (not the whole 1000 chars).
  assert.ok(!user.includes('A'.repeat(700)));
  const ctx = A.trimContext('  Title  ', '  A very long description  ', 10);
  assert.deepEqual(ctx, { title: 'Title', description: 'A very lon…' });
});

test('parseTranslationResponse handles string, array content, empty and cleans formatting', () => {
  const json = JSON.parse(fixture('translation-response.json'));
  assert.equal(A.parseTranslationResponse(json), '大家好，欢迎来到这个频道。');
  assert.equal(A.parseTranslationResponse({ choices: [{ message: { content: '**你好**' } }] }), '你好');
  assert.equal(A.parseTranslationResponse({ choices: [{ message: { content: [{ type: 'text', text: '第一段' }, '第二段' ] } }] }), '第一段第二段');
  assert.equal(A.parseTranslationResponse({ choices: [{ message: { content: '中文翻译： "好的。"' } }] }), '好的。');
  assert.equal(A.parseTranslationResponse(null), '');
  assert.equal(A.parseTranslationResponse({ choices: [] }), '');
});

test('classifyHttpError classifies auth/forbidden/not-found/rate-limit/server/other with readable messages', () => {
  const auth = A.classifyHttpError(401, '{"error":{"message":"invalid api key"}}');
  assert.equal(auth.code, 'auth');
  assert.equal(auth.retryable, false);
  assert.match(auth.message, /401/);
  assert.match(auth.message, /invalid api key/);
  assert.equal(auth.detail, 'invalid api key');
  const forbidden = A.classifyHttpError(403, 'nope');
  assert.equal(forbidden.code, 'auth');
  assert.equal(forbidden.retryable, false);
  assert.match(forbidden.message, /403/);
  assert.match(forbidden.message, /权限|欠费|账户/);
  const notFound = A.classifyHttpError(404, '{"error":{"message":"model not found"}}');
  assert.equal(notFound.code, 'not_found');
  assert.equal(notFound.retryable, false);
  assert.match(notFound.message, /404/);
  assert.equal(notFound.detail, 'model not found');
  const rate = A.classifyHttpError(429, 'slow down');
  assert.equal(rate.code, 'rate_limit');
  assert.equal(rate.retryable, true);
  assert.match(rate.message, /429/);
  const server = A.classifyHttpError(503, '<html>oops</html>');
  assert.equal(server.code, 'server');
  assert.equal(server.retryable, true);
  const other = A.classifyHttpError(400, '{"error":{"message":"bad request"}}');
  assert.equal(other.code, 'api_error');
  assert.equal(other.retryable, false);
  assert.match(other.message, /bad request/);
});

test('withRetries retries 2 times (3 attempts total) with backoff, skips non-retryable', async () => {
  let attempts = 0;
  const delays = [];
  await assert.rejects(
    () => A.withRetries(async () => { attempts++; throw new A.GlmApiError('network', 'net', { retryable: true }); }, {
      retryCount: 2, baseDelayMs: 100, sleepFn: async (ms) => { delays.push(ms); }
    }),
    (e) => e.code === 'network'
  );
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [100, 200]);

  attempts = 0;
  let retries = 0;
  const ok = await A.withRetries(async (attempt) => {
    attempts++;
    if (attempt < 2) throw new A.GlmApiError('server', '500', { retryable: true });
    return 'done';
  }, { retryCount: 2, baseDelayMs: 0, sleepFn: async () => {}, onRetry: () => { retries++; } });
  assert.equal(ok, 'done');
  assert.equal(attempts, 3);
  assert.equal(retries, 2);

  attempts = 0;
  await assert.rejects(
    () => A.withRetries(async () => { attempts++; throw new A.GlmApiError('auth', 'bad', { retryable: false }); }, { sleepFn: async () => {} }),
    (e) => e.code === 'auth'
  );
  assert.equal(attempts, 1);
});

test('translateText requires API key and never calls fetch without one', async () => {
  let called = 0;
  const fetchImpl = async () => { called++; return jsonResponse({}); };
  await assert.rejects(
    () => A.translateText({ apiKey: '   ', text: 'Hello', fetchImpl }),
    (e) => e.code === 'auth' && /API Key/.test(e.message)
  );
  assert.equal(called, 0);
});

test('translateText sends OpenAI-compatible request to GLM endpoint and returns clean result', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    return jsonResponse({ choices: [{ message: { content: '"大家好。"' } }] });
  };
  const result = await A.translateText({
    apiKey: 'test-key-not-real',
    text: 'Hello everyone.',
    title: 'T',
    description: 'D',
    fetchImpl,
    sleepFn: async () => {}
  });
  assert.equal(result, '大家好。');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, C.TRANSLATION_ENDPOINT);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer test-key-not-real');
  assert.equal(calls[0].body.model, 'glm-4.7-flash');
  assert.equal(calls[0].body.thinking.type, 'disabled');
});

test('translateText retries 429/network twice then succeeds, and stops after 3 failed attempts', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return textResponse('{"error":{"message":"rate limited"}}', 429);
    if (calls === 2) throw new TypeError('Failed to fetch');
    return jsonResponse({ choices: [{ message: { content: '成功译文' } }] });
  };
  const ok = await A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl, baseDelayMs: 0, sleepFn: async () => {} });
  assert.equal(ok, '成功译文');
  assert.equal(calls, 3);

  calls = 0;
  const alwaysFail = async () => { calls++; throw new TypeError('offline'); };
  await assert.rejects(
    () => A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl: alwaysFail, baseDelayMs: 0, sleepFn: async () => {} }),
    (e) => e.code === 'network' && e.retryable === true
  );
  assert.equal(calls, 3);
});

test('translateText does not retry 401 and surfaces auth error message', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return textResponse('{"error":{"message":"invalid token"}}', 401);
  };
  await assert.rejects(
    () => A.translateText({ apiKey: 'bad', text: 'Hi', fetchImpl, baseDelayMs: 0, sleepFn: async () => {} }),
    (e) => e.code === 'auth' && /401/.test(e.message) && e.detail === 'invalid token'
  );
  assert.equal(calls, 1);
});

test('translateText treats empty model output as retryable invalid_response', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return jsonResponse({ choices: [{ message: { content: '   ' } }] });
  };
  await assert.rejects(
    () => A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl, baseDelayMs: 0, sleepFn: async () => {} }),
    (e) => e.code === 'invalid_response'
  );
  assert.equal(calls, 3);
});

test('base64 helpers round-trip binary data and buildCacheKey normalizes whitespace', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 255, 65, 66]);
  const b64 = A.uint8ArrayToBase64(bytes);
  const back = A.base64ToUint8Array('data:audio/wav;base64,' + b64);
  assert.deepEqual(Array.from(back), Array.from(bytes));
  assert.equal(A.buildCacheKey('vid1', '  Hello   world '), A.buildCacheKey('vid1', 'Hello world'));
  assert.notEqual(A.buildCacheKey('vid1', 'Hello world'), A.buildCacheKey('vid2', 'Hello world'));
  assert.notEqual(A.buildCacheKey('vid1', 'Hello'), A.buildCacheKey('vid1', 'Goodbye'));
});

test('transcribeAudio posts multipart wav to GLM ASR endpoint and parses text', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return jsonResponse({ text: '  Hello   from ASR.  ' });
  };
  const result = await A.transcribeAudio({
    apiKey: 'test-key',
    wavBase64: A.uint8ArrayToBase64(new Uint8Array([82, 73, 70, 70, 1, 2, 3])),
    filename: 'chunk-1.wav',
    prompt: 'previous words',
    fetchImpl,
    sleepFn: async () => {}
  });
  assert.equal(result, 'Hello from ASR.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, C.ASR_ENDPOINT);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer test-key');
  assert.equal(calls[0].opts.headers['Content-Type'], undefined);
  const form = calls[0].opts.body;
  assert.equal(form.get('model'), 'glm-asr-2512');
  assert.equal(form.get('stream'), 'false');
  assert.equal(form.get('prompt'), 'previous words');
  const file = form.get('file');
  assert.equal(file.name, 'chunk-1.wav');
  assert.equal(file.type, 'audio/wav');
  assert.equal(file.size, 7);
});

test('transcribeAudio rejects missing key, empty audio, oversize audio and retries transient errors', async () => {
  let called = 0;
  const fetchImpl = async () => { called++; return jsonResponse({ text: '' }); };
  await assert.rejects(() => A.transcribeAudio({ apiKey: '', wavBase64: 'AA==', fetchImpl }), (e) => e.code === 'auth');
  assert.equal(called, 0);
  await assert.rejects(() => A.transcribeAudio({ apiKey: 'k', wavBase64: '', fetchImpl }), (e) => e.code === 'invalid_audio');
  // Fake an oversize input without allocating 25MB base64: pass `bytes` directly.
  const oversize = { length: 25 * 1024 * 1024 + 1 };
  await assert.rejects(() => A.transcribeAudio({ apiKey: 'k', bytes: oversize, fetchImpl }), (e) => e.code === 'audio_too_large');
  assert.equal(called, 0);

  let attempts = 0;
  const flaky = async () => {
    attempts++;
    if (attempts === 1) return textResponse('{"error":{"message":"busy"}}', 429);
    if (attempts === 2) return jsonResponse({ text: '' });
    return jsonResponse({ text: 'ok' });
  };
  const out = await A.transcribeAudio({ apiKey: 'k', wavBase64: 'AA==', fetchImpl: flaky, baseDelayMs: 0, sleepFn: async () => {} });
  assert.equal(out, 'ok');
  assert.equal(attempts, 3);
});

test('fetchWithTimeout maps network failures and timeouts to readable retryable GlmApiError', async () => {
  assert.equal(C.TRANSLATE_TIMEOUT_MS, 15000);
  assert.equal(C.TEST_API_KEY_TIMEOUT_MS, 15000);
  await assert.rejects(
    () => A.fetchWithTimeout('https://example.invalid', {}, 100, async () => { throw new TypeError('offline'); }),
    (e) => e.code === 'network' && e.retryable === true && /open\.bigmodel\.cn/.test(e.message) && /offline/.test(e.message)
  );
  await assert.rejects(
    () => A.fetchWithTimeout('https://example.invalid', {}, 20, (url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })),
    (e) => e.code === 'timeout' && e.retryable === true && /秒/.test(e.message)
  );
});

test('withHardTimeout bounds stalled response bodies and translateText maps stalled body to timeout', async () => {
  let attempts = 0;
  const stalledBodyFetch = async () => {
    attempts++;
    return {
      ok: true,
      status: 200,
      async text() { return ''; },
      json() { return new Promise(() => {}); }
    };
  };
  await assert.rejects(
    () => A.translateText({
      apiKey: 'k',
      text: 'Hi',
      timeoutMs: 30,
      retryCount: 0,
      fetchImpl: stalledBodyFetch
    }),
    (e) => e.code === 'timeout' && e.retryable === true && /超时/.test(e.message)
  );
  assert.equal(attempts, 1);
});
