/*
 * MV3 service worker: GLM translation/ASR requests, IndexedDB translation cache,
 * offscreen document lifecycle and message routing between content script and offscreen.
 */
importScripts(
  '/src/shared/constants.js',
  '/src/shared/util.js',
  '/src/shared/settings.js',
  '/src/shared/metrics.js',
  '/src/shared/cache-utils.js',
  '/src/shared/api.js'
);

const C = globalThis.YTZH;
const U = globalThis.YTZH;
const M = C.MESSAGE;
const ASR = C.ASR;

// ---------------------------------------------------------------------------
// Observability: bounded in-memory metrics ring (P2-1). No credentials or
// transcript text are recorded — only counters, timings and short event tags.
// ---------------------------------------------------------------------------
const metrics = typeof U.createMetricsStore === 'function'
  ? U.createMetricsStore({ maxSamples: 200, maxEvents: 80 })
  : null;
function mInc(name, delta) { if (metrics) metrics.inc(name, delta); }
function mObserve(name, ms, meta) { if (metrics) metrics.observe(name, ms, meta); }
function mEvent(name, detail) { if (metrics) metrics.event(name, detail); }

// ---------------------------------------------------------------------------
// Offscreen document lifecycle
// ---------------------------------------------------------------------------
let offscreenCreating = null;

async function hasOffscreenDocument() {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return Array.isArray(contexts) && contexts.length > 0;
  } catch (e) {
    // Older Chrome fallback
    try {
      if (chrome.offscreen && typeof chrome.offscreen.hasDocument === 'function') return await chrome.offscreen.hasDocument();
    } catch (e2) {}
    return false;
  }
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: 'src/offscreen/offscreen.html',
      reasons: ['AUDIO_PLAYBACK', 'USER_MEDIA'],
      justification: '播放中文 TTS，并在 ASR 备用模式下捕获当前标签页音频做分段识别'
    }).finally(function () { offscreenCreating = null; });
  }
  await offscreenCreating;
}

async function sendToOffscreen(message) {
  await ensureOffscreenDocument();
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (e) {
    // Race where the offscreen document was just created but its listener is not ready yet.
    const msg = String(e && e.message || e);
    if (/Receiving end does not exist|Could not establish connection/i.test(msg)) {
      await new Promise(function (r) { setTimeout(r, 150); });
      return await chrome.runtime.sendMessage(message);
    }
    throw e;
  }
}

// Serialize TTS/ASR-control commands from content -> offscreen so order is preserved.
let ttsChain = Promise.resolve();
function enqueueOffscreenCommand(fn) {
  const next = ttsChain.then(fn, fn);
  ttsChain = next.catch(function () {});
  return next;
}

// ---------------------------------------------------------------------------
// IndexedDB cache: keyed by videoId + source hash, with a videoId index.
// ---------------------------------------------------------------------------
let dbPromise = null;

function openCacheDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(function (resolve, reject) {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open(C.CACHE_DB_NAME, 1);
    req.onupgradeneeded = function () {
      const db = req.result;
      if (!db.objectStoreNames.contains(C.CACHE_STORE)) {
        const store = db.createObjectStore(C.CACHE_STORE, { keyPath: 'key' });
        store.createIndex('videoId', 'videoId', { unique: false });
      }
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error || new Error('IndexedDB open failed')); };
  });
  dbPromise.catch(function () { dbPromise = null; });
  return dbPromise;
}

async function cacheGet(key) {
  const db = await openCacheDb();
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(C.CACHE_STORE, 'readonly');
    const req = tx.objectStore(C.CACHE_STORE).get(key);
    req.onsuccess = function () { resolve(req.result || null); };
    req.onerror = function () { reject(req.error || new Error('cache get failed')); };
  });
}

function normalizeSourceText(text) {
  return U.normalizeWhitespace ? U.normalizeWhitespace(text) : String(text || '').trim();
}

async function cacheDelete(key) {
  const db = await openCacheDb();
  return new Promise(function (resolve) {
    try {
      const tx = db.transaction(C.CACHE_STORE, 'readwrite');
      tx.objectStore(C.CACHE_STORE).delete(key);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { resolve(false); };
    } catch (e) { resolve(false); }
  });
}

// 读取并校验缓存：过期、source 不匹配或产物异常都视为未命中并清理。
async function cacheGetValid(key, source) {
  const cached = await cacheGet(key);
  if (!cached) return null;
  const check = U.isCacheRowValid ? U.isCacheRowValid(cached, source, Date.now(), C.CACHE_TTL_MS)
    : { valid: typeof cached.translation === 'string' && !!cached.translation };
  if (!check.valid) {
    mInc('cache_invalid_' + (check.reason || 'unknown'));
    if (check.reason !== 'empty') await cacheDelete(key).catch(function () {});
    return null;
  }
  return cached;
}

