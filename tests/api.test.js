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
    () => A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl: alwaysFail, baseDelayMs: 0, sleepFn: async () => {}, models: [C.TRANSLATION_MODEL], chainRetryCount: 0 }),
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
    () => A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl, baseDelayMs: 0, sleepFn: async () => {}, models: [C.TRANSLATION_MODEL], chainRetryCount: 0 }),
    (e) => e.code === 'invalid_response'
  );
  assert.equal(calls, 3);
});

// ---------------------------------------------------------------------------
// 内容安全 400：识别、隔离最小提示重试、级联防护与仍拦截时仅跳过一句
// ---------------------------------------------------------------------------
const CONTENT_SAFETY_BODY = JSON.stringify({
  error: {
    code: '1301',
    message: '系统检测到输入或生成内容可能包含不安全或敏感内容，请您避免输入易产生敏感内容的提示语，感谢您的配合。'
  }
});

test('classifyHttpError distinguishes Zhipu content-safety 400 from rate limit and other 400s', () => {
  const safety = A.classifyHttpError(400, CONTENT_SAFETY_BODY);
  assert.equal(safety.code, 'content_safety');
  assert.equal(safety.retryable, false);
  assert.equal(safety.contentSafety, true);
  assert.equal(safety.status, 400);
  assert.match(safety.message, /内容安全|敏感内容/);
  assert.equal(A.isContentSafetyError(safety), true);

  const other = A.classifyHttpError(400, '{"error":{"message":"bad request"}}');
  assert.equal(other.code, 'api_error');
  assert.equal(other.contentSafety, false);
  assert.equal(A.isContentSafetyError(other), false);

  const rate = A.classifyHttpError(429, '{"error":{"code":"1302","message":"该模型当前访问量过大，请您稍后再试"}}');
  assert.equal(rate.code, 'rate_limit');
  assert.equal(rate.contentSafety, false);
});

test('content-safety 400 retries once with isolated minimal prompt and keeps the translation', async () => {
  const bodies = [];
  let safetyCalls = 0;
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (bodies.length === 1) return textResponse(CONTENT_SAFETY_BODY, 400);
    return jsonResponse({ choices: [{ message: { content: '隔离重试成功译文' } }] });
  };
  const result = await A.translateText({
    apiKey: 'k',
    text: 'This sentence is flagged with video metadata.',
    title: 'Sensitive Video Title',
    description: 'SENSITIVE_DESCRIPTION',
    fetchImpl,
    sleepFn: async () => {},
    onContentSafety: () => { safetyCalls++; }
  });
  assert.equal(result, '隔离重试成功译文');
  assert.equal(bodies.length, 2);
  assert.equal(safetyCalls, 1);
  // 第一次携带标题/简介上下文；隔离重试仅发当前句的最小提示，不含标题/简介。
  const firstUser = bodies[0].messages[1].content;
  assert.match(firstUser, /视频标题：Sensitive Video Title/);
  assert.match(firstUser, /SENSITIVE_DESCRIPTION/);
  const isolatedUser = bodies[1].messages[1].content;
  assert.ok(!isolatedUser.includes('Sensitive Video Title'));
  assert.ok(!isolatedUser.includes('SENSITIVE_DESCRIPTION'));
  assert.ok(!isolatedUser.includes('视频标题'));
  assert.match(isolatedUser, /This sentence is flagged with video metadata\./);
  assert.equal(bodies[1].model, bodies[0].model);
});

