(function () {
  'use strict';
  const Y = globalThis.YTZH;
  const M = Y.MESSAGE;

  const $ = function (id) { return document.getElementById(id); };

  let settings = Object.assign({}, Y.DEFAULT_SETTINGS);
  let tabId = null;
  let tabUrl = '';
  let lastState = null;
  let pollTimer = null;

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

  function sendBackground(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (resp) {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: { code: 'messaging', message: err.message } });
          else resolve(resp || { ok: true });
        });
      } catch (e) {
        resolve({ ok: false, error: { code: 'messaging', message: String(e && e.message || e) } });
      }
    });
  }

  function fmtTime(ts) {
    try {
      const d = new Date(ts);
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map(function (n) { return String(n).padStart(2, '0'); }).join(':');
    } catch (e) {
      return '';
    }
  }

  function renderSettings() {
    $('input-apikey').value = settings.apiKey || '';
    $('toggle-asr').checked = settings.asrFallbackEnabled !== false;
    const rate = Number(settings.baseRate) || 1;
    $('range-rate').value = String(rate);
    $('rate-value').textContent = rate.toFixed(2) + 'x';
  }

  function showNote(el, text, isErr) {
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('err', !!isErr);
  }

  async function saveSettings(partial) {
    try {
      settings = await Y.saveSettings(partial);
      return settings;
    } catch (e) {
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
      const time = document.createElement('span');
      time.className = 'error-time';
      time.textContent = fmtTime(e.time);
      row.appendChild(time);
      row.appendChild(document.createTextNode(e.message || e.code || '未知错误'));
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
    $('toggle-total').disabled = true;
    $('toggle-original').disabled = true;
    $('toggle-total').checked = false;
    $('toggle-original').checked = false;
    renderErrors([]);
  }

  async function pollState() {
    if (tabId == null || !isYoutubeWatch(tabUrl)) return;
    const s = await sendTab({ type: M.GET_STATE });
    if (s && typeof s === 'object') renderState(s);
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
      const val = $('input-apikey').value.trim();
      $('input-apikey').value = val;
      settings = await saveSettings({ apiKey: val });
      showNote($('key-note'), val ? '已保存到本机（chrome.storage.local）' : '已清空 Key', !val);
      await sendTab({ type: M.SETTINGS_CHANGED });
      setTimeout(function () { showNote($('key-note'), '', false); }, 2400);
      pollState();
    };
    $('btn-save-key').addEventListener('click', saveKey);
    $('input-apikey').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); saveKey(); }
    });

    $('select-voice').addEventListener('change', async function (e) {
      settings = await saveSettings({ voiceName: e.target.value || '' });
      await sendTab({ type: M.SETTINGS_CHANGED });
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
    } catch (e) {
      settings = Object.assign({}, Y.DEFAULT_SETTINGS);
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
    refreshCacheStats();
  }

  document.addEventListener('DOMContentLoaded', init);
  window.addEventListener('unload', function () {
    if (pollTimer) clearInterval(pollTimer);
  });
})();