async function cacheTrim() {
  const db = await openCacheDb();
  const maxEntries = Number(C.CACHE_MAX_ENTRIES) > 0 ? Number(C.CACHE_MAX_ENTRIES) : 500;
  const ttl = Number(C.CACHE_TTL_MS) || 0;
  return new Promise(function (resolve) {
    try {
      const tx = db.transaction(C.CACHE_STORE, 'readwrite');
      const store = tx.objectStore(C.CACHE_STORE);
      const req = store.getAll();
      req.onsuccess = function () {
        const rows = Array.isArray(req.result) ? req.result : [];
        const plan = U.selectCacheEvictions
          ? U.selectCacheEvictions(rows, Date.now(), ttl, maxEntries)
          : { drop: [] };
        plan.drop.forEach(function (key) { try { store.delete(key); } catch (e) {} });
        if (plan.drop.length) mInc('cache_evicted', plan.drop.length);
      };
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { resolve(false); };
    } catch (e) { resolve(false); }
  });
}

async function cachePut(record) {
  const db = await openCacheDb();
  const now = Date.now();
  const row = Object.assign({}, record, {
    createdAt: record.createdAt != null ? record.createdAt : now,
    source: normalizeSourceText(record.source),
    expiresAt: now + (C.CACHE_TTL_MS || 0)
  });
  const ok = await new Promise(function (resolve, reject) {
    const tx = db.transaction(C.CACHE_STORE, 'readwrite');
    tx.objectStore(C.CACHE_STORE).put(row);
    tx.oncomplete = function () { resolve(true); };
    tx.onerror = function () { reject(tx.error || new Error('cache put failed')); };
  });
  try { await cacheTrim(); } catch (e) {}
  return ok;
}

async function cacheCount() {
  const db = await openCacheDb();
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(C.CACHE_STORE, 'readonly');
    const req = tx.objectStore(C.CACHE_STORE).count();
    req.onsuccess = function () { resolve(Number(req.result) || 0); };
    req.onerror = function () { reject(req.error || new Error('cache count failed')); };
  });
}

async function cacheClear() {
  const db = await openCacheDb();
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(C.CACHE_STORE, 'readwrite');
    const store = tx.objectStore(C.CACHE_STORE);
    let count = 0;
    const countReq = store.count();
    countReq.onsuccess = function () { count = Number(countReq.result) || 0; };
    store.clear();
    tx.oncomplete = function () { resolve(count); };
    tx.onerror = function () { reject(tx.error || new Error('cache clear failed')); };
  });
}

// ---------------------------------------------------------------------------
// ASR chunk queue (per-tab, sequential, epoch/capture isolated, abortable)
// ---------------------------------------------------------------------------
const asrQueues = new Map(); // tabId -> { items: [], processing: false, lastText: '', epoch, captureId, controller }

function getAsrQueue(tabId) {
  let q = asrQueues.get(tabId);
  if (!q) {
    q = { items: [], processing: false, lastText: '', epoch: 0, captureId: null, controller: null };
    asrQueues.set(tabId, q);
  }
  return q;
}

function abortAsrController(q) {
  if (!q || !q.controller) return;
  const ctrl = q.controller;
  q.controller = null;
  try { ctrl.abort(); } catch (e) {}
}

function asrChunkCurrent(q, chunk) {
  if (!q || !chunk) return false;
  const chunkEpoch = Number(chunk.epoch) || 0;
  if (chunkEpoch !== (Number(q.epoch) || 0)) return false;
  if (q.captureId && chunk.captureId && q.captureId !== chunk.captureId) return false;
  return true;
}

function resetAsrQueue(tabId, captureId, epoch) {
  if (tabId == null) return null;
  const q = getAsrQueue(tabId);
  if (q.items.length) mInc('asr_reset_cleared_chunks', q.items.length);
  mInc('asr_reset');
  q.items = [];
  q.lastText = '';
  q.captureId = captureId || null;
  q.epoch = Number(epoch) || 0;
  abortAsrController(q);
  return q;
}

function serializeError(err) {
  const out = {
    code: (err && err.code) || 'error',
    message: (err && err.message) || String(err),
    status: (err && err.status) || 0,
    detail: (err && err.detail) || ''
  };
  if (err && err.rateLimitKind) out.rateLimitKind = err.rateLimitKind;
  if (err && Array.isArray(err.triedModels) && err.triedModels.length) out.triedModels = err.triedModels.slice();
  return out;
}