test('blocked sentence still fails only itself after one isolated retry; later sentences recover without poisoned context', async () => {
  const bodies = [];
  const policy = A.createVideoContextPolicy();
  let safetyCalls = 0;
  let failAllForBlocked = true;
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    const user = body.messages[1].content;
    if (failAllForBlocked) return textResponse(CONTENT_SAFETY_BODY, 400);
    if (user.includes('SENSITIVE_DESCRIPTION') || user.includes('Sensitive Video Title')) {
      return textResponse(CONTENT_SAFETY_BODY, 400);
    }
    return jsonResponse({ choices: [{ message: { content: '后续句已恢复译文' } }] });
  };

  await assert.rejects(
    () => A.translateText({
      apiKey: 'k',
      text: 'flagged sentence',
      title: 'Sensitive Video Title',
      description: 'SENSITIVE_DESCRIPTION',
      fetchImpl,
      sleepFn: async () => {},
      onContentSafety: () => { safetyCalls++; policy.markContentSafety('vid1'); }
    }),
    (e) => e.code === 'content_safety' && e.retryable === false && e.contentSafety === true && /仅跳过当前句/.test(e.message)
  );
  // 原文上下文请求 + 隔离最小提示重试 = 2 次；仍被拦截立即失败，没有退避/整链无限重试。
  assert.equal(bodies.length, 2);
  assert.equal(safetyCalls, 1);
  assert.ok(!bodies[1].messages[1].content.includes('SENSITIVE_DESCRIPTION'));

  assert.equal(policy.isMinimal('vid1'), true);
  const next = policy.forRequest('vid1', { title: 'Sensitive Video Title', description: 'SENSITIVE_DESCRIPTION' });
  assert.equal(next.minimalPrompt, true);
  assert.equal(next.title, '');
  assert.equal(next.description, '');
  assert.equal(policy.forRequest('vid2', { title: 'Other', description: 'Other desc' }).minimalPrompt, false);

  failAllForBlocked = false;
  const recovered = await A.translateText({
    apiKey: 'k',
    text: 'following sentence must recover',
    title: next.title,
    description: next.description,
    minimalPrompt: next.minimalPrompt,
    fetchImpl,
    sleepFn: async () => {}
  });
  assert.equal(recovered, '后续句已恢复译文');
  assert.equal(bodies.length, 3);
  const recoveredUser = bodies[2].messages[1].content;
  assert.ok(!recoveredUser.includes('Sensitive Video Title'));
  assert.ok(!recoveredUser.includes('SENSITIVE_DESCRIPTION'));
  assert.ok(!recoveredUser.includes('flagged sentence'));
  assert.match(recoveredUser, /following sentence must recover/);
});

test('already-minimal blocked sentence makes exactly one request and does not loop', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return textResponse(CONTENT_SAFETY_BODY, 400);
  };
  await assert.rejects(
    () => A.translateText({
      apiKey: 'k',
      text: 'still blocked sentence',
      title: 'Should Not Be Sent',
      description: 'Should Not Be Sent Either',
      minimalPrompt: true,
      fetchImpl,
      sleepFn: async () => {}
    }),
    (e) => e.code === 'content_safety' && e.contentSafety === true && /仅跳过当前句/.test(e.message)
  );
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// 免费文本模型回退链（PRD 5.2/8）
// ---------------------------------------------------------------------------
test('translateText falls back to the next free model immediately on 429 and reports it via onModelUsed', async () => {
  const bodies = [];
  const delays = [];
  let usedModel = '';
  const fetchImpl = async (url, opts) => {
    const model = JSON.parse(opts.body).model;
    bodies.push(model);
    if (model === C.TRANSLATION_MODEL_CHAIN[0]) {
      return textResponse('{"error":{"code":"1302","message":"该模型当前访问量过大，请您稍后再试"}}', 429);
    }
    return jsonResponse({ choices: [{ message: { content: '回退成功译文' } }] });
  };
  const result = await A.translateText({
    apiKey: 'k',
    text: 'Hi',
    fetchImpl,
    sleepFn: async (ms) => { delays.push(ms); },
    onModelUsed: (m) => { usedModel = m; }
  });
  assert.equal(result, '回退成功译文');
  assert.deepEqual(bodies, C.TRANSLATION_MODEL_CHAIN.slice());
  // 首个模型 429 → 立即换下一个免费模型，零等待
  assert.deepEqual(delays, []);
  assert.equal(usedModel, C.TRANSLATION_MODEL_CHAIN[1]);
});

