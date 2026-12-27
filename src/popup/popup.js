(function () {
  'use strict';
  const Y = globalThis.YTZH;
  const M = Y.MESSAGE;

  const $ = function (id) { return document.getElementById(id); };

  let settings = Object.assign({}, Y.DEFAULT_SETTINGS);
  let settingsLoadError = '';
  let tabId = null;
  let tabUrl = '';
  let lastState = null;
  let pollTimer = null;
  let backgroundInfo = null;

  function isYoutubeWatch(url) {
    try {
      const u = new URL(url);
      return (u.hostname === 'www.youtube.com' || u.hostname === 'youtube.com') && u.pathname === '/watch' && !!u.searchParams.get('v');
    } catch (e) {
      return false;
    }
  }

  function sendTab(msg) {
    return new Promise(function (resolve) {
      if (tabId == null) { resolve(null); return; }
      try {
        chrome.tabs.sendMessage(tabId, msg, function (resp) {
          const err = chrome.runtime.lastError;
          if (err) resolve(null); else resolve(resp || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function makeMessagingError(rawMessage) {
    const raw = String(rawMessage || '未知错误');
    const noResponse = /message port closed|Receiving end does not exist|Could not establish connection|Extension context invalidated|service worker|空响应/i.test(raw);
    if (noResponse) {
      return {
        code: 'messaging',
        message: '扩展后台服务未响应（可能扩展刚更新但后台未重载、被浏览器休眠或扩展已失效）；请到 chrome://extensions/ 点击“重新加载”本扩展，刷新页面后重试。',
        detail: raw
      };
    }
    return { code: 'messaging', message: '扩展内部消息失败：' + raw, detail: raw };
  }

  function sendBackground(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (resp) {
          const err = chrome.runtime.lastError;
          if (err) {
            resolve({ ok: false, error: makeMessagingError(err.message) });
            return;
          }
          if (resp === undefined || resp === null) {
            resolve({ ok: false, error: makeMessagingError('扩展后台返回了空响应') });
            return;
          }
          resolve(resp);
        });
      } catch (e) {
        resolve({ ok: false, error: makeMessagingError(String((e && e.message) || e)) });
      }
    });
  }

  async function checkBackground() {
    const el = $('bg-status');
    if (!el) return;
    const popupVersion = chrome.runtime.getManifest().version;
    const resp = await sendBackground({ type: M.PING_BACKGROUND });
    if (resp && resp.ok) {
      const bgVersion = resp.version || '未知';
      backgroundInfo = { version: bgVersion };
      if (bgVersion === popupVersion) {
        el.className = 'key-status ok';
        el.textContent = '后台服务：已就绪 · v' + bgVersion;
      } else {
        el.className = 'key-status err';
        el.textContent = '后台版本不一致（界面 v' + popupVersion + ' / 后台 v' + bgVersion + '）：请到 chrome://extensions/ 重新加载本扩展';
      }
      return;
    }
    backgroundInfo = null;
    const err = (resp && resp.error) || {};
    const raw = err.detail || err.message || '未响应';
    el.className = 'key-status err';
    el.textContent = '后台服务未就绪：请在 chrome://extensions/ 重新加载本扩展后重试（' + raw + '）';
  }

  function fmtTime(ts) {
    try {
      const d = new Date(ts);
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map(function (n) { return String(n).padStart(2, '0'); }).join(':');
    } catch (e) {
      return '';
    }
  }

  function apiKeyInfo(value) {
    if (Y.describeApiKey) return Y.describeApiKey(value);
    const key = String(value || '').trim();
    if (!key) return { present: false, length: 0, masked: '' };
    return {
      present: true,
      length: key.length,
      masked: key.length >= 12 ? key.slice(0, 4) + '…' + key.slice(-4) + '（长度 ' + key.length + '）' : '长度 ' + key.length
    };
  }

  function renderApiKeyStatus() {
    const el = $('key-status');
    if (!el) return;
    if (settingsLoadError) {
      el.className = 'key-status err';
      el.textContent = '读取/保存本地设置失败：' + settingsLoadError;
      return;
    }
    const info = apiKeyInfo(settings.apiKey);
    let text = info.present ? '已保存 Key：是 · ' + info.masked : '已保存 Key：否（未检测到）';
    let cls = info.present ? 'key-status ok' : 'key-status warn';
    if (lastState && typeof lastState.hasApiKey === 'boolean') {
      if (info.present && !lastState.hasApiKey) {
        text += ' · 当前页面尚未读取到（已发送同步，请刷新页面）';
        cls = 'key-status err';
      } else if (!info.present && lastState.hasApiKey) {
        text += ' · 当前页面缓存中仍有旧 Key（刷新页面后清除）';
        cls = 'key-status warn';
      } else {
        text += ' · 当前页面已读取：' + (lastState.hasApiKey ? '是' : '否');
      }
    } else if (lastState === null) {
      text += ' · 当前未检测到 YouTube 视频页';
    }
    el.className = cls;
    el.textContent = text;
  }

  function renderSettings() {
    $('input-apikey').value = settings.apiKey || '';
    $('toggle-asr').checked = settings.asrFallbackEnabled !== false;
    const rate = Number(settings.baseRate) || 1;
    $('range-rate').value = String(rate);
    $('rate-value').textContent = rate.toFixed(2) + 'x';
    const provider = settings.ttsProvider === 'browser' ? 'browser' : 'azure';
    $('provider-azure').checked = provider === 'azure';
    $('provider-browser').checked = provider === 'browser';
    $('azure-voice-field').hidden = provider !== 'azure';
    $('browser-voice-field').hidden = provider === 'azure';
    $('input-azure-key').value = settings.azureSpeechKey || '';
    $('input-azure-region').value = settings.azureRegion || '';
    renderApiKeyStatus();
  }

  function showNote(el, text, isErr) {
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('err', !!isErr);
  }

  async function saveSettings(partial) {
    try {
      settings = await Y.saveSettings(partial);
      settingsLoadError = '';
      renderApiKeyStatus();
      return settings;
    } catch (e) {
      settingsLoadError = String((e && e.message) || e);
      renderApiKeyStatus();
      return settings;
    }
  }

  function setStatus(label, statusClass) {
    $('status-label').textContent = label;
    const dot = $('status-dot');
    dot.classList.remove('loading', 'active', 'error');
    if (statusClass) dot.classList.add(statusClass);
  }

  function renderState(s) {
    if (!s) return;
    lastState = s;
    $('video-title').textContent = s.title || (s.videoId ? '（未获取到标题）' : '请打开 youtube.com 普通视频页');

    let label = '未开启';
    let cls = '';
    if (s.status === 'error') { label = '出错'; cls = 'error'; }
    else if (s.status === 'loading') { label = '准备中'; cls = 'loading'; }
    else if (s.status === 'active') { label = '中文配音中'; cls = 'active'; }
    else if (s.nonEnglish) { label = '非英文视频'; cls = ''; }
    else if (s.manualOriginal) { label = '原声'; cls = ''; }
    setStatus(label, cls);

    const pill = $('mode-pill');
    if (s.nonEnglish) {
      pill.hidden = false;
      pill.textContent = '非英文';
    } else if (s.mode) {
      pill.hidden = false;
      pill.textContent = s.mode === 'asr' ? 'ASR 备用' : (s.captionKind === 'manual' ? '字幕 · 人工' : '字幕 · 自动');
    } else {
      pill.hidden = true;
    }

    const msgEl = $('message');
    const hideMsg = !s.message ||
      s.message === s.modeLabel ||
      s.message === 'ASR 备用模式' ||
      (s.status === 'active' && s.mode === 'captions' && s.message === s.modeLabel);
    if (hideMsg) {
      msgEl.hidden = true;
    } else {
      msgEl.hidden = false;
      msgEl.textContent = s.message;
      msgEl.classList.remove('warn', 'info');
      if (s.status !== 'error') {
        if (s.nonEnglish || (s.message || '').indexOf('原声') !== -1) msgEl.classList.add('info');
        else msgEl.classList.add('warn');
      }
    }

    const box = $('sentence-box');
    if (s.currentSentence || s.currentOriginal) {
      box.hidden = false;
      $('current-sentence').textContent = s.currentSentence || '…';
      $('current-original').textContent = s.currentOriginal || '';
    } else {
      box.hidden = true;
    }

    $('asr-grant').hidden = !s.asrNeedsGesture;
    if (s.asrNeedsGesture) {
      const grantBtn = $('btn-asr-grant');
      if (!grantBtn.disabled) grantBtn.textContent = '启用 ASR 备用';
    }
    $('card-actions').hidden = s.status !== 'error';

    const total = $('toggle-total');
    if (document.activeElement !== total) total.checked = !!s.totalEnabled;
    const orig = $('toggle-original');
    orig.disabled = !s.totalEnabled;
    if (document.activeElement !== orig) orig.checked = !!s.manualOriginal;

    renderErrors(s.errors || []);
    renderApiKeyStatus();
  }

  function renderErrors(errors) {
    const list = $('errors-list');
    $('errors-count').textContent = String(errors.length);
    list.textContent = '';
    if (!errors.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无错误';
      list.appendChild(empty);
      return;
    }
    const items = errors.slice().reverse();
    for (let i = 0; i < items.length; i++) {
      const e = items[i];
      const row = document.createElement('div');
      row.className = 'error-item';
      const line = document.createElement('div');
      const time = document.createElement('span');
      time.className = 'error-time';
      time.textContent = fmtTime(e.time);
      line.appendChild(time);
      line.appendChild(document.createTextNode(e.message || e.code || '未知错误'));
      row.appendChild(line);
      const metaParts = [];
      if (e.code && e.code !== 'error') metaParts.push('code=' + e.code);
      if (e.status) metaParts.push('HTTP ' + e.status);
      if (e.detail) metaParts.push(String(e.detail).replace(/\s+/g, ' ').slice(0, 300));
      if (metaParts.length) {
        const meta = document.createElement('div');
        meta.className = 'error-meta';
        meta.textContent = metaParts.join(' · ');
        row.appendChild(meta);
      }
      list.appendChild(row);
    }
  }

  function renderNotYoutube(text) {
    lastState = null;
    $('video-title').textContent = text || '请打开 youtube.com 普通视频页（/watch）';
    setStatus('未检测到视频', '');
    $('mode-pill').hidden = true;
    $('message').hidden = true;
    $('sentence-box').hidden = true;
    $('asr-grant').hidden = true;
    $('card-actions').hidden = true;
    $('provider-status').hidden = true;
    $('provider-status').textContent = '';
    $('toggle-total').disabled = true;
    $('toggle-original').disabled = true;
    $('toggle-total').checked = false;
    $('toggle-original').checked = false;
    renderErrors([]);
    renderApiKeyStatus();
  }

  async function pollState() {
    if (tabId == null || !isYoutubeWatch(tabUrl)) return;
    const s = await sendTab({ type: M.GET_STATE });
    if (s && typeof s === 'object') renderState(s);
    pollProviderState();
  }

  async function loadVoices() {
    const select = $('select-voice');
    let voices = [];
    const resp = await sendBackground({ type: M.TTS_GET_VOICES });
    if (resp && Array.isArray(resp.voices) && resp.voices.length) {
      voices = resp.voices;
    } else {
      // Fallback: query the popup's own speechSynthesis directly.
      try {
        if (typeof speechSynthesis !== 'undefined') {
          const all = speechSynthesis.getVoices() || [];
          voices = all.filter(function (v) { return /^zh(?:[-_]|$)/i.test(v.lang || ''); }).map(function (v) {
            return { name: v.name, lang: v.lang, local: !!v.localService, default: !!v.default };
          });
        }
      } catch (e) { voices = []; }
    }
    select.textContent = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = '自动选择（推荐中文普通话）';
    select.appendChild(auto);
    for (let i = 0; i < voices.length; i++) {
      const v = voices[i];
      const opt = document.createElement('option');
      opt.value = v.name;
      opt.textContent = v.name + '（' + v.lang + (v.local ? ' · 本机' : '') + '）';
      select.appendChild(opt);
    }
    const saved = settings.voiceName || '';
    if (saved && !voices.some(function (v) { return v.name === saved; })) {
      const opt = document.createElement('option');
      opt.value = saved;
      opt.textContent = saved + '（当前设置，未检测到）';
      select.appendChild(opt);
    }
    select.value = saved;
    if (!voices.length) {
      $('voice-hint').textContent = '未检测到系统中文语音，将回退使用浏览器默认语音。可在系统设置中安装中文语音后重试。';
    }
  }

  async function loadAzureVoices() {
    const select = $('select-azure-voice');
    const hint = $('azure-voice-hint');
    let voices = [];
    let source = '';
    const resp = await sendBackground({ type: M.TTS_GET_AZURE_VOICES });
    if (resp && resp.ok && Array.isArray(resp.voices) && resp.voices.length) {
      voices = resp.voices;
      source = resp.source || '';
    }
    select.textContent = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = '默认：晓晓（zh-CN-XiaoxiaoNeural）';
    select.appendChild(auto);
    if (voices.length) {
      // Group by base locale (zh-CN / zh-TW / zh-HK) with the label from the offscreen parse.
      const groups = new Map();
      for (let i = 0; i < voices.length; i++) {
        const v = voices[i];
        const base = v.baseLocale || v.locale || 'zh';
        if (!groups.has(base)) groups.set(base, { label: v.localeLabel || base, voices: [] });
        groups.get(base).voices.push(v);
      }
      // Keep service ordering: zh-CN group (default voice first) then TW / HK.
      for (const group of groups.values()) {
        const optgroup = document.createElement('optgroup');
        optgroup.label = group.label;
        for (const v of group.voices) {
          const opt = document.createElement('option');
          opt.value = v.name;
          const gender = v.genderLabel ? ' · ' + v.genderLabel : '';
          const dialect = v.locale && v.baseLocale && v.locale !== v.baseLocale
            ? '（' + (v.localeLabel || v.locale) + '）' : '';
          opt.textContent = (v.displayName || v.name) + gender + dialect;
          optgroup.appendChild(opt);
        }
        select.appendChild(optgroup);
      }
      const base = '已加载 ' + voices.length + ' 个中文音色';
      if (source === 'live') hint.textContent = base + '（实时拉取自 Azure Speech）';
      else if (source === 'storage') hint.textContent = base + '（来自本机缓存）';
      else if (source === 'fallback') hint.textContent = base + '（Azure 未配置或拉取失败，使用内置清单兜底）';
    } else {
      hint.textContent = '音色列表加载失败，将使用内置清单兜底；不影响播放（默认晓晓）。';
    }
    const saved = settings.azureVoiceName || '';
    if (saved && !voices.some(function (v) { return v.name === saved; })) {
      const opt = document.createElement('option');
      opt.value = saved;
      opt.textContent = saved + '（当前设置）';
      select.appendChild(opt);
    }
    select.value = saved || '';
  }

  function renderProviderState(state) {
    const statusEl = $('provider-status');
    const inlineEl = $('provider-inline');
    if (!state || !state.ok) {
      inlineEl.textContent = '';
      return;
    }
    const isAzure = state.currentProvider === 'azure' || (!state.currentProvider && state.used === 'azure');
    let text;
    if (state.currentProvider === 'browser' && state.azureDown) {
      text = '音源：浏览器内置（Azure 不可用：' + (state.lastFallbackReason || '未配置或失败') + '，可重试当前视频或切回 Azure）';
    } else if (state.currentProvider === 'browser' && state.preferred === 'browser') {
      text = '音源：浏览器内置（手动选择）';
    } else if (state.currentProvider === 'azure') {
      text = '音源：Azure Speech' + (state.azureVoiceName ? ' · ' + state.azureVoiceName : '');
    } else {
      text = '音源：' + (state.preferred === 'azure' ? 'Azure Speech（待播放）' : '浏览器内置（待播放）');
    }
    if (lastState && (lastState.totalEnabled || lastState.status === 'active' || lastState.status === 'loading')) {
      statusEl.hidden = false;
      statusEl.textContent = text;
      statusEl.classList.toggle('warn', !!(state.currentProvider === 'browser' && state.preferred === 'azure'));
    } else {
      statusEl.hidden = true;
      statusEl.textContent = '';
    }
    inlineEl.textContent = state.used ? (state.used === 'azure' ? '当前：Azure' : '当前：内置') : '';
    if (isAzure && state.azureDown) inlineEl.textContent = 'Azure 不可用';
  }

  async function pollProviderState() {
    if (!lastState || (!lastState.totalEnabled && lastState.status === 'idle')) return;
    const resp = await sendBackground({ type: M.TTS_PROVIDER_STATE });
    if (resp) renderProviderState(resp);
  }

  async function refreshCacheStats() {
    const resp = await sendBackground({ type: M.CACHE_STATS });
    if (resp && resp.ok) {
      $('cache-note').textContent = '本地 IndexedDB（按视频 ID 缓存）· 已有 ' + (resp.count || 0) + ' 条';
    }
  }

  function grantAsr() {
    if (tabId == null) return;
    const btn = $('btn-asr-grant');
    btn.disabled = true;
    btn.textContent = '正在获取标签页音频流…';
    try {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, function (streamId) {
        const err = chrome.runtime.lastError;
        if (err || !streamId) {
          btn.disabled = false;
          btn.textContent = '重试：启用 ASR 备用';
          const g = $('asr-grant');
          let errEl = g.querySelector('.asr-grant-err');
          if (!errEl) {
            errEl = document.createElement('div');
            errEl.className = 'asr-grant-err';
            errEl.style.cssText = 'margin-top:6px;font-size:11.5px;color:var(--accent);';
            g.appendChild(errEl);
          }
          errEl.textContent = '获取音频流失败：' + ((err && err.message) || '未知错误');
          return;
        }
        chrome.tabs.sendMessage(tabId, { type: M.ASR_GRANT_STREAM, streamId: streamId }, function () {
          void chrome.runtime.lastError;
          btn.disabled = false;
          btn.textContent = '已授权，正在启动…';
          pollState();
        });
      });
    } catch (e) {
      btn.disabled = false;
      btn.textContent = '重试：启用 ASR 备用';
    }
  }

  function bindEvents() {
    $('toggle-total').addEventListener('change', async function (e) {
      const enabled = !!e.target.checked;
      settings = await saveSettings({ enabledPreference: enabled });
      await sendTab({ type: M.SET_TOTAL_ENABLED, enabled: enabled });
      pollState();
    });

    $('toggle-original').addEventListener('change', async function (e) {
      const original = !!e.target.checked;
      await sendTab({ type: M.SET_MANUAL_ORIGINAL, original: original });
      pollState();
    });

    $('btn-retry').addEventListener('click', async function () {
      await sendTab({ type: M.RETRY });
      $('btn-retry').textContent = '已请求重试…';
      setTimeout(function () { $('btn-retry').textContent = '重试当前视频'; }, 1200);
      pollState();
    });

    const saveKey = async function () {
      const btn = $('btn-save-key');
      const raw = $('input-apikey').value;
      const val = Y.normalizeApiKey ? Y.normalizeApiKey(raw) : raw.trim();
      $('input-apikey').value = val;
      btn.disabled = true;
      try {
        await Y.saveSettings({ apiKey: val });
        // Read back from storage instead of trusting an in-memory object: only report
        // success when the value is actually persisted.
        const verified = await Y.getSettings();
        const actual = Y.normalizeApiKey ? Y.normalizeApiKey(verified.apiKey) : String(verified.apiKey || '').trim();
        if (actual !== val) throw new Error('写入后回读不一致，请重试');
        settings = verified;
        settingsLoadError = '';
        renderApiKeyStatus();
        const info = apiKeyInfo(val);
        showNote($('key-note'), val ? '已保存并校验：' + info.masked : '已清空 Key', !val);
        await sendTab({ type: M.SETTINGS_CHANGED });
        await pollState();
        renderApiKeyStatus();
        setTimeout(function () { showNote($('key-note'), '', false); }, 2800);
      } catch (e) {
        const msg = String((e && e.message) || e);
        settingsLoadError = msg;
        renderApiKeyStatus();
        showNote($('key-note'), '保存失败：' + msg, true);
      } finally {
        btn.disabled = false;
      }
    };
    $('btn-save-key').addEventListener('click', saveKey);
    $('input-apikey').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); saveKey(); }
    });

    $('btn-test-key').addEventListener('click', async function () {
      const btn = $('btn-test-key');
      const inputVal = Y.normalizeApiKey ? Y.normalizeApiKey($('input-apikey').value) : $('input-apikey').value.trim();
      const savedVal = Y.normalizeApiKey ? Y.normalizeApiKey(settings.apiKey) : String(settings.apiKey || '').trim();
      if (inputVal !== savedVal) {
        showNote($('key-note'), '输入框里的 Key 尚未保存，请先点击“保存”再测试', true);
        return;
      }
      btn.disabled = true;
      btn.textContent = '测试中…';
      try {
        const resp = await sendBackground({ type: M.TEST_API_KEY });
        if (resp && resp.ok) {
          showNote($('key-note'), 'Key 测试通过：已成功调用 GLM 翻译接口', false);
        } else {
          const err = (resp && resp.error) || { code: 'unknown', message: '未知错误' };
          const meta = [];
          if (err.code) meta.push('code=' + err.code);
          if (err.status) meta.push('HTTP ' + err.status);
          if (err.detail) meta.push(String(err.detail).replace(/\s+/g, ' ').slice(0, 240));
          // keyValid：Key 认证已通过（如 429 限流/额度），错误文案以“Key 有效…”开头，不是 Key 问题
          const prefix = resp && resp.keyValid ? 'Key 测试：' : 'Key 测试失败：';
          showNote($('key-note'), prefix + (err.message || '未知错误') + (meta.length ? '（' + meta.join(' · ') + '）' : ''), true);
          if (err.code === 'messaging') checkBackground();
        }
        await pollState();
        renderApiKeyStatus();
      } catch (e) {
        showNote($('key-note'), 'Key 测试失败：' + String((e && e.message) || e), true);
      } finally {
        btn.disabled = false;
        btn.textContent = '测试 Key';
      }
    });

    $('select-voice').addEventListener('change', async function (e) {
      settings = await saveSettings({ voiceName: e.target.value || '' });
      await sendTab({ type: M.SETTINGS_CHANGED });
    });

    async function saveAzureSettings() {
      const region = Y.sanitizeAzureRegion ? Y.sanitizeAzureRegion($('input-azure-region').value) : $('input-azure-region').value.trim();
      if ($('input-azure-region').value.trim() && !region) {
        showNote($('provider-note'), 'Azure 区域只能包含小写字母和数字，例如 eastasia', true);
        return;
      }
      settings = await saveSettings({ azureSpeechKey: $('input-azure-key').value.trim(), azureRegion: region });
      renderSettings();
      loadAzureVoices();
      await sendTab({ type: M.SETTINGS_CHANGED });
    }
    $('input-azure-key').addEventListener('change', saveAzureSettings);
    $('input-azure-region').addEventListener('change', saveAzureSettings);

    const providerRadios = document.querySelectorAll('input[name="tts-provider"]');
    providerRadios.forEach(function (radio) {
      radio.addEventListener('change', async function (e) {
        if (!e.target.checked) return;
        const provider = e.target.value === 'browser' ? 'browser' : 'azure';
        settings = await saveSettings({ ttsProvider: provider });
        renderSettings();
        showNote($('provider-note'), provider === 'azure' ? '已切换到 Azure Speech 音源' : '已切换到浏览器内置音源', false);
        setTimeout(function () { showNote($('provider-note'), '', false); }, 2500);
        await sendTab({ type: M.SETTINGS_CHANGED });
        pollProviderState();
      });
    });

    $('select-azure-voice').addEventListener('change', async function (e) {
      settings = await saveSettings({ azureVoiceName: e.target.value || '' });
      await sendTab({ type: M.SETTINGS_CHANGED });
    });

    $('btn-preview-voice').addEventListener('click', async function () {
      const btn = $('btn-preview-voice');
      const voiceName = $('select-azure-voice').value || '';
      btn.disabled = true;
      btn.textContent = '试听中…';
      try {
        const resp = await sendBackground({ type: M.TTS_PREVIEW, text: '', voiceName: voiceName });
        if (!resp || resp.ok === false) {
          showNote($('provider-note'), '试听失败：' + ((resp && resp.error && resp.error.message) || '未知错误'), true);
        }
      } catch (e) {
        showNote($('provider-note'), '试听失败：' + String((e && e.message) || e), true);
      } finally {
        setTimeout(function () {
          btn.disabled = false;
          btn.textContent = '试听';
        }, 2600);
      }
    });

    $('range-rate').addEventListener('input', function (e) {
      const v = parseFloat(e.target.value) || 1;
      $('rate-value').textContent = v.toFixed(2) + 'x';
    });
    $('range-rate').addEventListener('change', async function (e) {
      const v = parseFloat(e.target.value) || 1;
      settings = await saveSettings({ baseRate: v });
      $('rate-value').textContent = (Number(settings.baseRate) || v).toFixed(2) + 'x';
      await sendTab({ type: M.SETTINGS_CHANGED });
    });

    $('toggle-asr').addEventListener('change', async function (e) {
      settings = await saveSettings({ asrFallbackEnabled: !!e.target.checked });
      await sendTab({ type: M.SETTINGS_CHANGED });
      pollState();
    });

    $('btn-clear-cache').addEventListener('click', async function () {
      const btn = $('btn-clear-cache');
      btn.disabled = true;
      const resp = await sendBackground({ type: M.CLEAR_CACHE });
      btn.disabled = false;
      if (resp && resp.ok) {
        $('cache-note').textContent = '已清空 ' + (resp.cleared || 0) + ' 条翻译缓存';
      } else {
        $('cache-note').textContent = '清空缓存失败：' + ((resp && resp.error && resp.error.message) || '未知错误');
      }
    });

    $('btn-asr-grant').addEventListener('click', grantAsr);

    chrome.runtime.onMessage.addListener(function (msg) {
      if (!msg || msg.type !== M.STATE_UPDATE) return false;
      if (msg.state && typeof msg.state === 'object') renderState(msg.state);
      return false;
    });
  }

  async function init() {
    try {
      settings = await Y.getSettings();
      settingsLoadError = '';
    } catch (e) {
      settings = Object.assign({}, Y.DEFAULT_SETTINGS);
      settingsLoadError = String((e && e.message) || e);
    }
    renderSettings();
    bindEvents();

    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      tabId = tab && tab.id != null ? tab.id : null;
      tabUrl = (tab && tab.url) || '';
    } catch (e) {
      tabId = null;
      tabUrl = '';
    }

    if (isYoutubeWatch(tabUrl)) {
      $('toggle-total').disabled = false;
      setStatus('正在读取状态…', 'loading');
      const s = await sendTab({ type: M.GET_STATE });
      if (s && typeof s === 'object') {
        renderState(s);
      } else {
        // Retry a few times right after page load / content script injection.
        setTimeout(function () {
          sendTab({ type: M.GET_STATE }).then(function (late) {
            if (late && typeof late === 'object') renderState(late);
            else renderNotYoutube('无法读取当前视频状态，请刷新 YouTube 页面后重试');
          });
        }, 500);
      }
      pollTimer = setInterval(pollState, 900);
    } else {
      renderNotYoutube('请打开 youtube.com 普通视频页（/watch）');
    }

    loadVoices();
    loadAzureVoices();
    refreshCacheStats();
    checkBackground();
  }

  document.addEventListener('DOMContentLoaded', init);
  window.addEventListener('unload', function () {
    if (pollTimer) clearInterval(pollTimer);
  });
})();
