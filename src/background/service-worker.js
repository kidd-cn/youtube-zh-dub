/*
 * MV3 service worker: GLM translation/ASR requests, IndexedDB translation cache,
 * offscreen document lifecycle and message routing between content script and offscreen.
 */
importScripts(
  '/src/shared/constants.js',
  '/src/shared/util.js',
  '/src/shared/settings.js',
  '/src/shared/api.js'
);

const C = globalThis.YTZH;
const U = globalThis.YTZH;
const M = C.MESSAGE;
const ASR = C.ASR;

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

async function cachePut(record) {
  const db = await openCacheDb();
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(C.CACHE_STORE, 'readwrite');
    tx.objectStore(C.CACHE_STORE).put(record);
    tx.oncomplete = function () { resolve(true); };
    tx.onerror = function () { reject(tx.error || new Error('cache put failed')); };
  });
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
// ASR chunk queue (one active tab capture at a time; sequential processing per tab)
// ---------------------------------------------------------------------------
const asrQueues = new Map(); // tabId -> { items: [], processing: false, lastText: '' }

function getAsrQueue(tabId) {
  let q = asrQueues.get(tabId);
  if (!q) {
    q = { items: [], processing: false, lastText: '' };
    asrQueues.set(tabId, q);
  }
  return q;
}

function serializeError(err) {
  return {
    code: (err && err.code) || 'error',
    message: (err && err.message) || String(err),
    status: (err && err.status) || 0,
    detail: (err && err.detail) || ''
  };
}

function sendToTab(tabId, message) {
  return chrome.tabs.sendMessage(tabId, message).catch(function () { /* tab closed or navigating */ });
}

function enqueueAsrChunk(chunk) {
  const tabId = chunk.tabId;
  if (tabId == null) return;
  const q = getAsrQueue(tabId);
  // Drop oldest queued chunk if backlog grows: prefer freshness over completeness.
  if (q.items.length >= ASR.MAX_QUEUED_CHUNKS) q.items.shift();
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
      try {
        const settings = await U.getSettings();
        const text = await U.transcribeAudio({
          apiKey: settings.apiKey,
          wavBase64: chunk.wavBase64,
          prompt: q.lastText ? q.lastText.slice(-400) : ''
        });
        if (text) q.lastText = text;
        await sendToTab(tabId, {
          type: M.ASR_RESULT,
          tabId: tabId,
          captureId: chunk.captureId,
          index: chunk.index,
          text: text,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          durationMs: chunk.durationMs,
          baseVideoTime: chunk.baseVideoTime,
          rate: chunk.rate
        });
      } catch (err) {
        const error = serializeError(err);
        await sendToTab(tabId, {
          type: M.ASR_ERROR,
          tabId: tabId,
          captureId: chunk.captureId,
          error: error,
          fatal: error.code === 'auth' || error.code === 'audio_too_large'
        });
        if (error.code === 'auth') {
          q.items = [];
          break;
        }
      }
    }
  } finally {
    q.processing = false;
  }
}