test('translateText returns a readable aggregate error when all free models stay rate-limited', async () => {
  const bodies = [];
  const delays = [];
  const fetchImpl = async (url, opts) => {
    bodies.push(JSON.parse(opts.body).model);
    return textResponse('{"error":{"message":"该模型当前访问量过大，请您稍后再试"}}', 429);
  };
  await assert.rejects(
    () => A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl, sleepFn: async (ms) => { delays.push(ms); } }),
    (e) => e.code === 'rate_limit' &&
      e.retryable === true &&
      e.status === 429 &&
      /限流|繁忙/.test(e.message) &&
      C.TRANSLATION_MODEL_CHAIN.every((m) => e.message.includes(m)) &&
      e.triedModels.length === C.TRANSLATION_MODEL_CHAIN.length
  );
  // 2 个免费模型 ×（首轮 + 2 轮整链重试）= 6 次请求；轮间短退避 1s、2s
  assert.equal(bodies.length, C.TRANSLATION_MODEL_CHAIN.length * 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test('401 never triggers model fallback: single request on the first model only', async () => {
  const models = [];
  const fetchImpl = async (url, opts) => {
    models.push(JSON.parse(opts.body).model);
    return textResponse('{"error":{"message":"invalid token"}}', 401);
  };
  await assert.rejects(
    () => A.translateText({ apiKey: 'bad', text: 'Hi', fetchImpl, sleepFn: async () => {} }),
    (e) => e.code === 'auth'
  );
  assert.deepEqual(models, [C.TRANSLATION_MODEL_CHAIN[0]]);
});

test('quota-style 429 (余额不足) does not trigger model fallback and maps to a quota error', async () => {
  const models = [];
  const fetchImpl = async (url, opts) => {
    models.push(JSON.parse(opts.body).model);
    return textResponse('{"error":{"code":"1113","message":"余额不足，请确认账户剩余额度"}}', 429);
  };
  await assert.rejects(
    () => A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl, sleepFn: async () => {} }),
    (e) => e.code === 'quota' && e.retryable === false && /额度不足|余额/.test(e.message)
  );
  assert.deepEqual(models, [C.TRANSLATION_MODEL_CHAIN[0]]);
});

test('model-not-found (404) falls through to the next free model', async () => {
  const models = [];
  const fetchImpl = async (url, opts) => {
    const model = JSON.parse(opts.body).model;
    models.push(model);
    if (model === C.TRANSLATION_MODEL_CHAIN[0]) {
      return textResponse('{"error":{"code":"1211","message":"模型不存在"}}', 404);
    }
    return jsonResponse({ choices: [{ message: { content: '回退成功译文' } }] });
  };
  const out = await A.translateText({ apiKey: 'k', text: 'Hi', fetchImpl, sleepFn: async () => {} });
  assert.equal(out, '回退成功译文');
  assert.deepEqual(models, C.TRANSLATION_MODEL_CHAIN.slice());
});

test('classifyHttpError distinguishes model-busy 429 from quota 429', () => {
  const busy = A.classifyHttpError(429, '{"error":{"code":"1302","message":"该模型当前访问量过大，请您稍后再试"}}');
  assert.equal(busy.code, 'rate_limit');
  assert.equal(busy.rateLimitKind, 'model_busy');
  assert.equal(busy.retryable, true);
  assert.match(busy.message, /限流|繁忙/);
  const quota = A.classifyHttpError(429, '{"error":{"code":"1113","message":"余额不足，请确认账户剩余额度"}}');
  assert.equal(quota.code, 'quota');
  assert.equal(quota.rateLimitKind, 'quota');
  assert.equal(quota.retryable, false);
  assert.match(quota.message, /额度不足|余额/);
});