// ---------------------------------------------------------------------------
// 免费模型回退链（PRD 5.2/8）：按视频记住上一个成功的免费模型，
// 该视频后续句子直接从它开始，避免逐句重复撞限流模型。
// ---------------------------------------------------------------------------
const preferredModelByVideo = new Map(); // videoId -> 上次翻译成功的免费模型
const PREFERRED_MODEL_MAX_ENTRIES = 200; // 有界：超过后按插入顺序淘汰最旧的视频（P2-2）
// videoId -> 曾触发内容安全：之后该视频直接用无上下文最小提示，阻止污染后续句子
const translationContextPolicy = U.createVideoContextPolicy();
// 进行中的翻译请求：requestId -> { controller, tabId }，支持端到端取消。
const activeTranslations = new Map();

function rememberPreferredModel(videoId, model) {
  if (videoId == null || !model) return;
  if (!preferredModelByVideo.has(videoId) && preferredModelByVideo.size >= PREFERRED_MODEL_MAX_ENTRIES) {
    const oldest = preferredModelByVideo.keys().next();
    if (!oldest.done) preferredModelByVideo.delete(oldest.value);
  }
  preferredModelByVideo.delete(videoId); // 重新插入以刷新 LRU 顺序
  preferredModelByVideo.set(videoId, model);
}

function cancelTranslations(options) {
  const opts = options || {};
  const requestIds = Array.isArray(opts.requestIds) ? opts.requestIds.map(String) : [];
  const tabId = opts.tabId != null ? opts.tabId : null;
  let count = 0;
  activeTranslations.forEach(function (entry, id) {
    const match = (requestIds.length && requestIds.indexOf(String(id)) >= 0) ||
      (!requestIds.length && tabId != null && entry.tabId === tabId) ||
      (!requestIds.length && tabId == null);
    if (!match) return;
    count += 1;
    try { entry.controller.abort(); } catch (e) {}
  });
  if (count) mInc('translate_cancelled', count);
  return count;
}

function cancelTabWork(tabId) {
  if (tabId == null) return;
  cancelTranslations({ tabId: tabId });
  stopAsrQueue(tabId);
  asrQueues.delete(tabId); // 关闭的 tab 不再保留队列条目（P2-2 生命周期治理）
  hasOffscreenDocument().then(function (exists) {
    if (!exists) return;
    return enqueueOffscreenCommand(function () {
      return sendToOffscreen({ type: M.OFFSCREEN_TTS_CANCEL, tabId: tabId, release: true });
    }).then(function () {
      return enqueueOffscreenCommand(function () {
        return sendToOffscreen({ type: M.OFFSCREEN_STOP_CAPTURE, tabId: tabId });
      });
    });
  }).catch(function () {});
}

function modelChainForVideo(videoId) {
  const base = (C.TRANSLATION_MODEL_CHAIN && C.TRANSLATION_MODEL_CHAIN.length)
    ? C.TRANSLATION_MODEL_CHAIN.slice()
    : [C.TRANSLATION_MODEL];
  const preferred = videoId != null ? preferredModelByVideo.get(videoId) : null;
  return U.reorderModels ? U.reorderModels(base, preferred) : base;
}

function sendToTab(tabId, message) {
  return chrome.tabs.sendMessage(tabId, message).catch(function () { /* tab closed or navigating */ });
}

function enqueueAsrChunk(chunk) {
  const tabId = chunk.tabId;
  if (tabId == null) return;
  const q = getAsrQueue(tabId);
  if (!asrChunkCurrent(q, chunk)) { mInc('asr_chunk_dropped_stale'); return; } // stale epoch/capture from before a reset
  // Drop oldest queued chunk if backlog grows: prefer freshness over completeness.
  if (q.items.length >= ASR.MAX_QUEUED_CHUNKS) { q.items.shift(); mInc('asr_chunk_dropped_backlog'); }
  q.items.push(chunk);
  processAsrQueue(tabId);
}

