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
  let lastProviderState = null;
  let pollTimer = null;
  let backgroundInfo = null;

  const NATURAL_PROVIDERS = ['minimax', 'doubao', 'zhipu', 'azure', 'local'];
  // 参考文字稿长度上限；与服务端 local_service/app.py MAX_REF_TEXT_CHARS 一致
  const LOCAL_REF_TEXT_MAX_CHARS = 500;
  const PROVIDER_LABELS = {
    auto: '自动',
    minimax: 'MiniMax',
    doubao: '豆包',
    zhipu: '智谱 TTS',
    azure: 'Azure Speech',
    local: '本地引擎',
    browser: '浏览器内置'
  };
  const VOICE_FIELDS = {
    minimax: {
      provider: 'minimax', select: 'select-minimax-voice', previewBtn: 'btn-preview-minimax',
      hint: 'minimax-voice-hint', setting: 'minimaxVoiceName', defaultVoice: 'Chinese (Mandarin)_Sweet_Lady'
    },
    doubao: {
      provider: 'doubao', select: 'select-doubao-voice', previewBtn: 'btn-preview-doubao',
      hint: 'doubao-voice-hint', setting: 'doubaoVoiceName', defaultVoice: 'zh_female_tianmeitaozi_mars_bigtts'
    },
    zhipu: {
      provider: 'zhipu', select: 'select-zhipu-voice', previewBtn: 'btn-preview-zhipu',
      hint: 'zhipu-voice-hint', setting: 'zhipuVoiceName', defaultVoice: 'tongtong'
    },
    azure: {
      provider: 'azure', select: 'select-azure-voice', previewBtn: 'btn-preview-voice',
      hint: 'azure-voice-hint', setting: 'azureVoiceName', defaultVoice: 'zh-CN-XiaoxiaoNeural'
    },
    local: {
      provider: 'local', select: 'select-local-voice', previewBtn: 'btn-preview-local',
      hint: null, setting: 'localVoiceName', defaultVoice: 'my-voice'
    }
  };

  function providerLabel(id) {
    return PROVIDER_LABELS[id] || id || '';
  }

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

  // Blob -> base64（去掉 data URL 前缀），用于参考音频 WAV 的本地存储。
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () {
        const result = String(reader.result || '');
        const idx = result.indexOf(',');
        resolve(idx >= 0 ? result.slice(idx + 1) : result);
      };
      reader.onerror = function () { reject(new Error('读取音频数据失败')); };
      reader.readAsDataURL(blob);
    });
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

  function configuredProviderIds() {
    if (!Y.configuredProviders) return [];
    try { return Y.configuredProviders(settings); } catch (e) { return []; }
  }

  function renderProviderConfigStatus() {
    const configured = configuredProviderIds();
    const statusIds = {
      minimax: 'minimax-config-status',
      doubao: 'doubao-config-status',
      zhipu: 'zhipu-config-status',
      azure: 'azure-config-status',
      local: 'local-config-status'
    };
    NATURAL_PROVIDERS.forEach(function (p) {
      const el = $(statusIds[p]);
      if (!el) return;
      const ok = configured.indexOf(p) >= 0;
      el.textContent = ok ? '已配置' : '未配置';
      el.style.color = ok ? 'var(--ok)' : 'var(--muted)';
    });
    const hint = $('provider-config-hint');
    if (!hint) return;
    const selection = settings.ttsProvider || 'auto';
    let text = '';
    let warn = false;
    let ok = configured.length > 0;
    if (!configured.length) {
      warn = true;
      text = '尚未配置任何自然语音服务，当前使用浏览器内置语音。请在下方至少填写一个服务的凭据。';
    } else {
      text = '已配置：' + configured.map(providerLabel).join(' / ') + ' · 解析音源：' + providerLabel(Y.selectTtsProvider ? Y.selectTtsProvider(settings) : 'browser');
    }
    if (selection !== 'auto' && selection !== 'browser') {
      const v = Y.validateProviderCredentials ? Y.validateProviderCredentials(selection, settings) : { ok: true };
      if (!v.ok) {
        warn = true;
        ok = false;
        text = '已手动选择 ' + providerLabel(selection) + '，但凭据不完整：' + (v.message || '请填写凭据') + '；当前将回退浏览器内置语音。';
      } else if (configured.length) {
        text = '已手动选择 ' + providerLabel(selection) + ' · 已配置：' + configured.map(providerLabel).join(' / ');
      }
    }
    hint.className = 'provider-config-hint ' + (warn ? 'warn' : 'ok');
    hint.textContent = text;
    void ok;
  }

  const PROVIDER_DETAILS = {
    minimax: 'minimax-field',
    doubao: 'doubao-field',
    zhipu: 'zhipu-field',
    azure: 'azure-field',
    local: 'local-field',
    browser: 'browser-voice-field'
  };

  // 音源配置块显隐：选中具体音源时只展开该块；自动模式 6 块全部显示为折叠摘要，
  // 不改 open（保留用户手动展开的块，渲染重跑不强制收起）。
  function syncProviderDetails(provider) {
    const target = PROVIDER_DETAILS[provider];
    Object.keys(PROVIDER_DETAILS).forEach(function (key) {
      const el = $(PROVIDER_DETAILS[key]);
      if (!el) return;
      if (target) {
        el.hidden = key !== provider;
        if (key === provider) el.open = true;
      } else {
        el.hidden = false;
      }
    });
  }

  // 视图切换只在内存：每次打开 popup 默认控制视图（HTML 初始 hidden 状态）。
  function showView(view) {
    const settingsView = view === 'settings';
    const c = $('view-control');
    const s = $('view-settings');
    if (c) c.hidden = settingsView;
    if (s) s.hidden = !settingsView;
    const app = document.querySelector('.app');
    if (app) app.scrollTop = 0;
  }

  function renderSettings() {
    $('input-apikey').value = settings.apiKey || '';
    $('toggle-asr').checked = settings.asrFallbackEnabled !== false;
    const blogToggle = $('toggle-blog');
    if (blogToggle) blogToggle.checked = settings.blogMode === true;
    renderBlogNote();
    const rate = Number(settings.baseRate) || 1;
    $('range-rate').value = String(rate);
    $('rate-value').textContent = rate.toFixed(2) + 'x';
    const provider = settings.ttsProvider || 'auto';
    const sel = $('select-provider');
    if (sel) sel.value = provider;
    syncProviderDetails(provider);
    $('input-azure-key').value = settings.azureSpeechKey || '';
    $('input-azure-region').value = settings.azureRegion || '';
    $('input-minimax-key').value = settings.minimaxApiKey || '';
    $('input-minimax-group').value = settings.minimaxGroupId || '';
    $('input-doubao-appid').value = settings.doubaoAppId || '';
    $('input-doubao-token').value = settings.doubaoAccessToken || '';
    $('input-doubao-cluster').value = settings.doubaoCluster || 'volcano_tts';
    $('input-zhipu-key').value = settings.zhipuApiKey || '';
    $('input-local-endpoint').value = settings.localEndpoint || '';
    $('textarea-local-reftext').value = settings.localRefText || '';
    renderProviderConfigStatus();
    renderApiKeyStatus();
  }

  function showNote(el, text, isErr) {
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('err', !!isErr);
  }

  // 博客模式开着但音源非本地：动态提示「需本地引擎、维持逐句」（配音侧同样维持逐句）。
  function renderBlogNote() {
    const el = $('blog-note');
    if (!el) return;
    if (settings.blogMode === true && (settings.ttsProvider || 'auto') !== 'local') {
      showNote(el, '博客模式需本地引擎：当前音源为「' + providerLabel(settings.ttsProvider || 'auto') + '」，配音维持逐句模式。', true);
    } else {
      showNote(el, '', false);
    }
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
    renderDropStats(lastProviderState);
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
    updateCardActions();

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
    $('errors-count').textContent = errors.length ? String(errors.length) : '暂无';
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
      if (e.count > 1) metaParts.push('已合并连续 ' + e.count + ' 句同类错误');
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

  function updateCardActions() {
    const actions = $('card-actions');
    if (!actions) return;
    const hasVideo = !!lastState;
    const err = !!(hasVideo && lastState.status === 'error');
    const degraded = !!(hasVideo && lastProviderState && lastProviderState.degraded);
    actions.hidden = !(err || degraded);
  }

  function renderNotYoutube(text) {
    lastState = null;
    lastProviderState = null;
    $('video-title').textContent = text || '请打开 youtube.com 普通视频页（/watch）';
    setStatus('未检测到视频', '');
    $('mode-pill').hidden = true;
    $('message').hidden = true;
    $('sentence-box').hidden = true;
    $('asr-grant').hidden = true;
    $('card-actions').hidden = true;
    $('provider-status').hidden = true;
    $('provider-status').textContent = '';
    $('provider-inline').textContent = '';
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

  async function loadProviderVoices(provider) {
    const cfg = VOICE_FIELDS[provider];
    if (!cfg) return;
    const select = $(cfg.select);
    const hint = $(cfg.hint);
    if (!select) return;
    let voices = [];
    let source = '';
    let error = '';
    const resp = await sendBackground({ type: M.TTS_GET_PROVIDER_VOICES, provider: provider });
    if (resp && Array.isArray(resp.voices) && resp.voices.length) {
      voices = resp.voices;
      source = resp.source || '';
      error = resp.error || '';
    } else {
      try {
        voices = Y.getProviderStaticVoices ? Y.getProviderStaticVoices(provider) : [];
      } catch (e) { voices = []; }
      source = 'static';
      if (resp && resp.error) error = String((resp.error && resp.error.message) || resp.error);
    }
    select.textContent = '';
    const groups = new Map();
    for (let i = 0; i < voices.length; i++) {
      const voice = voices[i];
      const groupName = voice.group || providerLabel(provider);
      if (!groups.has(groupName)) groups.set(groupName, []);
      groups.get(groupName).push(voice);
    }
    for (const entry of groups.entries()) {
      const optgroup = document.createElement('optgroup');
      optgroup.label = entry[0];
      for (const voice of entry[1]) {
        const opt = document.createElement('option');
        opt.value = voice.name;
        const gender = voice.gender ? ' · ' + voice.gender : '';
        const def = voice.default ? '（默认）' : '';
        opt.textContent = (voice.displayName || voice.name) + def + gender;
        optgroup.appendChild(opt);
      }
      select.appendChild(optgroup);
    }
    const saved = String(settings[cfg.setting] || '').trim() || cfg.defaultVoice;
    if (saved && !voices.some(function (v) { return v.name === saved; })) {
      const opt = document.createElement('option');
      opt.value = saved;
      opt.textContent = saved + '（当前设置）';
      select.appendChild(opt);
    }
    select.value = saved || '';
    if (hint) {
      const base = '已加载 ' + voices.length + ' 个中文音色';
      if (!voices.length) {
        hint.textContent = '音色列表加载失败；将使用默认音色。';
      } else if (source === 'live') {
        hint.textContent = base + '（实时拉取）';
      } else if (source === 'fallback') {
        const detail = error ? '：' + error : '';
        hint.textContent = base + '（未配置或拉取失败，使用内置官方清单兜底' + detail + '）';
      } else {
        hint.textContent = base + '（内置官方中文音色清单）';
      }
    }
  }

  // 掉句统计行：跳过/重同步来自内容脚本状态（lastState），补位来自 TTS 管理器（state）。
  // 三项全 0 或数据未就绪时隐藏，避免噪音。
  function renderDropStats(state) {
    const el = $('drop-stats');
    if (!el) return;
    const skipped = (lastState && lastState.skippedCount) || 0;
    const resync = (lastState && lastState.overrunResyncCount) || 0;
    const shed = (state && state.busyShedCount) || 0;
    const total = skipped + resync + shed;
    el.hidden = total === 0;
    if (total > 0) {
      el.textContent = '本视频：跳过 ' + skipped + ' · 浏览器补位 ' + shed + ' · 重同步 ' + resync;
    }
  }

  function renderProviderState(state) {
    const statusEl = $('provider-status');
    const inlineEl = $('provider-inline');
    if (!state || !state.ok) {
      lastProviderState = null;
      inlineEl.textContent = '';
      updateCardActions();
      return;
    }
    lastProviderState = state;
    renderDropStats(state);
    const preferred = state.preferred || 'browser';
    const current = state.currentProvider || null;
    const selection = state.selection || state.ttsProvider || 'auto';
    let text;
    let warn = false;
    if (state.degraded) {
      warn = true;
      const failed = state.degradedProvider || (preferred !== 'browser' ? preferred : selection);
      text = '音源：浏览器内置（' + providerLabel(failed) + ' 已降级，最近回退原因：' + (state.lastFallbackReason || '服务不可用') +
        '；点击“重试当前视频”或切换音源后重试）';
    } else if (current === 'browser' && preferred !== 'browser') {
      warn = true;
      text = '音源：浏览器内置（' + providerLabel(preferred) + ' 暂不可用，等待回退）';
    } else if (current && current !== 'browser') {
      text = '音源：' + providerLabel(current) + (state.voiceName ? ' · ' + state.voiceName : '');
    } else if (current === 'browser' || preferred === 'browser') {
      if (selection === 'browser') {
        text = '音源：浏览器内置（手动选择）';
      } else if (selection !== 'auto' && selection !== 'browser') {
        const v = Y.validateProviderCredentials ? Y.validateProviderCredentials(selection, settings) : { ok: true };
        text = '音源：浏览器内置（' + providerLabel(selection) + ' 未配置完整' + (v.ok ? '' : '：' + v.message) + '）';
      } else {
        const configured = Array.isArray(state.configured) ? state.configured : configuredProviderIds();
        text = configured.length
          ? '音源：浏览器内置（待播放）'
          : '音源：浏览器内置（尚未配置自然语音服务）';
      }
    } else if (preferred !== 'browser') {
      text = '音源：' + providerLabel(preferred) + '（待播放' + (state.voiceName ? ' · ' + state.voiceName : '') + '）';
    } else {
      text = '音源：浏览器内置';
    }
    const visible = !!(state.degraded || current || state.used || state.active ||
      (lastState && (lastState.totalEnabled || lastState.status === 'active' || lastState.status === 'loading')));
    if (visible) {
      statusEl.hidden = false;
      statusEl.textContent = text;
      statusEl.classList.toggle('warn', warn);
    } else {
      statusEl.hidden = true;
      statusEl.textContent = '';
    }
    if (state.used) inlineEl.textContent = '当前：' + providerLabel(state.used);
    else if (state.degraded) inlineEl.textContent = '已降级为内置';
    else if (preferred !== 'browser') inlineEl.textContent = '目标：' + providerLabel(preferred);
    else inlineEl.textContent = '';
    updateCardActions();
  }

  async function pollProviderState() {
    const resp = await sendBackground({ type: M.TTS_PROVIDER_STATE, tabId: tabId });
    if (resp) renderProviderState(resp);
  }

  function localHealthErrorText(error) {
    if (!error) return '';
    if (typeof error === 'string') return error;
    return String(error.message || error.detail || '');
  }

  // 本地引擎健康检查：running:false 是查询成功的结果（服务未启动），只有路由本身失败才 ok:false。
  async function pollLocalHealth() {
    const el = $('local-health-status');
    if (!el) return;
    const endpointInput = $('input-local-endpoint');
    const endpoint = (endpointInput && endpointInput.value.trim()) || settings.localEndpoint || '';
    const resp = await sendBackground({ type: M.TTS_LOCAL_HEALTH, endpoint: endpoint });
    if (resp && resp.ok && resp.running) {
      if (resp.modelLoaded) {
        el.className = 'key-status ok';
        el.textContent = '服务运行中 · 模型已加载';
      } else {
        el.className = 'key-status warn';
        el.textContent = '服务运行中 · 模型加载中（首次需数分钟）';
      }
      return;
    }
    const detail = localHealthErrorText(resp && resp.error);
    // 未手动选本地且未配置参考音频时，「服务未运行」只作灰显信息、不作报错渲染
    // （spec 目标 4：未 opt-in 用户不出现报错噪音）；选中或已配置时维持原三态渲染。
    const optedIn = (settings.ttsProvider || 'auto') === 'local' || configuredProviderIds().indexOf('local') >= 0;
    el.className = optedIn ? 'key-status err' : 'key-status muted';
    el.textContent = '服务未运行：请在仓库 local-service/ 目录运行 ./run.sh' + (detail ? '（' + detail + '）' : '');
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
      await sendBackground({ type: M.TTS_RESET_DEGRADED });
      await sendTab({ type: M.RETRY });
      if (lastProviderState) {
        lastProviderState = Object.assign({}, lastProviderState, { degraded: false, lastFallbackReason: '' });
        renderProviderState(lastProviderState);
      }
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
        renderProviderConfigStatus();
        loadProviderVoices('zhipu');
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

    async function saveProviderCredentials(provider) {
      if (provider === 'azure') {
        const rawRegion = $('input-azure-region').value.trim();
        const region = Y.sanitizeAzureRegion ? Y.sanitizeAzureRegion(rawRegion) : rawRegion.toLowerCase();
        if (rawRegion && !region) {
          showNote($('provider-note'), 'Azure 区域只能包含小写字母和数字，例如 eastasia', true);
          return;
        }
        settings = await saveSettings({
          azureSpeechKey: $('input-azure-key').value.trim(),
          azureRegion: region
        });
      } else if (provider === 'minimax') {
        settings = await saveSettings({
          minimaxApiKey: $('input-minimax-key').value.trim(),
          minimaxGroupId: $('input-minimax-group').value.trim()
        });
      } else if (provider === 'doubao') {
        settings = await saveSettings({
          doubaoAppId: $('input-doubao-appid').value.trim(),
          doubaoAccessToken: $('input-doubao-token').value.trim(),
          doubaoCluster: $('input-doubao-cluster').value.trim() || 'volcano_tts'
        });
      } else if (provider === 'zhipu') {
        settings = await saveSettings({ zhipuApiKey: $('input-zhipu-key').value.trim() });
      } else if (provider === 'local') {
        const typedEndpoint = $('input-local-endpoint').value.trim();
        const typedRefText = $('textarea-local-reftext').value.trim();
        if (typedRefText.length > LOCAL_REF_TEXT_MAX_CHARS) {
          // 超限不保存：否则服务端每次 /tts 都 400，触发粘性降级
          showNote($('local-ref-note'), '文字稿过长（上限 ' + LOCAL_REF_TEXT_MAX_CHARS + ' 字）', true);
          return;
        }
        settings = await saveSettings({
          localEndpoint: typedEndpoint,
          localRefText: typedRefText
        });
        // 复用共享校验：仅当 typedEndpoint 非法时 code 为 invalid_config
        // （refAudio/refText 用占位值跳过必填检查；saveSettings 内部已把非法地址回退为默认值）。
        const probe = Object.assign({}, settings, { localRefAudio: 'x', localRefText: 'x', localEndpoint: typedEndpoint });
        const v = Y.validateProviderCredentials ? Y.validateProviderCredentials('local', probe) : { ok: true };
        if (typedEndpoint && v && v.code === 'invalid_config') {
          showNote($('provider-note'), '本地引擎地址仅支持 http(s)://127.0.0.1 或 localhost，已回退默认地址', true);
          setTimeout(function () { showNote($('provider-note'), '', false); }, 3200);
        }
      }
      renderSettings();
      loadProviderVoices(provider);
      await sendTab({ type: M.SETTINGS_CHANGED });
      await pollProviderState();
      if (provider === 'local') pollLocalHealth();
    }

    const CREDENTIAL_INPUTS = {
      minimax: ['input-minimax-key', 'input-minimax-group'],
      doubao: ['input-doubao-appid', 'input-doubao-token', 'input-doubao-cluster'],
      zhipu: ['input-zhipu-key'],
      azure: ['input-azure-key', 'input-azure-region'],
      local: ['input-local-endpoint', 'textarea-local-reftext']
    };
    Object.keys(CREDENTIAL_INPUTS).forEach(function (provider) {
      CREDENTIAL_INPUTS[provider].forEach(function (id) {
        const el = $(id);
        if (!el) return;
        el.addEventListener('change', function () { saveProviderCredentials(provider); });
      });
    });

    // 参考音频上传：任意格式（m4a/mp3/wav）解码后统一转 16k 单声道 WAV base64 再校验存储。
    // 校验失败不保存；成功保存后显示时长。
    $('input-local-ref').addEventListener('change', async function (e) {
      const input = e.target;
      const file = input.files && input.files[0];
      const note = $('local-ref-note');
      if (!file || !note) return;
      showNote(note, '正在转换参考音频（16k 单声道 WAV）…', false);
      try {
        const arrayBuffer = await file.arrayBuffer();
        const ctx = new AudioContext();
        let audio;
        try {
          audio = await ctx.decodeAudioData(arrayBuffer);
        } finally {
          try { ctx.close(); } catch (closeErr) { void closeErr; }
        }
        const frames = Math.max(1, Math.ceil(audio.duration * 16000));
        const offline = new OfflineAudioContext(1, frames, 16000);
        const source = offline.createBufferSource();
        source.buffer = audio;
        source.connect(offline.destination);
        source.start();
        const rendered = await offline.startRendering();
        const wav = Y.encodeWavPcm16(rendered.getChannelData(0), 16000);
        const base64 = await blobToBase64(new Blob([wav], { type: 'audio/wav' }));
        const check = Y.validateLocalRefAudio(audio.duration, base64.length);
        if (!check.ok) {
          input.value = '';
          showNote(note, '参考音频未保存：' + (check.message || '校验未通过'), true);
          return;
        }
        const refText = String($('textarea-local-reftext').value || '').trim() || String(settings.localRefText || '').trim();
        if (refText.length > LOCAL_REF_TEXT_MAX_CHARS) {
          // 超限不保存：否则服务端每次 /tts 都 400，触发粘性降级
          input.value = '';
          showNote(note, '文字稿过长（上限 ' + LOCAL_REF_TEXT_MAX_CHARS + ' 字）', true);
          return;
        }
        // 上传参考音频到本地服务换取内容 hash 引用（ref_id），避免每句 /tts 重传 base64；
        // 旧版服务没有 /ref 时回退保存内联 base64（兼容旧服务）。
        let localRefId = '';
        try {
          const endpoint = String(($('input-local-endpoint') && $('input-local-endpoint').value.trim()) || settings.localEndpoint || '').replace(/\/+$/, '');
          if (endpoint && typeof fetch === 'function') {
            const refRes = await fetch(endpoint + '/ref', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ref_audio_b64: base64 })
            });
            if (refRes && refRes.ok) {
              const refJson = await refRes.json();
              if (refJson && typeof refJson.ref_id === 'string') localRefId = refJson.ref_id;
            }
          }
        } catch (refErr) { void refErr; }
        settings = await saveSettings({ localRefAudio: base64, localRefId: localRefId, localRefText: refText });
        renderProviderConfigStatus();
        showNote(note, '已保存（' + audio.duration.toFixed(1) + ' 秒）', false);
        pollLocalHealth();
      } catch (err) {
        input.value = '';
        showNote(note, '参考音频转换失败：' + String((err && err.message) || err), true);
      }
    });

    $('btn-local-clear').addEventListener('click', async function () {
      settings = await saveSettings({ localRefAudio: '', localRefId: '', localRefText: '' });
      const refInput = $('input-local-ref');
      if (refInput) refInput.value = '';
      renderSettings();
      showNote($('local-ref-note'), '已清除参考音频与文字稿', false);
    });

    $('btn-open-settings').addEventListener('click', function () {
      showView('settings');
    });
    $('btn-close-settings').addEventListener('click', function () {
      showView('control');
    });

    $('select-provider').addEventListener('change', async function (e) {
      const provider = e.target.value;
      settings = await saveSettings({ ttsProvider: provider });
      renderSettings();
      let note = '已切换到 ' + providerLabel(provider);
      let isWarn = false;
      if (NATURAL_PROVIDERS.indexOf(provider) >= 0) {
        const v = Y.validateProviderCredentials ? Y.validateProviderCredentials(provider, settings) : { ok: true };
        if (!v.ok) {
          note += '（凭据未完整：' + (v.message || '请填写') + '；将回退浏览器内置）';
          isWarn = true;
        }
      }
      showNote($('provider-note'), note, isWarn);
      setTimeout(function () { showNote($('provider-note'), '', false); }, 3000);
      await sendTab({ type: M.SETTINGS_CHANGED });
      await pollProviderState();
    });

    NATURAL_PROVIDERS.forEach(function (provider) {
      const cfg = VOICE_FIELDS[provider];
      const select = $(cfg.select);
      if (select) {
        select.addEventListener('change', async function (e) {
          const partial = {};
          partial[cfg.setting] = e.target.value || '';
          settings = await saveSettings(partial);
          await sendTab({ type: M.SETTINGS_CHANGED });
          pollProviderState();
        });
      }
    });

    async function previewProvider(provider, btn, cfg) {
      if (!btn) return;
      const select = $(cfg.select);
      const voiceName = (select && select.value) || cfg.defaultVoice || '';
      if (provider !== 'browser') {
        const v = Y.validateProviderCredentials ? Y.validateProviderCredentials(provider, settings) : { ok: true };
        if (!v.ok) {
          showNote($('provider-note'), '试听失败：' + (v.message || '请先填写并保存凭据'), true);
          return;
        }
      }
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '试听中…';
      try {
        const resp = await sendBackground({
          type: M.TTS_PREVIEW,
          provider: provider,
          voiceName: voiceName,
          text: ''
        });
        if (!resp || resp.ok === false) {
          const err = resp && resp.error;
          const msg = (err && err.message) || (typeof err === 'string' ? err : '') || '未知错误';
          showNote($('provider-note'), '试听失败：' + msg, true);
        } else {
          showNote($('provider-note'), '正在试听 ' + providerLabel(provider) + ' 音色…', false);
          setTimeout(function () { showNote($('provider-note'), '', false); }, 2200);
        }
      } catch (e) {
        showNote($('provider-note'), '试听失败：' + String((e && e.message) || e), true);
      } finally {
        btn.disabled = false;
        btn.textContent = oldText || '试听';
      }
    }

    NATURAL_PROVIDERS.forEach(function (provider) {
      const cfg = VOICE_FIELDS[provider];
      const btn = $(cfg.previewBtn);
      if (btn) btn.addEventListener('click', function () { previewProvider(provider, btn, cfg); });
    });
    $('btn-preview-browser').addEventListener('click', function () {
      const btn = $('btn-preview-browser');
      previewProvider('browser', btn, { select: 'select-voice', defaultVoice: '' });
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

    $('toggle-blog').addEventListener('change', async function (e) {
      settings = await saveSettings({ blogMode: !!e.target.checked });
      renderBlogNote();
      await sendTab({ type: M.SETTINGS_CHANGED });
      pollProviderState();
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

    // 导出诊断快照（P2-1）：聚合 SW + offscreen 的有界指标环，下载为 JSON 文件。
    $('btn-export-diagnostics').addEventListener('click', async function () {
      const btn = $('btn-export-diagnostics');
      const note = $('diagnostics-note');
      btn.disabled = true;
      try {
        const resp = await sendBackground({ type: M.GET_DIAGNOSTICS });
        if (!resp || !resp.ok || !resp.diagnostics) {
          note.textContent = '导出诊断失败：' + ((resp && resp.error && resp.error.message) || '未知错误');
          return;
        }
        const json = JSON.stringify(resp.diagnostics, null, 2);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = 'ytzh-diagnostics-' + stamp + '.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
        note.textContent = '已导出 ' + json.length + ' 字节诊断 JSON（不含密钥与文本内容）';
      } catch (e) {
        note.textContent = '导出诊断失败：' + ((e && e.message) || '未知错误');
      } finally {
        btn.disabled = false;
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
    NATURAL_PROVIDERS.forEach(function (provider) { loadProviderVoices(provider); });
    refreshCacheStats();
    checkBackground();
    pollProviderState();
    pollLocalHealth();
  }

  document.addEventListener('DOMContentLoaded', init);
  window.addEventListener('unload', function () {
    if (pollTimer) clearInterval(pollTimer);
  });
})();