test('reorderModels moves the last-working free model to the front and leaves unknown models alone', () => {
  const chain = C.TRANSLATION_MODEL_CHAIN.slice();
  assert.deepEqual(A.reorderModels(chain, chain[1]), [chain[1], chain[0]]);
  assert.deepEqual(A.reorderModels(chain, chain[0]), chain);
  assert.deepEqual(A.reorderModels(chain, 'glm-4.5-flash'), chain);
  assert.deepEqual(A.reorderModels(chain, ''), chain);
});

test('apiKeyTestErrorResponse: 429 reads key-valid with fallback-chain result; quota reads key-valid balance issue; other codes pass through', () => {
  const chain = C.TRANSLATION_MODEL_CHAIN;
  const busy = new A.GlmApiError('rate_limit',
    '免费翻译模型当前全部限流/繁忙（已依次尝试 ' + chain.join(' → ') + '）',
    { status: 429, retryable: true, rateLimitKind: 'model_busy', triedModels: chain });
  const busyPayload = A.apiKeyTestErrorResponse(busy);
  assert.equal(busyPayload.ok, false);
  assert.equal(busyPayload.keyValid, true);
  assert.equal(busyPayload.error.code, 'rate_limit');
  assert.match(busyPayload.error.message, /Key 有效/);
  assert.match(busyPayload.error.message, /限流|繁忙/);
  chain.forEach((m) => assert.ok(busyPayload.error.message.includes(m), 'message lists ' + m));
  assert.deepEqual(busyPayload.error.triedModels, chain);

  const quota = new A.GlmApiError('quota', '智谱账户额度不足或欠费（HTTP 429）', { status: 429, retryable: false, rateLimitKind: 'quota' });
  const quotaPayload = A.apiKeyTestErrorResponse(quota);
  assert.equal(quotaPayload.keyValid, true);
  assert.match(quotaPayload.error.message, /额度不足|欠费/);

  assert.equal(A.apiKeyTestErrorResponse(new A.GlmApiError('auth', '401', { status: 401 })), null);
  assert.equal(A.apiKeyTestErrorResponse(null), null);
});

test('reasoning-family models omit the thinking param and the chain stays on verified free text models', () => {
  const body = A.buildTranslationRequestBody({ text: 'Hi', model: 'glm-z1-flash' });
  assert.equal(body.thinking, undefined);
  assert.ok(A.modelSupportsThinkingControl('glm-4.7-flash'));
  assert.ok(A.modelSupportsThinkingControl('glm-4-flash-250414'));
  assert.ok(!A.modelSupportsThinkingControl('glm-z1-flash'));
  // 2026-12-26 官方定价页核对：仅这两个免费文本模型（glm-4.5-flash 已下线并入 4.7-flash，z1 系列已下线）
  assert.deepEqual(C.TRANSLATION_MODEL_CHAIN, ['glm-4.7-flash', 'glm-4-flash-250414']);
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
      models: [C.TRANSLATION_MODEL],
      chainRetryCount: 0,
      fetchImpl: stalledBodyFetch
    }),
    (e) => e.code === 'timeout' && e.retryable === true && /超时/.test(e.message)
  );
  assert.equal(attempts, 1);
});

test('translateText stops immediately when external signal is aborted (no retry / fallback)', async () => {
  let calls = 0;
  const controller = new AbortController();
  const fetchImpl = (url, opts) => new Promise((resolve, reject) => {
    calls++;
    opts.signal.addEventListener('abort', () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
    }, { once: true });
    if (calls === 1) controller.abort();
  });
  await assert.rejects(
    () => A.translateText({
      apiKey: 'k',
      text: 'Cancel me',
      models: [C.TRANSLATION_MODEL, 'glm-4.7'],
      retryCount: 2,
      chainRetryCount: 2,
      chainBaseDelayMs: 0,
      fetchImpl,
      signal: controller.signal
    }),
    (e) => e.code === 'cancelled'
  );
  assert.equal(calls, 1, 'aborted request must not fan out to retries or next model');
});

