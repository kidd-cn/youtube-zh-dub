/*
 * Settings storage. Everything lives in chrome.storage.local (API key never synced / never sent
 * anywhere except open.bigmodel.cn).
 */
(function (root) {
  'use strict';
  const C = root.YTZH || (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.clamp ? root.YTZH : (typeof require === 'function' ? require('./util.js') : {});

  function sanitizeSettings(input, base) {
    const defaults = Object.assign({}, C.DEFAULT_SETTINGS, base || {});
    const src = input && typeof input === 'object' ? input : {};
    const out = Object.assign({}, defaults);
    if (typeof src.apiKey === 'string') {
      out.apiKey = U.normalizeApiKey ? U.normalizeApiKey(src.apiKey) : src.apiKey.trim();
    }
    if (typeof src.enabledPreference === 'boolean') out.enabledPreference = src.enabledPreference;
    if (typeof src.voiceName === 'string') out.voiceName = src.voiceName.trim();
    if (src.ttsProvider === 'azure' || src.ttsProvider === 'browser') out.ttsProvider = src.ttsProvider;
    if (typeof src.azureSpeechKey === 'string') out.azureSpeechKey = src.azureSpeechKey.trim();
    if (typeof src.azureRegion === 'string') out.azureRegion = sanitizeAzureRegion(src.azureRegion);
    if (typeof src.azureVoiceName === 'string') out.azureVoiceName = src.azureVoiceName.trim();
    if (src.baseRate != null && Number.isFinite(Number(src.baseRate))) {
      out.baseRate = U.clamp ? U.clamp(Number(src.baseRate), C.MIN_RATE, C.MAX_RATE)
        : Math.max(C.MIN_RATE, Math.min(C.MAX_RATE, Number(src.baseRate)));
    }
    if (typeof src.asrFallbackEnabled === 'boolean') out.asrFallbackEnabled = src.asrFallbackEnabled;
    return out;
  }

  // Azure regions are DNS labels, never URLs. Reject rather than attempting to repair unsafe input.
  function sanitizeAzureRegion(value) {
    const region = String(value || '').trim().toLowerCase();
    return /^[a-z0-9]+$/.test(region) ? region : '';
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
    return sanitizeSettings(result[C.STORAGE_KEY] || {});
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

  function onSettingsChanged(listener) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return function () {};
    const wrapped = function (changes, areaName) {
      if (areaName !== 'local' || !changes[C.STORAGE_KEY]) return;
      const next = sanitizeSettings(changes[C.STORAGE_KEY].newValue || {});
      const prev = sanitizeSettings(changes[C.STORAGE_KEY].oldValue || {});
      try { listener(next, prev); } catch (e) { console.error('[YTZH] settings listener error', e); }
    };
    chrome.storage.onChanged.addListener(wrapped);
    return function () { chrome.storage.onChanged.removeListener(wrapped); };
  }

  const api = {
    sanitizeSettings: sanitizeSettings,
    sanitizeAzureRegion: sanitizeAzureRegion,
    mergeSettings: mergeSettings,
    getSettings: getSettings,
    saveSettings: saveSettings,
    updateSettings: updateSettings,
    onSettingsChanged: onSettingsChanged
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