async function processAsrQueue(tabId) {
  const q = getAsrQueue(tabId);
  if (q.processing) return;
  q.processing = true;
  try {
    while (q.items.length) {
      const chunk = q.items.shift();
      if (!asrChunkCurrent(q, chunk)) { mInc('asr_chunk_dropped_stale'); continue; }
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      q.controller = controller;
      const transcribeStartedAt = Date.now();
      try {
        const settings = await U.getSettings();
        if (!asrChunkCurrent(q, chunk)) { mInc('asr_chunk_dropped_stale'); continue; }
        const text = await U.transcribeAudio({
          apiKey: settings.apiKey,
          wavBase64: chunk.wavBase64,
          prompt: q.lastText ? q.lastText.slice(-400) : '',
          signal: controller ? controller.signal : undefined
        });
        mObserve('asr_transcribe_ms', Date.now() - transcribeStartedAt);
        if (!asrChunkCurrent(q, chunk)) { mInc('asr_result_dropped_stale'); continue; } // reset/stop happened while transcribing
        if (text) q.lastText = text;
        await sendToTab(tabId, {
          type: M.ASR_RESULT,
          tabId: tabId,
          captureId: chunk.captureId,
          epoch: Number(chunk.epoch) || 0,
          index: chunk.index,
          text: text,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          durationMs: chunk.durationMs,
          baseVideoTime: chunk.baseVideoTime,
          rate: chunk.rate
        });
      } catch (err) {
        if (q.controller === controller) q.controller = null;
        mObserve('asr_transcribe_ms', Date.now() - transcribeStartedAt, { error: 1 });
        if (!asrChunkCurrent(q, chunk)) continue;
        const error = serializeError(err);
        if (error.code === 'cancelled') { mInc('asr_transcribe_cancelled'); continue; }
        mInc('asr_error');
        await sendToTab(tabId, {
          type: M.ASR_ERROR,
          tabId: tabId,
          captureId: chunk.captureId,
          epoch: Number(chunk.epoch) || 0,
          error: error,
          fatal: error.code === 'auth' || error.code === 'audio_too_large'
        });
        if (error.code === 'auth') {
          q.items = [];
          break;
        }
      } finally {
        if (q.controller === controller) q.controller = null;
      }
    }
  } finally {
    q.processing = false;
    if (q.items.length) {
      Promise.resolve().then(function () { processAsrQueue(tabId); });
    }
  }
}

function stopAsrQueue(tabId) {
  if (tabId == null) return;
  const q = asrQueues.get(tabId);
  if (q) {
    q.items = [];
    q.lastText = '';
    q.epoch = (Number(q.epoch) || 0) + 1;
    q.captureId = null;
    abortAsrController(q);
  }
}

// ---------------------------------------------------------------------------
// tabCapture / ASR control
// ---------------------------------------------------------------------------
function getTabStreamId(tabId) {
  return new Promise(function (resolve, reject) {
    try {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, function (streamId) {
        const err = chrome.runtime && chrome.runtime.lastError;
        if (err || !streamId) {
          const message = (err && err.message) || '无法获取标签页音频流';
          const gesture = /activeTab|invoked|user gesture|gesture|not been invoked/i.test(message);
          reject({ code: gesture ? 'asr_gesture' : 'asr_capture_failed', message: message });
        } else {
          resolve(streamId);
        }
      });
    } catch (e) {
      reject({ code: 'asr_capture_failed', message: String(e && e.message || e) });
    }
  });
}