test('already-aborted translateText signal makes zero requests', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    () => A.translateText({
      apiKey: 'k',
      text: 'Never sent',
      fetchImpl: async () => { calls++; return jsonResponse({}); },
      signal: controller.signal
    }),
    (e) => e.code === 'cancelled'
  );
  assert.equal(calls, 0);
});

test('translateText times out once and falls back to next model immediately (no same-model retry)', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body.model);
    return new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
    });
  };
  let retryNotified = 0;
  await assert.rejects(
    () => A.translateText({
      apiKey: 'k',
      text: 'Timeout fallback',
      models: ['glm-4.7-flash', 'glm-4.7'],
      timeoutMs: 20,
      retryCount: 2,
      chainRetryCount: 0,
      chainBaseDelayMs: 0,
      fetchImpl,
      onRetry: () => { retryNotified++; }
    }),
    (e) => e.code === 'timeout' && Array.isArray(e.triedModels) && e.triedModels.length === 2
  );
  assert.deepEqual(calls, ['glm-4.7-flash', 'glm-4.7']);
  assert.equal(retryNotified, 0);
});

test('translateText falls back immediately on 5xx without same-model retry', async () => {
  const models = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    models.push(body.model);
    if (body.model === 'glm-4.7-flash') return textResponse('upstream error', 502);
    return jsonResponse({ choices: [{ message: { content: '第二个模型成功' } }] });
  };
  const out = await A.translateText({
    apiKey: 'k',
    text: 'Server error fallback',
    models: ['glm-4.7-flash', 'glm-4.7'],
    retryCount: 2,
    chainRetryCount: 0,
    chainBaseDelayMs: 0,
    fetchImpl,
    sleepFn: async () => {}
  });
  assert.equal(out, '第二个模型成功');
  assert.deepEqual(models, ['glm-4.7-flash', 'glm-4.7']);
});

test('translateText maps stalled response body abort to timeout and aborts chain', async () => {
  let aborted = false;
  const fetchImpl = async (url, opts) => {
    opts.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return {
      ok: true,
      status: 200,
      text: async () => '',
      json: () => new Promise(() => {})
    };
  };
  await assert.rejects(
    () => A.translateText({
      apiKey: 'k',
      text: 'Stalled body',
      timeoutMs: 30,
      retryCount: 0,
      models: ['glm-4.7-flash'],
      chainRetryCount: 0,
      fetchImpl
    }),
    (e) => e.code === 'timeout'
  );
  assert.equal(aborted, true);
});

test('buildCacheKey includes version, model chain and prompt context', () => {
  const base = A.buildCacheKey('vid1', 'Hello world', { model: 'glm-4.7-flash' });
  assert.ok(base.startsWith(A.CACHE_KEY_VERSION + '::'));
  assert.notEqual(base, A.buildCacheKey('vid2', 'Hello world', { model: 'glm-4.7-flash' }));
  assert.notEqual(base, A.buildCacheKey('vid1', 'Hello  world', { model: 'glm-4.7-flash' }) === base ? '' : base, 'normalized whitespace must match');
  assert.notEqual(base, A.buildCacheKey('vid1', 'Hello world', { model: 'glm-4.7' }));
  assert.notEqual(base, A.buildCacheKey('vid1', 'Hello world', { model: 'glm-4.7-flash', title: 'Another title' }));
  assert.notEqual(base, A.buildCacheKey('vid1', 'Hello world', { model: 'glm-4.7-flash', minimalPrompt: true }));
  assert.notEqual(base, A.buildCacheKey('vid1', 'Hello world', { model: 'glm-4.7-flash', version: 'v9' }));
});

