/*
 * Settings storage. Everything lives in chrome.storage.local (API key never synced / never sent
 * anywhere except open.bigmodel.cn).
 */
(function (root) {
  'use strict';
  const C = root.YTZH || (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.clamp ? root.YTZH : (typeof require === 'function' ? require('./util.js') : {});

  const PROVIDER_VALUES = ['auto', 'minimax', 'doubao', 'zhipu', 'azure', 'local', 'browser'];
  // localRefAudio base64 最大字符数（约 2,800,000；超出直接置空，防止存储无限膨胀）。
  const LOCAL_REF_AUDIO_MAX_CHARS = 2800000;

  function sanitizeSettings(input, base) {
    const defaults = Object.assign({}, C.DEFAULT_SETTINGS, base || {});
    const src = input && typeof input === 'object' ? input : {};
    const out = Object.assign({}, defaults);
    if (typeof src.apiKey === 'string') {
      out.apiKey = U.normalizeApiKey ? U.normalizeApiKey(src.apiKey) : src.apiKey.trim();
    }
    if (typeof src.enabledPreference === 'boolean') out.enabledPreference = src.enabledPreference;
    if (typeof src.blogMode === 'boolean') out.blogMode = src.blogMode;
    const DUB_MODES = ['sentence', 'paragraph', 'simultaneous'];
    out.dubMode = DUB_MODES.indexOf(src.dubMode) >= 0 ? src.dubMode : (C.DEFAULT_SETTINGS.dubMode || 'sentence');
    if (typeof src.voiceName === 'string') out.voiceName = src.voiceName.trim();
    if (PROVIDER_VALUES.indexOf(src.ttsProvider) >= 0) out.ttsProvider = src.ttsProvider;
    [
      'minimaxApiKey', 'minimaxGroupId', 'minimaxVoiceName',
      'doubaoAppId', 'doubaoAccessToken', 'doubaoVoiceName',
      'zhipuApiKey', 'zhipuVoiceName',
      'azureSpeechKey', 'azureVoiceName',
      'localEndpoint', 'localRefAudio', 'localRefId', 'localRefText', 'localVoiceName'
    ].forEach(function (key) {
      if (typeof src[key] === 'string') out[key] = src[key].trim();
    });
    out.localEndpoint = sanitizeLocalEndpoint(out.localEndpoint);
    if (out.localRefAudio.length > LOCAL_REF_AUDIO_MAX_CHARS) out.localRefAudio = '';
    if (!/^[0-9a-f]{0,128}$/.test(out.localRefId || '')) out.localRefId = '';
    if (!out.localRefAudio) out.localRefId = '';
    if (typeof src.doubaoCluster === 'string') {
      const cluster = src.doubaoCluster.trim();
      out.doubaoCluster = cluster || (C.DEFAULT_SETTINGS && C.DEFAULT_SETTINGS.doubaoCluster) || 'volcano_tts';
    }
    if (typeof src.azureRegion === 'string') out.azureRegion = sanitizeAzureRegion(src.azureRegion);
    if (src.baseRate != null && Number.isFinite(Number(src.baseRate))) {
      out.baseRate = U.clamp ? U.clamp(Number(src.baseRate), C.MIN_RATE, C.MAX_RATE)
        : Math.max(C.MIN_RATE, Math.min(C.MAX_RATE, Number(src.baseRate)));
    }
    if (typeof src.asrFallbackEnabled === 'boolean') out.asrFallbackEnabled = src.asrFallbackEnabled;
    return out;
  }

  // Old v1.2 stored ttsProvider:'azure' as the default even when the user never chose a
  // provider. Treat that legacy shape as 'auto' so the new priority order can apply; Azure
  // remains selected automatically whenever its credentials are present.
  function migrateSettings(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    const next = Object.assign({}, raw);
    const hasNewProviderShape = ['minimaxApiKey', 'minimaxGroupId', 'doubaoAppId', 'doubaoAccessToken', 'zhipuApiKey']
      .some(function (key) { return Object.prototype.hasOwnProperty.call(raw, key); });
    if (!hasNewProviderShape && raw.ttsProvider === 'azure') next.ttsProvider = 'auto';
    // dubMode 迁移：旧 blogMode=true → paragraph（dubMode 已存在则不动）
    if (next.dubMode == null) {
      next.dubMode = raw.blogMode === true ? 'paragraph' : (C.DEFAULT_SETTINGS.dubMode || 'sentence');
    }
    return next;
  }

  // Azure regions are DNS labels, never URLs. Reject rather than attempting to repair unsafe input.
  function sanitizeAzureRegion(value) {
    const region = String(value || '').trim().toLowerCase();
    return /^[a-z0-9]+$/.test(region) ? region : '';
  }

  // 本地引擎地址仅允许指向本机回环（127.0.0.1 / localhost），其余一律回退默认值。
  function sanitizeLocalEndpoint(value) {
    const endpoint = String(value || '').trim();
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/.test(endpoint)) {
      return (C.DEFAULT_SETTINGS && C.DEFAULT_SETTINGS.localEndpoint) || 'http://127.0.0.1:8377';
    }
    return endpoint.replace(/\/$/, '');
  }

  function mergeSettings(current, partial) {
    return sanitizeSettings(Object.assign({}, current || {}, partial || {}), current || {});
  }

  function storageArea() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      throw new Error('chrome.storage.local 不可用');
    }
    return chrome.storage.local;
  }

  async function getSettings() {
    const area = storageArea();
    const result = await new Promise(function (resolve, reject) {
      area.get(C.STORAGE_KEY, function (items) {
        const err = chrome.runtime && chrome.runtime.lastError;
        if (err) reject(new Error(err.message)); else resolve(items || {});
      });
    });
    return sanitizeSettings(migrateSettings(result[C.STORAGE_KEY] || {}));
  }

  async function saveSettings(partial) {
    const area = storageArea();
    const current = await getSettings();
    const next = mergeSettings(current, partial);
    await new Promise(function (resolve, reject) {
      area.set({ [C.STORAGE_KEY]: next }, function () {
        const err = chrome.runtime && chrome.runtime.lastError;
        if (err) reject(new Error(err.message)); else resolve();
      });
    });
    return next;
  }

  async function updateSettings(mutator) {
    const current = await getSettings();
    const partial = typeof mutator === 'function' ? mutator(Object.assign({}, current)) : mutator;
    return saveSettings(partial);
  }

  // 仅包含 content script 需要的公开字段：绝不包含任何 API Key 或参考音频数据。
  function toPublicSettings(settings) {
    const s = settings || {};
    const rawKey = String(s.apiKey || '');
    const key = U.normalizeApiKey ? U.normalizeApiKey(rawKey) : rawKey.trim();
    return {
      enabledPreference: !!s.enabledPreference,
      blogMode: !!s.blogMode,
      dubMode: s.dubMode || 'sentence',
      baseRate: Number(s.baseRate) || 1,
      asrFallbackEnabled: s.asrFallbackEnabled !== false,
      ttsProvider: s.ttsProvider || 'auto',
      voiceName: s.voiceName || '',
      hasApiKey: !!key,
      minimaxVoiceName: s.minimaxVoiceName || '',
      doubaoVoiceName: s.doubaoVoiceName || '',
      zhipuVoiceName: s.zhipuVoiceName || '',
      azureVoiceName: s.azureVoiceName || '',
      localVoiceName: s.localVoiceName || '',
      localEndpoint: s.localEndpoint || ''
    };
  }

  function getPublicSettings(settings) {
    if (!settings) return Promise.resolve().then(getSettings).then(toPublicSettings);
    return toPublicSettings(settings);
  }

  // Offscreen TTS 文档只需这些字段；参考音频/凭据不随每次设置变更重复推送。
  const TTS_SETTING_KEYS = [
    'ttsProvider', 'voiceName', 'blogMode', 'dubMode',
    'minimaxApiKey', 'minimaxGroupId', 'minimaxVoiceName',
    'doubaoAppId', 'doubaoAccessToken', 'doubaoCluster', 'doubaoVoiceName',
    'zhipuApiKey', 'zhipuVoiceName',
    'azureSpeechKey', 'azureRegion', 'azureVoiceName',
    'localEndpoint', 'localRefAudio', 'localRefId', 'localRefText', 'localVoiceName'
  ];

  function pickTtsSettings(settings) {
    const s = settings || {};
    const out = {};
    for (let i = 0; i < TTS_SETTING_KEYS.length; i++) {
      const k = TTS_SETTING_KEYS[i];
      if (s[k] !== undefined) out[k] = s[k];
    }
    return out;
  }

  function onSettingsChanged(listener) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return function () {};
    const wrapped = function (changes, areaName) {
      if (areaName !== 'local' || !changes[C.STORAGE_KEY]) return;
      const next = sanitizeSettings(migrateSettings(changes[C.STORAGE_KEY].newValue || {}));
      const prev = sanitizeSettings(migrateSettings(changes[C.STORAGE_KEY].oldValue || {}));
      try { listener(next, prev); } catch (e) { console.error('[YTZH] settings listener error', e); }
    };
    chrome.storage.onChanged.addListener(wrapped);
    return function () { chrome.storage.onChanged.removeListener(wrapped); };
  }

  const api = {
    sanitizeSettings: sanitizeSettings,
    migrateSettings: migrateSettings,
    sanitizeAzureRegion: sanitizeAzureRegion,
    sanitizeLocalEndpoint: sanitizeLocalEndpoint,
    mergeSettings: mergeSettings,
    getSettings: getSettings,
    saveSettings: saveSettings,
    updateSettings: updateSettings,
    toPublicSettings: toPublicSettings,
    getPublicSettings: getPublicSettings,
    pickTtsSettings: pickTtsSettings,
    onSettingsChanged: onSettingsChanged
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