async function startAsrCapture(tabId, meta, streamId) {
  let sid = streamId;
  if (!sid) sid = await getTabStreamId(tabId);
  resetAsrQueue(tabId, meta.captureId, meta.epoch || 0);
  const ack = await sendToOffscreen({
    type: M.OFFSCREEN_START_CAPTURE,
    tabId: tabId,
    streamId: sid,
    captureId: meta.captureId,
    epoch: Number(meta.epoch) || 0,
    baseVideoTime: meta.baseVideoTime,
    rate: meta.rate,
    active: !!meta.active
  });
  if (!ack || !ack.ok) {
    throw { code: (ack && ack.code) || 'asr_capture_failed', message: (ack && ack.error) || '启动音频捕获失败' };
  }
  await sendToTab(tabId, { type: M.ASR_CAPTURE_STARTED, tabId: tabId, captureId: meta.captureId, epoch: Number(meta.epoch) || 0 });
  return sid;
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------
function safeSendResponse(sendResponse, payload) {
  try {
    sendResponse(payload);
  } catch (e) {
    // The originating popup/tab may have closed before the async work finished.
  }
}

// Every asynchronous handler uses this helper: it synchronously returns true so Chrome keeps
// the message channel open, always resolves to a response object, and converts any sync throw
// or rejected promise into a structured {ok:false,error} response instead of a port-closed error.
function respondAsync(sendResponse, task, onError) {
  Promise.resolve().then(task).then(
    function (result) {
      safeSendResponse(sendResponse, result);
    },
    function (err) {
      const fallback = onError
        ? onError(err)
        : { ok: false, error: serializeError(err) };
      safeSendResponse(sendResponse, fallback);
    }
  );
  return true;
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || !message.type) return false;
  const type = message.type;
  const senderTabId = sender && sender.tab && sender.tab.id != null ? sender.tab.id : null;
  // ---- Popup / content -> background ----
  if (type === M.PING_BACKGROUND) {
    let version = '';
    try { version = chrome.runtime.getManifest().version; } catch (e) { version = ''; }
    safeSendResponse(sendResponse, { ok: true, version: version, time: Date.now() });
    return false;
  }

  if (type === M.TRANSLATE) {
    return respondAsync(sendResponse, async function () {
      const videoId = message.videoId || 'unknown';
      const requestId = message.requestId != null ? String(message.requestId) : ('tr-' + Date.now() + '-' + Math.random().toString(36).slice(2));
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) activeTranslations.set(requestId, { controller: controller, tabId: senderTabId });
      const translateStartedAt = Date.now();
      try {
        const contextInput = translationContextPolicy.forRequest(videoId, message);
        contextInput.blogMode = message.blogMode === true;
        const models = modelChainForVideo(videoId);
        const cacheKey = U.buildCacheKey(videoId, message.text || '', {
          models: models,
          title: contextInput.title,
          description: contextInput.description,
          minimalPrompt: contextInput.minimalPrompt,
          blogMode: contextInput.blogMode
        });
        try {
          const cached = await cacheGetValid(cacheKey, message.text || '');
          if (cached) {
            if (controller && controller.signal.aborted) throw U.cancelledError ? U.cancelledError() : { code: 'cancelled', message: '请求已取消' };
            mInc('translate_cache_hit');
            mObserve('translate_ms', Date.now() - translateStartedAt, { cached: 1 });
            return { ok: true, translation: cached.translation, cached: true };
          }
        } catch (e) {
          if (e && e.code === 'cancelled') throw e;
          console.warn('[YTZH] cache read failed', e);
        }
        if (controller && controller.signal.aborted) throw U.cancelledError ? U.cancelledError() : { code: 'cancelled', message: '请求已取消' };
        mInc('translate_cache_miss');
        const settings = await U.getSettings();
        let usedModel = '';
        const translation = await U.translateText({
          apiKey: settings.apiKey,
          text: message.text,
          title: contextInput.title,
          description: contextInput.description,
          minimalPrompt: contextInput.minimalPrompt,
          blogMode: contextInput.blogMode,
          models: models,
          signal: controller ? controller.signal : undefined,
          onContentSafety: function () {
            translationContextPolicy.markContentSafety(videoId);
          },
          onModelUsed: function (model) {
            usedModel = model;
            rememberPreferredModel(videoId, model);
          }
        });
        mInc('translate_model_' + (usedModel || 'unknown'));
        if (controller && controller.signal.aborted) throw U.cancelledError ? U.cancelledError() : { code: 'cancelled', message: '请求已取消' };
        try {
          await cachePut({
            key: cacheKey,
            videoId: videoId,
            source: message.text,
            translation: translation,
            createdAt: Date.now()
          });
        } catch (e) {
          console.warn('[YTZH] cache write failed', e);
        }
        mObserve('translate_ms', Date.now() - translateStartedAt);
        return { ok: true, translation: translation, cached: false, model: usedModel, requestId: requestId };
      } catch (err) {
        if (err && err.code === 'cancelled') {
          return { ok: false, error: { code: 'cancelled', message: (err && err.message) || '翻译请求已取消' } };
        }
        mInc('translate_error');
        mObserve('translate_ms', Date.now() - translateStartedAt, { error: 1 });
        throw err;
      } finally {
        activeTranslations.delete(requestId);
      }
    });
  }

  if (type === M.TRANSLATE_CANCEL) {
    const aborted = cancelTranslations({
      requestIds: message.requestIds,
      tabId: senderTabId != null ? senderTabId : message.tabId
    });
    safeSendResponse(sendResponse, { ok: true, aborted: aborted });
    return false;
  }

  if (type === M.GET_PUBLIC_SETTINGS) {
    return respondAsync(sendResponse, async function () {
      const settings = await U.getSettings();
      return { ok: true, settings: U.toPublicSettings(settings) };
    });
  }

  if (type === M.SAVE_ENABLED_PREFERENCE) {
    return respondAsync(sendResponse, async function () {
      const next = await U.saveSettings({ enabledPreference: !!message.enabled });
      return { ok: true, enabledPreference: !!next.enabledPreference };
    });
  }

  if (type === M.CLEAR_CACHE) {
    return respondAsync(sendResponse, async function () {
      const cleared = await cacheClear();
      return { ok: true, cleared: cleared };
    });
  }

  if (type === M.CACHE_STATS) {
    return respondAsync(sendResponse, async function () {
      const count = await cacheCount();
      return { ok: true, count: count };
    });
  }

  // 诊断快照：聚合 service worker / offscreen 的有界指标环（无凭据、无文本内容）。
  if (type === M.GET_DIAGNOSTICS) {
    return respondAsync(sendResponse, async function () {
      const count = await cacheCount().catch(function () { return -1; });
      const asrQueuesInfo = [];
      asrQueues.forEach(function (q, tabId) {
        asrQueuesInfo.push({ tabId: tabId, queued: q.items.length, processing: !!q.processing, captureId: q.captureId ? 'set' : null, epoch: Number(q.epoch) || 0 });
      });
      let offscreen = null;
      try {
        if (await hasOffscreenDocument()) {
          offscreen = await sendToOffscreen({ type: M.OFFSCREEN_GET_DIAGNOSTICS });
          if (!offscreen || !offscreen.ok) offscreen = { ok: false, error: (offscreen && offscreen.error) || 'no response' };
        }
      } catch (e) {
        offscreen = { ok: false, error: String(e && e.message || e) };
      }
      let extensionVersion = '';
      try { extensionVersion = chrome.runtime.getManifest().version; } catch (e) { extensionVersion = ''; }
      return {
        ok: true,
        diagnostics: {
          generatedAt: Date.now(),
          extensionVersion: extensionVersion,
          cacheEntries: count,
          preferredModels: preferredModelByVideo.size,
          activeTranslations: activeTranslations.size,
          asrQueues: asrQueuesInfo,
          background: metrics ? metrics.snapshot() : null,
          offscreen: offscreen && offscreen.ok ? (offscreen.diagnostics || null) : null,
          offscreenError: offscreen && !offscreen.ok ? (offscreen.error || null) : null
        }
      };
    }, function (err) {
      return { ok: false, error: serializeError(err) };
    });
  }

  if (type === M.TEST_API_KEY) {
    return respondAsync(sendResponse, async function () {
      const settings = await U.getSettings();
      if (!settings.apiKey) {
        const err = U.authError('未填写 GLM API Key，请在扩展 popup 中填写并保存');
        return { ok: false, error: serializeError(err) };
      }
      // Short bounded test: per-model no retries, single pass over the free-model chain,
      // whole chain capped at TEST_API_KEY_TIMEOUT_MS so the test answers well before
      // Chrome's MV3 service worker idle timeout even when every model is rate-limited.
      const translation = await U.translateText({
        apiKey: settings.apiKey,
        text: 'Hello, this is a connection test.',
        title: 'API Key connection test',
        description: '',
        models: (C.TRANSLATION_MODEL_CHAIN || [C.TRANSLATION_MODEL]).slice(),
        timeoutMs: C.TEST_API_KEY_TIMEOUT_MS || 15000,
        chainTimeoutMs: C.TEST_API_KEY_TIMEOUT_MS || 15000,
        retryCount: 0,
        chainRetryCount: 0
      });
      return { ok: true, translation: translation };
    }, function (err) {
      // 429 = Key 认证已通过但免费模型限流/繁忙（或额度问题）：提示 Key 有效并带上回退链结果
      const payload = U.apiKeyTestErrorResponse ? U.apiKeyTestErrorResponse(err) : null;
      if (payload) return payload;
      return { ok: false, error: serializeError(err) };
    });
  }

  if (type === M.TTS_SPEAK) {
    return respondAsync(sendResponse, async function () {
      const res = await enqueueOffscreenCommand(function () {
        return sendToOffscreen({
          type: M.OFFSCREEN_TTS_SPEAK,
          tabId: senderTabId,
          id: message.id,
          text: message.text,
          rate: message.rate,
          voiceName: message.voiceName || '',
          slotSec: message.slotSec
        });
      });
      return res || { ok: true };
    });
  }

  if (type === M.TTS_PREFETCH) {
    return respondAsync(sendResponse, async function () {
      await enqueueOffscreenCommand(function () {
        return sendToOffscreen({
          type: M.OFFSCREEN_TTS_PREFETCH,
          tabId: senderTabId,
          text: message.text,
          rate: message.rate,
          voiceName: message.voiceName || ''
        });
      });
      return { ok: true };
    });
  }

  if (type === M.TTS_PAUSE || type === M.TTS_RESUME || type === M.TTS_CANCEL) {
    return respondAsync(sendResponse, async function () {
      const offType = type === M.TTS_PAUSE ? M.OFFSCREEN_TTS_PAUSE
        : type === M.TTS_RESUME ? M.OFFSCREEN_TTS_RESUME : M.OFFSCREEN_TTS_CANCEL;
      await enqueueOffscreenCommand(function () {
        return sendToOffscreen({ type: offType, tabId: senderTabId });
      });
      return { ok: true };
    });
  }

  if (type === M.TTS_GET_VOICES) {
    return respondAsync(sendResponse, async function () {
      const res = await sendToOffscreen({ type: M.OFFSCREEN_GET_VOICES });
      return { ok: true, voices: (res && res.voices) || [] };
    }, function (err) {
      return { ok: false, error: serializeError(err), voices: [] };
    });
  }

  if (type === M.TTS_GET_PROVIDER_VOICES) {
    return respondAsync(sendResponse, async function () {
      const res = await sendToOffscreen({
        type: M.OFFSCREEN_GET_PROVIDER_VOICES,
        provider: message.provider,
        timeoutMs: message.timeoutMs
      });
      return res || { ok: false, provider: message.provider, voices: [], source: 'static', error: '空响应' };
    }, function (err) {
      return { ok: false, provider: message.provider, voices: [], source: 'static', error: serializeError(err) };
    });
  }

  if (type === M.TTS_GET_AZURE_VOICES) {
    return respondAsync(sendResponse, async function () {
      const res = await sendToOffscreen({
        type: M.OFFSCREEN_GET_AZURE_VOICES,
        allowFetch: message.allowFetch !== false
      });
      return {
        ok: !!(res && res.ok),
        voices: (res && res.voices) || [],
        source: (res && res.source) || 'fallback',
        fetchedAt: (res && res.fetchedAt) || null,
        error: (res && res.error) || null
      };
    }, function (err) {
      return { ok: false, error: serializeError(err), voices: [], source: 'fallback' };
    });
  }

  if (type === M.TTS_PROVIDER_STATE) {
    return respondAsync(sendResponse, async function () {
      const res = await sendToOffscreen({ type: M.OFFSCREEN_GET_PROVIDER_STATE, tabId: message.tabId });
      return Object.assign({ ok: true }, res || { ok: false });
    }, function (err) {
      return { ok: false, error: serializeError(err) };
    });
  }

  if (type === M.TTS_PREVIEW) {
    return respondAsync(sendResponse, async function () {
      const res = await enqueueOffscreenCommand(function () {
        return sendToOffscreen({
          type: M.OFFSCREEN_TTS_PREVIEW,
          tabId: senderTabId,
          provider: message.provider || '',
          text: message.text || '',
          voiceName: message.voiceName || ''
        });
      });
      return res || { ok: true };
    });
  }

  if (type === M.TTS_RESET_DEGRADED) {
    return respondAsync(sendResponse, async function () {
      const res = await enqueueOffscreenCommand(function () {
        return sendToOffscreen({ type: M.OFFSCREEN_TTS_RESET_DEGRADED });
      });
      return res || { ok: true };
    });
  }

  // 本地语音克隆引擎健康检查：offscreen 发起回环 fetch（与 /tts 合成同一传输环境）。
  // running:false 是查询成功的结果（服务未启动），只有路由本身失败才 ok:false。
  if (type === M.TTS_LOCAL_HEALTH) {
    return respondAsync(sendResponse, async function () {
      const res = await sendToOffscreen({
        type: M.OFFSCREEN_TTS_LOCAL_HEALTH,
        endpoint: message.endpoint
      });
      return res || { ok: false, error: '空响应' };
    }, function (err) {
      return { ok: false, error: serializeError(err) };
    });
  }

  if (type === M.START_ASR || type === M.START_ASR_WITH_STREAM) {
    return respondAsync(sendResponse, async function () {
      const tabId = senderTabId != null ? senderTabId : message.tabId;
      const meta = {
        captureId: message.captureId,
        epoch: Number(message.epoch) || 0,
        baseVideoTime: message.baseVideoTime,
        rate: message.rate,
        active: message.active !== false
      };
      try {
        if (tabId == null) throw { code: 'asr_capture_failed', message: '找不到当前标签页' };
        const streamId = type === M.START_ASR_WITH_STREAM ? message.streamId : null;
        const usedStreamId = await startAsrCapture(tabId, meta, streamId);
        return { ok: true, streamId: usedStreamId };
      } catch (err) {
        const code = (err && err.code) || 'asr_capture_failed';
        const messageText = (err && err.message) || String(err);
        const error = { code: code, message: messageText };
        if (tabId != null) {
          sendToTab(tabId, { type: M.ASR_ERROR, tabId: tabId, captureId: meta.captureId, epoch: meta.epoch, error: error, fatal: true });
        }
        return { ok: false, error: error };
      }
    });
  }

  if (type === M.STOP_ASR) {
    return respondAsync(sendResponse, async function () {
      const tabId = senderTabId != null ? senderTabId : message.tabId;
      stopAsrQueue(tabId);
      if (tabId != null && await hasOffscreenDocument()) {
        await sendToOffscreen({ type: M.OFFSCREEN_STOP_CAPTURE, tabId: tabId });
      }
      return { ok: true };
    });
  }

  if (type === M.ASR_RESET || type === M.ASR_SET_ACTIVE) {
    return respondAsync(sendResponse, async function () {
      const tabId = senderTabId != null ? senderTabId : message.tabId;
      if (type === M.ASR_RESET) {
        resetAsrQueue(tabId, message.captureId, message.epoch);
      } else {
        const q = getAsrQueue(tabId);
        if (message.epoch != null && Number(message.epoch) !== (Number(q.epoch) || 0)) {
          resetAsrQueue(tabId, message.captureId, message.epoch);
        } else {
          if (message.captureId && !q.captureId) q.captureId = message.captureId;
        }
      }
      if (tabId != null) {
        await enqueueOffscreenCommand(function () {
          return sendToOffscreen({
            type: type === M.ASR_RESET ? M.OFFSCREEN_ASR_RESET : M.OFFSCREEN_ASR_SET_ACTIVE,
            tabId: tabId,
            captureId: message.captureId,
            epoch: message.epoch,
            baseVideoTime: message.baseVideoTime,
            rate: message.rate,
            active: message.active
          });
        });
      }
      return { ok: true };
    });
  }

  // ---- Offscreen -> background ----
  if (type === M.OFFSCREEN_GET_SETTINGS) {
    // Offscreen documents have no chrome.storage; hand out the TTS-relevant settings.
    return respondAsync(sendResponse, async function () {
      const settings = await U.getSettings();
      return { ok: true, settings: U.pickTtsSettings(settings) };
    }, function (err) {
      return { ok: false, error: serializeError(err) };
    });
  }

  if (type === M.OFFSCREEN_TTS_EVENT) {
    const tabId = message.tabId;
    if (tabId != null) {
      sendToTab(tabId, {
        type: M.TTS_EVENT,
        tabId: tabId,
        id: message.id,
        event: message.event,
        error: message.error || null,
        provider: message.provider || null
      });
    }
    return false;
  }

  if (type === M.OFFSCREEN_ASR_CHUNK) {
    enqueueAsrChunk(message);
    return false;
  }

  return false;
});