function stopAsrQueue(tabId) {
  if (tabId == null) return;
  const q = asrQueues.get(tabId);
  if (q) { q.items = []; q.lastText = ''; }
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
  const ack = await sendToOffscreen({
    type: M.OFFSCREEN_START_CAPTURE,
    tabId: tabId,
    streamId: sid,
    captureId: meta.captureId,
    baseVideoTime: meta.baseVideoTime,
    rate: meta.rate,
    active: !!meta.active
  });
  if (!ack || !ack.ok) {
    throw { code: (ack && ack.code) || 'asr_capture_failed', message: (ack && ack.error) || '启动音频捕获失败' };
  }
  await sendToTab(tabId, { type: M.ASR_CAPTURE_STARTED, tabId: tabId, captureId: meta.captureId });
  return sid;
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || !message.type) return false;
  const type = message.type;

  // ---- Content script -> background ----
  if (type === M.TRANSLATE) {
    (async function () {
      try {
        const videoId = message.videoId || 'unknown';
        const cacheKey = U.buildCacheKey(videoId, message.text || '');
        try {
          const cached = await cacheGet(cacheKey);
          if (cached && cached.translation) {
            sendResponse({ ok: true, translation: cached.translation, cached: true });
            return;
          }
        } catch (e) {
          console.warn('[YTZH] cache read failed', e);
        }
        const settings = await U.getSettings();
        const translation = await U.translateText({
          apiKey: settings.apiKey,
          text: message.text,
          title: message.title,
          description: message.description
        });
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
        sendResponse({ ok: true, translation: translation, cached: false });
      } catch (err) {
        const error = serializeError(err);
        sendResponse({ ok: false, error: error });
      }
    })();
    return true;
  }

  if (type === M.CLEAR_CACHE) {
    (async function () {
      try {
        const cleared = await cacheClear();
        sendResponse({ ok: true, cleared: cleared });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err) });
      }
    })();
    return true;
  }

  if (type === M.CACHE_STATS) {
    (async function () {
      try {
        const count = await cacheCount();
        sendResponse({ ok: true, count: count });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err) });
      }
    })();
    return true;
  }

  if (type === M.TEST_API_KEY) {
    (async function () {
      try {
        const settings = await U.getSettings();
        if (!settings.apiKey) {
          const err = U.authError('未填写 GLM API Key，请在扩展 popup 中填写并保存');
          sendResponse({ ok: false, error: serializeError(err) });
          return;
        }
        const translation = await U.translateText({
          apiKey: settings.apiKey,
          text: 'Hello, this is a connection test.',
          title: 'API Key connection test',
          description: ''
        });
        sendResponse({ ok: true, translation: translation });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err) });
      }
    })();
    return true;
  }

  if (type === M.TTS_SPEAK) {
    (async function () {
      try {
        const tabId = sender.tab && sender.tab.id;
        const res = await enqueueOffscreenCommand(function () {
          return sendToOffscreen({
            type: M.OFFSCREEN_TTS_SPEAK,
            tabId: tabId,
            id: message.id,
            text: message.text,
            rate: message.rate,
            voiceName: message.voiceName || ''
          });
        });
        sendResponse(res || { ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err) });
      }
    })();
    return true;
  }

  if (type === M.TTS_PAUSE || type === M.TTS_RESUME || type === M.TTS_CANCEL) {
    (async function () {
      try {
        const offType = type === M.TTS_PAUSE ? M.OFFSCREEN_TTS_PAUSE
          : type === M.TTS_RESUME ? M.OFFSCREEN_TTS_RESUME : M.OFFSCREEN_TTS_CANCEL;
        await enqueueOffscreenCommand(function () {
          return sendToOffscreen({ type: offType, tabId: sender.tab && sender.tab.id });
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err) });
      }
    })();
    return true;
  }

  if (type === M.TTS_GET_VOICES) {
    (async function () {
      try {
        const res = await sendToOffscreen({ type: M.OFFSCREEN_GET_VOICES });
        sendResponse({ ok: true, voices: (res && res.voices) || [] });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err), voices: [] });
      }
    })();
    return true;
  }

  if (type === M.START_ASR || type === M.START_ASR_WITH_STREAM) {
    (async function () {
      const tabId = sender.tab && sender.tab.id != null ? sender.tab.id : message.tabId;
      const meta = {
        captureId: message.captureId,
        baseVideoTime: message.baseVideoTime,
        rate: message.rate,
        active: message.active !== false
      };
      try {
        if (tabId == null) throw { code: 'asr_capture_failed', message: '找不到当前标签页' };
        const streamId = type === M.START_ASR_WITH_STREAM ? message.streamId : null;
        const usedStreamId = await startAsrCapture(tabId, meta, streamId);
        sendResponse({ ok: true, streamId: usedStreamId });
      } catch (err) {
        const code = (err && err.code) || 'asr_capture_failed';
        const messageText = (err && err.message) || String(err);
        const error = { code: code, message: messageText };
        if (tabId != null) {
          sendToTab(tabId, { type: M.ASR_ERROR, tabId: tabId, captureId: meta.captureId, error: error, fatal: true });
        }
        sendResponse({ ok: false, error: error });
      }
    })();
    return true;
  }

  if (type === M.STOP_ASR) {
    (async function () {
      const tabId = sender.tab && sender.tab.id != null ? sender.tab.id : message.tabId;
      try {
        stopAsrQueue(tabId);
        if (await hasOffscreenDocument()) {
          await sendToOffscreen({ type: M.OFFSCREEN_STOP_CAPTURE, tabId: tabId });
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err) });
      }
    })();
    return true;
  }

  if (type === M.ASR_RESET || type === M.ASR_SET_ACTIVE) {
    (async function () {
      const tabId = sender.tab && sender.tab.id != null ? sender.tab.id : message.tabId;
      try {
        if (type === M.ASR_RESET) stopAsrQueue(tabId);
        await enqueueOffscreenCommand(function () {
          return sendToOffscreen({
            type: type === M.ASR_RESET ? M.OFFSCREEN_ASR_RESET : M.OFFSCREEN_ASR_SET_ACTIVE,
            tabId: tabId,
            captureId: message.captureId,
            baseVideoTime: message.baseVideoTime,
            rate: message.rate,
            active: message.active
          });
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: serializeError(err) });
      }
    })();
    return true;
  }

  // ---- Offscreen -> background ----
  if (type === M.OFFSCREEN_TTS_EVENT) {
    const tabId = message.tabId;
    if (tabId != null) {
      sendToTab(tabId, {
        type: M.TTS_EVENT,
        tabId: tabId,
        id: message.id,
        event: message.event,
        error: message.error || null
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