test('blog mode uses dedicated prompt, higher token budget and distinct cache signature', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    return jsonResponse({
      choices: [{ message: { content: '中文译文' } }],
      usage: { total_tokens: 10 }
    });
  };
  const input = {
    apiKey: 'k', text: 'Hello world, this is a test.', videoId: 'v', blogMode: true,
    models: ['glm-4.7-flash'], timeoutMs: 5000, fetchImpl: fetchImpl
  };
  await A.translateText(input);
  assert.equal(seen.length, 1, '应发起一次翻译请求');
  const body = seen[0].body;
  assert.equal(body.max_tokens, 768, '博客模式 max_tokens 应为 768');
  const sys = body.messages[0].content;
  assert.ok(/完整/.test(sys), '博客翻译指令应含忠实完整翻译要求');
  const plain = A.buildCacheKey('v', 'Hello world, this is a test.', { blogMode: false });
  const blog = A.buildCacheKey('v', 'Hello world, this is a test.', { blogMode: true });
  assert.notEqual(plain, blog, 'blogMode 应改变缓存签名');
});

test('translation prompts strip filler particles and version the cache signature', () => {
  const sys = A.translateSystemPrompt();
  assert.ok(/口头填充词|填充性语气词/.test(sys), '逐句指令应包含去填充词要求');
  assert.ok(/um|uh/i.test(sys), '逐句指令应点名英文填充词');
  const blog = A.translateSystemPromptBlog();
  assert.ok(/口头填充词|填充性语气词/.test(blog), '博客指令应包含去填充词要求');
  // prompt 版本进缓存签名：版本变化 → 同参数缓存键不同（旧填充词译文不再命中）
  const k1 = A.buildCacheKey('v', 'Hello', { promptVer: 1 });
  const k2 = A.buildCacheKey('v', 'Hello', { promptVer: 2 });
  assert.notEqual(k1, k2, 'promptVer 应参与缓存签名');
  const k1b = A.buildCacheKey('v', 'Hello', { promptVer: 1 });
  assert.equal(k1, k1b, '同参数签名应稳定');
});

// ---------------------------------------------------------------------------
// 同传模式：SI 压缩翻译变体 + 窗口预算
// ---------------------------------------------------------------------------

test('simultaneous mode uses SI prompt with window budget, 384 tokens and distinct cache sig', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    return jsonResponse({
      choices: [{ message: { content: '中文译文' } }],
      usage: { total_tokens: 10 }
    });
  };
  await A.translateText({
    apiKey: 'k', text: 'Hello world, this is a test.', videoId: 'v',
    dubMode: 'simultaneous', windowSec: 8,
    models: ['glm-4.7-flash'], timeoutMs: 5000, fetchImpl: fetchImpl
  });
  assert.equal(seen.length, 1);
  const body = seen[0].body;
  assert.equal(body.max_tokens, 384, 'SI 译文 ≤55 字，维持 384 默认');
  const sys = body.messages[0].content;
  assert.ok(/同声传译|译员/.test(sys) && /预算|概括|超长/.test(sys), 'SI 指令应含同传压缩要求');
  const user = body.messages[body.messages.length - 1].content;
  assert.ok(/8 秒/.test(user), `user 消息应携带窗口预算，实际：${user.slice(0, 120)}`);
  assert.ok(/24 字/.test(user), '预算字数应按 windowSec×3 换算');

  // 缓存签名：dubMode / windowSec 档位参与
  const kSi8 = A.buildCacheKey('v', 'Hello world, this is a test.', { dubMode: 'simultaneous', windowSec: 8 });
  const kSi15 = A.buildCacheKey('v', 'Hello world, this is a test.', { dubMode: 'simultaneous', windowSec: 15 });
  const kSentence = A.buildCacheKey('v', 'Hello world, this is a test.', { dubMode: 'sentence', windowSec: 8 });
  assert.notEqual(kSi8, kSi15, 'windowSec 档位应改变缓存签名');
  assert.notEqual(kSi8, kSentence, 'dubMode 应改变缓存签名');
  const kSi8b = A.buildCacheKey('v', 'Hello world, this is a test.', { dubMode: 'simultaneous', windowSec: 8 });
  assert.equal(kSi8, kSi8b, '同参数签名稳定');
});