// ---------------------------------------------------------------------------
// Push TTS settings to the offscreen document whenever they change.
// Offscreen documents have no chrome.storage, and the TTS pipeline must react to
// provider/voice switches even when no YouTube tab (content script) exists.
// ---------------------------------------------------------------------------
chrome.storage.onChanged.addListener(function (changes, areaName) {
  if (areaName !== 'local' || !changes[C.STORAGE_KEY]) return;
  const change = changes[C.STORAGE_KEY];
  Promise.all([U.getSettings(), hasOffscreenDocument()]).then(function (results) {
    const settings = results[0];
    const exists = results[1];
    if (exists) {
      const prevRaw = U.sanitizeSettings(U.migrateSettings(change.oldValue || {}));
      const prevTts = U.pickTtsSettings(prevRaw);
      const nextTts = U.pickTtsSettings(settings);
      const diff = {};
      Object.keys(nextTts).forEach(function (key) {
        if (nextTts[key] !== prevTts[key]) diff[key] = nextTts[key];
      });
      if (Object.keys(diff).length) {
        return sendToOffscreen({
          type: M.OFFSCREEN_APPLY_TTS_SETTINGS,
          settings: diff,
          partial: true
        });
      }
    }
  }).catch(function () { /* best effort */ });
  // Content scripts only ever receive public settings (no keys / reference audio).
  try {
    chrome.tabs.query({}, function (tabs) {
      void (chrome.runtime && chrome.runtime.lastError);
      (tabs || []).forEach(function (tab) {
        if (tab && tab.id != null) sendToTab(tab.id, { type: M.SETTINGS_CHANGED });
      });
    });
  } catch (e) { /* best effort */ }
});

// Clean up per-tab TTS/ASR/translation state when a tab closes.
if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener(function (tabId) {
    cancelTabWork(tabId);
  });
}
