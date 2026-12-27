/*
 * Content script for youtube.com/watch:
 *  - fetches video metadata + English captions (manual first, then auto) via IOS InnerTube
 *  - falls back to tab audio capture + GLM-ASR when no English captions exist
 *  - drives the deterministic DubScheduler with player events
 *  - proxies translation/TTS through the service worker and exposes state to the popup
 *  - injects the 4-state control-bar button
 */
(function () {
  'use strict';
  const Y = globalThis.YTZH;
  if (!Y || !Y.DubScheduler || !Y.MESSAGE) return;

  const M = Y.MESSAGE;
  const MODE = Y.MODE;

  // ---------------------------------------------------------------------------
  // Globals / state
  // ---------------------------------------------------------------------------
  let settings = Object.assign({}, Y.DEFAULT_SETTINGS);

  function createInitialState() {
    return {
      videoId: null,
      title: '',
      description: '',
      mode: null,                 // 'captions' | 'asr' | null
      captionKind: null,          // 'manual' | 'asr' (auto captions)
      status: 'idle',             // idle | loading | active | error
      message: '',
      nonEnglish: false,          // currently auto-disabled because video is non-English
      isNonEnglish: false,
      forceThisVideo: false,
      totalEnabled: false,
      manualOriginal: false,
      fatal: null,                // {code, message}
      hasSpoken: false,
      currentSentence: '',
      currentOriginal: '',
      errors: [],
      adActive: false,
      asrNeedsGesture: false,
      userMuted: false,
      appliedMute: false
    };
  }

  let state = createInitialState();
  let session = 0;
  let sessionVideoId = null;
  let currentData = null;
  let dataLoaded = false;
  let adActive = false;
  // Last trusted main-video duration. Ad creatives reuse the same <video> element with a
  // different source, so a duration that mismatches this value means the element is still
  // playing the ad and its currentTime must not reach the scheduler.
  let contentDuration = NaN;
  // Consecutive ticks with a mismatched duration while no ad signal is present. Ad tails
  // resolve in well under a second; a mismatch that outlives this counter means our learned
  // duration went stale (e.g. the extension loaded during an ad) and must be re-learned.
  let durMismatchTicks = 0;
  let playerAdObserver = null;
  let observedAdPlayer = null;

  let videoEl = null;
  let playerEl = null;
  let controlButton = null;
  let lastButtonSig = '';

  let scheduler = null;
  let translationState = makeTranslationState();

  let ttsCounter = 0;
  let ttsState = makeTtsState();

  let asr = makeAsrState();

  let tickTimer = null;
  let broadcastTimer = null;

  function makeTtsState() {
    return { id: null, index: -1, active: false, paused: false, started: false };
  }

  function makeAsrState() {
    return { captureId: null, started: false, lastStart: 0, lastErrSig: '' };
  }

  function makeTranslationState() {
    return { queue: [], queued: new Set(), inflight: new Set(), activeCount: 0 };
  }

  // ---------------------------------------------------------------------------
  // Messaging / state broadcast
  // ---------------------------------------------------------------------------
  function messagingError(rawMessage) {
    const raw = String(rawMessage || '扩展后台返回了空响应');
    return {
      code: 'messaging',
      message: '扩展后台服务未响应（可能扩展刚更新但后台未重载、被浏览器休眠或扩展已失效）；请到 chrome://extensions/ 重新加载本扩展并刷新页面后重试。',
      detail: raw
    };
  }

  function bgSend(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (resp) {
          const err = chrome.runtime.lastError;
          if (err) {
            resolve({ ok: false, error: messagingError(err.message || String(err)) });
          } else if (resp === undefined || resp === null) {
            resolve({ ok: false, error: messagingError('扩展后台返回了空响应') });
          } else {
            resolve(resp);
          }
        });
      } catch (e) {
        resolve({ ok: false, error: messagingError((e && e.message) || e) });
      }
    });
  }

  function modeLabel() {
    if (state.mode === MODE.CAPTIONS) {
      return state.captionKind === 'manual' ? '字幕模式（英文人工字幕）' : '字幕模式（英文自动字幕）';
    }
    if (state.mode === MODE.ASR) return 'ASR 备用模式';
    return '未开启';
  }

  function buildPublicState() {
    return {
      videoId: state.videoId,
      title: state.title,
      mode: state.mode,
      modeLabel: modeLabel(),
      captionKind: state.captionKind,
      status: state.status,
      message: state.message,
      nonEnglish: state.nonEnglish,
      isNonEnglish: state.isNonEnglish,
      totalEnabled: state.totalEnabled,
      manualOriginal: state.manualOriginal,
      hasSpoken: state.hasSpoken,
      currentSentence: state.currentSentence,
      currentOriginal: state.currentOriginal,
      errors: state.errors.slice(-Y.MAX_ERROR_LOG),
      adActive: state.adActive,
      asrNeedsGesture: state.asrNeedsGesture,
      hasApiKey: !!String(settings.apiKey || '').trim(),
      asrFallbackEnabled: !!settings.asrFallbackEnabled,
      baseRate: settings.baseRate,
      voiceName: settings.voiceName,
      paused: !!(videoEl && videoEl.paused),
      timestamp: Date.now()
    };
  }

  function broadcastState() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(function () {
      broadcastTimer = null;
      try {
        chrome.runtime.sendMessage({ type: M.STATE_UPDATE, state: buildPublicState() }, function () {
          void chrome.runtime.lastError;
        });
      } catch (e) { /* extension context invalidated */ }
    }, 25);
  }

  function recordError(code, message, extra) {
    const entry = Object.assign({ time: Date.now(), code: code || 'error', message: String(message || '') }, extra || {});
    if (Y.pushCoalescedError) {
      Y.pushCoalescedError(state.errors, entry, Y.MAX_ERROR_LOG);
    } else {
      state.errors.push(entry);
      if (state.errors.length > Y.MAX_ERROR_LOG) state.errors.splice(0, state.errors.length - Y.MAX_ERROR_LOG);
    }
    broadcastState();
  }

  function saveEnabledPreference(enabled) {
    Y.saveSettings({ enabledPreference: !!enabled }).catch(function () {});
  }

  function getTitleFallback() {
    return String(document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
  }

  function getVideoIdFromUrl() {
    try {
      const u = new URL(location.href);
      if (u.hostname !== 'www.youtube.com' && u.hostname !== 'youtube.com') return null;
      if (u.pathname !== '/watch') return null;
      const v = u.searchParams.get('v');
      if (!v || !/^[A-Za-z0-9_-]{6,20}$/.test(v)) return null;
      return v;
    } catch (e) {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Mute management (restore original audio when not dubbing)
  // ---------------------------------------------------------------------------
  function shouldMuteOriginal() {
    return state.mode === MODE.CAPTIONS &&
      state.totalEnabled &&
      !state.manualOriginal &&
      !state.adActive &&
      !state.fatal &&
      !state.nonEnglish &&
      state.hasSpoken;
  }

  function applyMuteState() {
    if (!videoEl) return;
    const should = shouldMuteOriginal();
    const desired = !!state.userMuted || should;
    if (videoEl.muted !== desired) {
      try { videoEl.muted = desired; } catch (e) {}
    }
    state.appliedMute = should && !state.userMuted;
    if (state.adActive) {
      // state.adActive is reflected in public state; nothing else to do.
    }
  }

  // ---------------------------------------------------------------------------
  // Control-bar button (4 states: idle gray / loading spinner / active bright / error !)
  // ---------------------------------------------------------------------------
  function ensureControlButton() {
    const controls = document.querySelector('.ytp-right-controls');
    if (!controls) return;
    let btn = controls.querySelector('.ytzh-control-button');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytp-button ytzh-control-button ytzh-idle';
      btn.setAttribute('aria-label', 'YouTube 中文配音');
      btn.innerHTML =
        '<span class="ytzh-ic ytzh-ic-idle" aria-hidden="true">译</span>' +
        '<span class="ytzh-spinner" aria-hidden="true"></span>' +
        '<span class="ytzh-ic ytzh-ic-active" aria-hidden="true">中</span>' +
        '<span class="ytzh-ic ytzh-ic-error" aria-hidden="true">!</span>';
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        onControlButtonClick();
      });
      // Put it near the subtitle/settings controls.
      const subtitlesBtn = controls.querySelector('.ytp-subtitles-button');
      if (subtitlesBtn && subtitlesBtn.parentNode === controls) controls.insertBefore(btn, subtitlesBtn);
      else controls.insertBefore(btn, controls.firstChild);
    }
    controlButton = btn;
    updateControlButton();
  }

  function controlButtonTitle(status) {
    if (!state.videoId) return 'YouTube 中文配音';
    if (status === 'error') {
      return '中文配音出错：' + (state.message || '未知错误') + '（错误详情见扩展 popup）';
    }
    if (status === 'loading') return '中文配音：准备中（点击取消并切回原声）';
    if (status === 'active') return '中文配音：开（点击切回原声）';
    if (state.nonEnglish) return '非英文视频（点击仍要强制开启）';
    if (state.manualOriginal) return '原声（已手动切回，点击切回中文配音）';
    if (!state.totalEnabled) return '中文配音：关（点击开启）';
    return '中文配音';
  }

  function updateControlButton() {
    if (!controlButton) {
      const existing = document.querySelector('.ytzh-control-button');
      if (existing) controlButton = existing;
    }
    if (!controlButton) return;
    const status = state.status === 'error' || state.status === 'loading' || state.status === 'active' ? state.status : 'idle';
    const visible = !!state.videoId;
    const title = controlButtonTitle(status);
    const sig = status + '|' + title + '|' + (visible ? '1' : '0');
    if (sig === lastButtonSig) return;
    lastButtonSig = sig;
    controlButton.classList.remove('ytzh-idle', 'ytzh-loading', 'ytzh-active', 'ytzh-error');
    controlButton.classList.add('ytzh-' + status);
    controlButton.title = title;
    controlButton.setAttribute('aria-label', 'YouTube 中文配音 - ' + title);
    controlButton.style.display = visible ? '' : 'none';
  }

  // ---------------------------------------------------------------------------
  // YouTube data: IOS InnerTube player + caption tracks
  // ---------------------------------------------------------------------------
  async function fetchWithTimeout(url, options, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
    try {
      return await fetch(url, Object.assign({ signal: ctrl.signal }, options || {}));
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchVideoData(videoId) {
    const body = {
      context: { client: Object.assign({}, Y.YOUTUBE_CLIENT) },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    };
    const res = await fetchWithTimeout(Y.YOUTUBE_PLAYER_ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': Y.YOUTUBE_CLIENT_NAME_HEADER,
        'X-YouTube-Client-Version': Y.YOUTUBE_CLIENT_VERSION_HEADER
      },
      body: JSON.stringify(body)
    }, Y.CAPTION_TIMEOUT_MS || 10000);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    const details = (json && json.videoDetails) || {};
    const tracks = (json && json.captions && json.captions.playerCaptionsTracklistRenderer &&
      json.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
    const micro = (json && json.microformat && json.microformat.playerMicroformatRenderer) || {};
    return {
      videoId: videoId,
      title: String(details.title || micro.title && (micro.title.simpleText || micro.title) || getTitleFallback()),
      description: String(details.shortDescription || ''),
      tracks: Array.isArray(tracks) ? tracks.filter(function (t) { return t && t.baseUrl; }) : [],
      isLive: !!(details.isLive || details.isLiveContent || (micro.liveBroadcastDetails && micro.liveBroadcastDetails.isLiveNow)),
      fetchedAt: Date.now()
    };
  }

  function getEnglishTrackCandidates(tracks) {
    const en = (Array.isArray(tracks) ? tracks : []).filter(function (t) {
      return t && Y.isEnglishLanguageCode(t.languageCode);
    });
    return en.map(function (t) {
      return { track: t, kind: Y.isAutoCaptionTrack(t) ? 'asr' : 'manual' };
    }).sort(function (a, b) {
      return (a.kind === 'manual' ? 0 : 1) - (b.kind === 'manual' ? 0 : 1);
    });
  }

  async function fetchText(url) {
    const res = await fetchWithTimeout(url, { credentials: 'same-origin' }, Y.CAPTION_TIMEOUT_MS || 10000);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  }

  async function fetchCuesForTrack(track) {
    const baseUrl = track && track.baseUrl;
    if (!baseUrl) return [];
    // Primary: as returned by IOS InnerTube (legacy XML or srv3 depending on YouTube).
    try {
      const raw = await fetchText(baseUrl);
      const cues = Y.parseCaptions(raw);
      if (cues && cues.length) return cues;
    } catch (e) { /* try json3 fallback */ }
    try {
      const u = new URL(baseUrl, location.href);
      u.searchParams.set('fmt', 'json3');
      const raw = await fetchText(u.toString());
      const cues = Y.parseCaptions(raw);
      if (cues && cues.length) return cues;
    } catch (e) { /* treat as no captions */ }
    return [];
  }

  function finiteVideoDuration() {
    const d = videoEl && Number(videoEl.duration);
    return Number.isFinite(d) && d > 0 ? d : undefined;
  }

  // ---------------------------------------------------------------------------
  // Pipeline entry: load data, choose captions or ASR, start dubbing
  // ---------------------------------------------------------------------------
  async function loadVideoDataAndMaybeStart(sid) {
    const vid = state.videoId;
    if (!vid) return;
    let data;
    try {
      data = await fetchVideoData(vid);
    } catch (err) {
      if (sid !== session) return;
      data = {
        videoId: vid,
        title: getTitleFallback(),
        description: '',
        tracks: [],
        isLive: false,
        fetchError: String((err && err.message) || err)
      };
      recordError('youtube_data', '获取视频字幕信息失败，将按无字幕处理：' + data.fetchError);
    }
    if (sid !== session) return;
    currentData = data;
    dataLoaded = true;
    await applyDataAndRun(sid);
  }

  async function applyDataAndRun(sid) {
    const data = currentData;
    if (!data || !state.videoId) return;
    state.title = data.title || getTitleFallback();
    state.description = data.description || '';
    const lang = Y.detectVideoLanguage(data.tracks, state.title + ' ' + state.description);
    state.isNonEnglish = lang === 'non-en';

    // Non-English videos don't auto-enable. A manual click sets forceThisVideo and
    // treats the video as "no usable captions" (ASR or unsupported), per PRD 5.6.
    if (state.isNonEnglish && !state.forceThisVideo) {
      state.nonEnglish = true;
      state.status = 'idle';
      state.message = '非英文视频';
      state.mode = null;
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    state.nonEnglish = false;

    if (!state.totalEnabled && !state.forceThisVideo) {
      if (state.status === 'loading') state.status = 'idle';
      updateControlButton();
      broadcastState();
      return;
    }
    // Manual switch to original is sticky even if captions/metadata finish loading later.
    if (state.manualOriginal) {
      if (state.status === 'loading') state.status = 'idle';
      state.message = '已切回原声（手动切回后保持原声，点击按钮可切回中文配音）';
      updateControlButton();
      broadcastState();
      return;
    }

    if (data.isLive) {
      setFatalError('live_unsupported', '暂不支持直播视频（M1 仅支持普通点播视频）');
      return;
    }

    // Read storage fresh before the auth preflight. This avoids a stale empty key in the
    // content script if a popup save happened while storage events/messages were missed.
    await reloadSettingsFromStorage();
    if (sid !== session) return;
    if (!hasApiKey()) {
      setFatalError('auth', '未填写 GLM API Key，请在扩展 popup 中填写并保存');
      return;
    }

    // 1) Try English captions: manual first, then auto.
    const candidates = getEnglishTrackCandidates(data.tracks);
    let chosen = null;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const cues = await fetchCuesForTrack(cand.track);
      if (sid !== session) return;
      if (!cues || !cues.length) continue;
      const units = Y.buildUnits(cues, { videoDuration: finiteVideoDuration() });
      if (units && units.length) {
        chosen = { units: units, kind: cand.kind, track: cand.track };
        break;
      }
    }
    if (sid !== session) return;

    if (chosen) {
      // Only persist "enabled" after the key preflight and caption path succeeded. A failed
      // first click (e.g. missing key) should not auto-start/toggle off after a reload.
      saveEnabledPreference(true);
      startCaptions(chosen.units, chosen.kind);
      return;
    }

    // 2) No usable English captions -> ASR fallback or unsupported.
    if (!settings.asrFallbackEnabled) {
      setUnsupported();
      return;
    }
    saveEnabledPreference(true);
    startAsr();
  }

  async function reloadSettingsFromStorage() {
    try {
      const next = await Y.getSettings();
      settings = next;
      if (scheduler) scheduler.setBaseRate(settings.baseRate);
      return true;
    } catch (e) {
      return false;
    }
  }

  function hasApiKey() {
    const raw = String(settings.apiKey || '');
    return !!(Y.normalizeApiKey ? Y.normalizeApiKey(raw) : raw.trim());
  }

  function setUnsupported() {
    state.mode = null;
    state.captionKind = null;
    state.fatal = { code: 'unsupported', message: '该视频不支持（未找到可用英文字幕，且 ASR 备用已关闭）' };
    state.status = 'error';
    state.message = state.fatal.message;
    if (scheduler) scheduler.setActive(false);
    stopAsrCapture();
    cancelTts('unsupported');
    state.currentSentence = '';
    state.currentOriginal = '';
    recordError('unsupported', state.message);
    applyMuteState();
    updateControlButton();
    broadcastState();
  }

  function setFatalError(code, message, extra) {
    const opts = extra || {};
    if (state.fatal && state.fatal.code === code && state.fatal.message === message && !opts.force) return;
    state.fatal = { code: code || 'error', message: message || '未知错误' };
    state.status = 'error';
    state.message = state.fatal.message;
    state.asrNeedsGesture = !!opts.asrGesture;
    state.currentSentence = '';
    // Abandon queued/in-flight translations for the old epoch.
    translationState = makeTranslationState();
    if (scheduler) scheduler.setActive(false); // cancels TTS via onStop
    cancelTts('fatal');
    stopAsrCapture();
    if (!opts.skipLog) recordError(code || 'error', message || '未知错误', opts);
    applyMuteState();
    updateControlButton();
    broadcastState();
  }

  // ---------------------------------------------------------------------------
  // TTS proxy (content -> background -> offscreen speechSynthesis)
  // ---------------------------------------------------------------------------
  function cancelTts(reason) {
    const had = ttsState.active || ttsState.id != null;
    ttsState = makeTtsState();
    if (had) bgSend({ type: M.TTS_CANCEL }).then(function () {});
    if (reason !== 'keep') state.currentSentence = '';
  }

  function handleTtsEvent(msg) {
    // overrun 模式开关跟随「当前这句是谁在播」：本地引擎播时调度器不掐长句。
    if (msg && scheduler && typeof scheduler.setOverrunTts === 'function') {
      scheduler.setOverrunTts(msg.provider === 'local');
    }
    if (!msg || !ttsState.active || msg.id !== ttsState.id) return;
    const idx = ttsState.index;
    if (msg.event === 'start') {
      ttsState.started = true;
      state.hasSpoken = true;
      if (state.status !== 'active') state.status = 'active';
      if (state.mode === MODE.ASR) state.message = 'ASR 备用模式';
      else if (state.mode === MODE.CAPTIONS) state.message = modeLabel();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (msg.event === 'end') {
      ttsState = makeTtsState();
      // scheduler.ttsEnded may synchronously trigger onSpeak for the next unit.
      if (scheduler && scheduler.speaking && scheduler.speakingIndex === idx) {
        scheduler.ttsEnded(idx, true);
      }
      if (!ttsState.active) {
        state.currentSentence = '';
        state.currentOriginal = '';
      }
      updateControlButton();
      broadcastState();
      return;
    }
    if (msg.event === 'error') {
      const errText = msg.error || 'unknown';
      ttsState = makeTtsState();
      setFatalError('tts', 'TTS 播放失败（' + errText + '）：请检查系统中文语音是否可用，或点击“切回原声”', { detail: errText });
    }
  }

  function handleSchedulerSpeak(unit, rate) {
    if (!unit) return;
    ttsCounter += 1;
    const id = 't' + session + '-' + ttsCounter;
    ttsState = { id: id, index: unit.index, active: true, paused: false, started: false };
    state.currentSentence = unit.translation || '';
    state.currentOriginal = unit.text || '';
    broadcastState();
    // 本地引擎播放端按 实际音频时长/可用窗口 自适应变速（preservesPitch）。
    // 可用窗口取「距下一句开始的间隔」（早于本句 end 也算，取决于字幕排布），
    // 比本句字幕时长更贴近真实的可用时间。
    let slotSec = Math.max(0.3, (unit.end || 0) - (unit.start || 0));
    if (scheduler && Array.isArray(scheduler.units)) {
      for (let i = unit.index + 1; i < scheduler.units.length; i++) {
        const u = scheduler.units[i];
        if (u && Number(u.start) > Number(unit.start)) {
          slotSec = Math.min(30, Math.max(0.3, Number(u.start) - Number(unit.start)));
          break;
        }
      }
    }
    bgSend({
      type: M.TTS_SPEAK,
      id: id,
      text: unit.translation,
      rate: rate,
      voiceName: settings.voiceName || '',
      slotSec: slotSec
    }).then(function (resp) {
      if (ttsState.id !== id) return;
      if (!resp || resp.ok === false) {
        const err = resp && resp.error;
        ttsState = makeTtsState();
        setFatalError('tts', 'TTS 启动失败：' + ((err && err.message) || '未知错误') + '，可点击“切回原声”');
      }
    });
    // M2 预合成：当前句开播后，把下一句就绪的译文按调度器将采用的语速发给 offscreen
    // 预先合成（自然语音音源生效；seek/cancel/切换音源时 offscreen 会丢弃过期预合成）。
    sendNextSentencePrefetch(unit);
  }

  function sendNextSentencePrefetch(unit) {
    if (!scheduler || !Array.isArray(scheduler.units)) return;
    let next = null;
    for (let i = unit.index + 1; i < scheduler.units.length; i++) {
      const u = scheduler.units[i];
      if (u && u.status === 'ready' && u.translation) { next = u; break; }
    }
    if (!next || !next.translation) return;
    const rate = Y.computeEffectiveRate ? Y.computeEffectiveRate({
      baseRate: scheduler.baseRate,
      playbackRate: scheduler.playbackRate,
      translation: next.translation,
      slotDurationSec: Math.max(0.3, next.end - next.start)
    }) : (settings.baseRate || 1);
    bgSend({
      type: M.TTS_PREFETCH,
      text: next.translation,
      rate: rate,
      voiceName: settings.voiceName || ''
    }).then(function () {});
  }

  function handleSchedulerStop(reason) {
    cancelTts(reason);
  }

  function handleSchedulerPause() {
    if (ttsState.active) {
      ttsState.paused = true;
      bgSend({ type: M.TTS_PAUSE }).then(function () {});
    }
  }

  function handleSchedulerResume() {
    if (ttsState.active) {
      ttsState.paused = false;
      bgSend({ type: M.TTS_RESUME }).then(function () {});
    }
  }

  function handlePrefetch(units) {
    for (let i = 0; i < units.length; i++) enqueueTranslation(units[i], false);
  }

  function handleTranslateNeeded(unit) {
    enqueueTranslation(unit, true);
  }

  // ---------------------------------------------------------------------------
  // Captions pipeline start / resume
  // ---------------------------------------------------------------------------
  function resetSchedulerPlaybackState() {
    if (!scheduler) return;
    scheduler.setBaseRate(settings.baseRate);
    scheduler.setAdActive(adActive); // arm the ad guard before any time can reach the scheduler
    const t = mainVideoAnchorTime();
    if (t != null) scheduler.setTime(t);
    scheduler.setPaused(!!(videoEl && videoEl.paused));
    scheduler.setPlaybackRate(videoEl ? videoEl.playbackRate : 1);
  }

  function startCaptions(units, kind) {
    state.mode = MODE.CAPTIONS;
    state.captionKind = kind;
    state.manualOriginal = false;
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.nonEnglish = false;
    state.status = 'loading';
    state.message = kind === 'manual' ? '字幕模式（英文人工字幕）' : '字幕模式（英文自动字幕）';
    state.currentSentence = '';
    state.currentOriginal = '';
    translationState = makeTranslationState();
    asr = makeAsrState();
    if (scheduler) {
      scheduler.setActive(false);
      scheduler.setManualOriginal(false);
      scheduler.setMode(MODE.CAPTIONS);
      scheduler.setBaseRate(settings.baseRate);
      scheduler.setPlaybackRate(videoEl ? videoEl.playbackRate : 1);
      scheduler.setAdActive(adActive); // arm the ad guard before any time can reach the scheduler
      const t = mainVideoAnchorTime();
      if (t != null) scheduler.setTime(t);
      scheduler.setPaused(!!(videoEl && videoEl.paused));
      scheduler.loadUnits(units);
      scheduler.setActive(true);
    }
    applyMuteState();
    updateControlButton();
    broadcastState();
  }

  // Resume or (re)start the pipeline according to the current mode. Used when the user
  // switches back from original, turns the master switch on, or retries after an error.
  function activateCurrentPipeline() {
    if (!state.videoId) {
      broadcastState();
      return;
    }
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.manualOriginal = false;
    if (!state.totalEnabled) {
      state.totalEnabled = true;
    }
    if (state.isNonEnglish && !state.forceThisVideo) {
      state.nonEnglish = true;
      state.status = 'idle';
      state.message = '非英文视频';
      updateControlButton();
      broadcastState();
      return;
    }
    state.nonEnglish = false;
    state.status = 'loading';
    state.message = '';
    updateControlButton();
    broadcastState();

    if (state.mode === MODE.CAPTIONS && scheduler && scheduler.units.length) {
      saveEnabledPreference(true);
      translationState = makeTranslationState();
      for (let i = 0; i < scheduler.units.length; i++) {
        const u = scheduler.units[i];
        if (u.translation) {
          u.status = 'ready';
        } else if (u.status !== 'new') {
          u.status = 'new';
        }
      }
      scheduler.setMode(MODE.CAPTIONS);
      resetSchedulerPlaybackState();
      scheduler.setManualOriginal(false);
      if (!scheduler.active) scheduler.setActive(true);
      else scheduler.tick();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (state.mode === MODE.ASR) {
      saveEnabledPreference(true);
      startAsr();
      return;
    }
    if (currentData) {
      runDataAndStart();
      return;
    }
    // Data is still being fetched; when it arrives applyDataAndRun sees totalEnabled=true.
    broadcastState();
  }

  function retryPipeline() {
    if (!state.videoId) return;
    if (!state.totalEnabled) {
      state.totalEnabled = true;
    }
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.manualOriginal = false;
    state.status = 'loading';
    state.message = '';
    updateControlButton();
    broadcastState();
    if (state.mode === MODE.CAPTIONS && scheduler && scheduler.units.length) {
      activateCurrentPipeline();
      return;
    }
    if (state.mode === MODE.ASR) {
      startAsr();
      return;
    }
    if (currentData) {
      runDataAndStart();
      return;
    }
    if (!dataLoaded) runLoadDataAndStart();
  }

  // Handle control-bar button clicks: Chinese dubbing <-> original audio.
  function onControlButtonClick() {
    if (!state.videoId) return;
    if (state.status === 'error') {
      // Error state: first click switches back to original (audio is already restored),
      // clears the blocking error so the popup can offer Retry.
      state.fatal = null;
      state.asrNeedsGesture = false;
      state.manualOriginal = true;
      state.status = 'idle';
      state.message = '已切回原声（可在 popup 重试或再次点击切回中文配音）';
      state.currentSentence = '';
      state.currentOriginal = '';
      if (scheduler) {
        scheduler.setActive(false);
        scheduler.setManualOriginal(true);
      }
      cancelTts('error-original');
      stopAsrCapture();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (!state.totalEnabled || state.nonEnglish) {
      state.totalEnabled = true;
      state.manualOriginal = false;
      state.forceThisVideo = true;
      state.nonEnglish = false;
      activateCurrentPipeline();
      return;
    }
    if (state.manualOriginal) {
      state.manualOriginal = false;
      activateCurrentPipeline();
      return;
    }
    // Active or loading -> manual switch to original. Manual switch is sticky for this video.
    handleSetManualOriginal(true);
  }

  function handleSetManualOriginal(original) {
    const next = !!original;
    if (next) {
      if (state.manualOriginal) return;
      state.manualOriginal = true;
      state.fatal = null;
      state.asrNeedsGesture = false;
      if (scheduler) scheduler.setManualOriginal(true);
      cancelTts('manual-original');
      stopAsrCapture();
      state.status = 'idle';
      state.message = state.nonEnglish ? '非英文视频' : '已切回原声（手动切回后保持原声，点击按钮可切回中文配音）';
      state.currentSentence = '';
      state.currentOriginal = '';
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    if (!state.manualOriginal && state.status !== 'idle' && state.status !== 'error') return;
    state.manualOriginal = false;
    activateCurrentPipeline();
  }

  function handleSetTotalEnabled(enabled) {
    const next = !!enabled;
    if (!next) {
      saveEnabledPreference(false);
      state.totalEnabled = false;
      state.fatal = null;
      state.asrNeedsGesture = false;
      state.manualOriginal = false;
      state.forceThisVideo = false;
      state.hasSpoken = false;
      state.status = 'idle';
      state.message = state.nonEnglish ? '非英文视频' : '';
      state.currentSentence = '';
      state.currentOriginal = '';
      translationState = makeTranslationState();
      if (scheduler) {
        scheduler.setActive(false);
        scheduler.setManualOriginal(false);
        scheduler.setAdActive(false);
        scheduler.setPaused(false);
      }
      cancelTts('total-off');
      stopAsrCapture();
      applyMuteState();
      updateControlButton();
      broadcastState();
      return;
    }
    state.totalEnabled = true;
    activateCurrentPipeline();
  }

  // ---------------------------------------------------------------------------
  // Translation queue (concurrency 2, urgent-current first, prefetch ahead)
  // ---------------------------------------------------------------------------
  function enqueueTranslation(unit, urgent) {
    if (!unit || !state.totalEnabled || state.manualOriginal || state.fatal || state.nonEnglish) return;
    const ts = translationState;
    const idx = unit.index;
    if (unit.translation || unit.status === 'ready' || unit.status === 'failed') return;
    if (ts.inflight.has(idx)) return;
    if (ts.queued.has(idx)) {
      if (urgent) {
        const pos = ts.queue.indexOf(idx);
        if (pos > 0) {
          ts.queue.splice(pos, 1);
          ts.queue.unshift(idx);
        }
      }
      return;
    }
    ts.queued.add(idx);
    if (urgent) ts.queue.unshift(idx);
    else ts.queue.push(idx);
    pumpTranslations(ts, session);
  }

  function pumpTranslations(ts, sid) {
    if (sid !== session || ts !== translationState) return;
    while (ts.activeCount < Y.MAX_TRANSLATION_CONCURRENCY && ts.queue.length) {
      const idx = ts.queue.shift();
      ts.queued.delete(idx);
      const unit = scheduler && scheduler.units[idx];
      if (!unit || unit.status === 'ready' || unit.status === 'failed' || unit.translation) continue;
      unit.status = 'translating';
      ts.inflight.add(idx);
      ts.activeCount += 1;
      (function (unitIndex, unitText) {
        bgSend({
          type: M.TRANSLATE,
          videoId: state.videoId,
          text: unitText,
          title: state.title || '',
          description: state.description || ''
        }).then(function (resp) {
          if (sid !== session || ts !== translationState) return;
          ts.inflight.delete(unitIndex);
          ts.activeCount = Math.max(0, ts.activeCount - 1);
          if (resp && resp.ok && resp.translation) {
            if (scheduler) scheduler.markUnit(unitIndex, 'ready', resp.translation);
            broadcastState();
          } else {
            const err = (resp && resp.error) || { code: 'translate_failed', message: '翻译失败' };
            if (err.code === 'auth') {
              handleAuthFatal(err);
              return;
            }
            recordError(err.code || 'translate_error',
              '第 ' + (unitIndex + 1) + ' 句翻译失败，已跳过：' + (err.message || '未知错误'),
              { status: err.status, detail: err.detail });
            if (scheduler) scheduler.markUnit(unitIndex, 'failed');
          }
          pumpTranslations(ts, sid);
        });
      })(idx, unit.text);
    }
  }

  function handleAuthFatal(error) {
    if (state.fatal && state.fatal.code === 'auth') return;
    setFatalError('auth', (error && error.message) || 'GLM API Key 未填写或无效（401），请在扩展 popup 中填写/检查 Key', {
      status: error && error.status,
      detail: error && error.detail
    });
  }

  // ---------------------------------------------------------------------------
  // ASR fallback (tab capture in offscreen -> GLM-ASR -> same translation/TTS/scheduler)
  // ---------------------------------------------------------------------------
  function shouldAsrBeActive() {
    return !!(videoEl && !videoEl.paused && !videoEl.ended) &&
      state.mode === MODE.ASR &&
      state.totalEnabled &&
      !state.manualOriginal &&
      !state.fatal &&
      !state.nonEnglish &&
      !adActive;
  }

  function sendAsrSetActive(active) {
    if (!asr.captureId) return;
    bgSend({
      type: M.ASR_SET_ACTIVE,
      captureId: asr.captureId,
      active: !!active,
      baseVideoTime: videoEl ? videoEl.currentTime : 0,
      rate: videoEl ? videoEl.playbackRate : 1
    }).then(function () {});
  }

  function syncAsrCaptureWithPlayback() {
    if (!(state.mode === MODE.ASR && asr.started && asr.captureId)) return;
    sendAsrSetActive(shouldAsrBeActive());
  }

  function stopAsrCapture() {
    const had = !!(asr.captureId || asr.started);
    const capId = asr.captureId;
    asr = makeAsrState();
    if (had) bgSend({ type: M.STOP_ASR, captureId: capId }).then(function () {});
  }

  function setAsrListeningMessage() {
    if (state.mode !== MODE.ASR) return;
    if (state.status === 'active') {
      state.message = 'ASR 备用模式';
    } else {
      state.message = 'ASR 备用模式（正在监听音频，等待语音…）';
    }
  }

  function startAsr() {
    if (state.mode !== MODE.ASR) {
      // Fresh entry into ASR mode.
      translationState = makeTranslationState();
      if (scheduler) {
        scheduler.setActive(false);
        scheduler.setManualOriginal(false);
        scheduler.loadUnits([]);
      }
      state.mode = MODE.ASR;
      state.captionKind = null;
      state.status = 'loading';
      state.message = 'ASR 备用模式（正在启动音频捕获…）';
    } else {
      // Restart capture while keeping existing units/scheduler state (ad end, retry, etc.).
      if (state.status !== 'active') state.status = 'loading';
      state.message = 'ASR 备用模式（正在启动音频捕获…）';
    }
    state.fatal = null;
    state.asrNeedsGesture = false;
    state.nonEnglish = false;

    if (scheduler) {
      scheduler.setMode(MODE.ASR);
      scheduler.setBaseRate(settings.baseRate);
      scheduler.setPlaybackRate(videoEl ? videoEl.playbackRate : 1);
      scheduler.setAdActive(adActive); // arm the ad guard before any time can reach the scheduler
      const t = mainVideoAnchorTime();
      if (t != null) scheduler.setTime(t);
      scheduler.setPaused(!!(videoEl && videoEl.paused));
      scheduler.setManualOriginal(false);
      if (!scheduler.active) scheduler.setActive(true);
    }

    if (asr.captureId || asr.started) {
      const oldId = asr.captureId;
      bgSend({ type: M.STOP_ASR, captureId: oldId }).then(function () {});
    }
    const capId = Y.nextLocalId('cap');
    asr = makeAsrState();
    asr.captureId = capId;
    state.asrNeedsGesture = false;
    applyMuteState();
    updateControlButton();
    broadcastState();

    const mySid = session;
    const active = shouldAsrBeActive();
    bgSend({
      type: M.START_ASR,
      captureId: capId,
      baseVideoTime: videoEl ? videoEl.currentTime : 0,
      rate: videoEl ? videoEl.playbackRate : 1,
      active: active
    }).then(function (resp) {
      if (mySid !== session || asr.captureId !== capId) return;
      if (!resp || resp.ok === false) {
        const err = (resp && resp.error) || { code: 'asr_capture_failed', message: '启动 ASR 失败' };
        handleAsrError(err, true, capId);
      } else if (!asr.started) {
        asr.started = true;
        setAsrListeningMessage();
        syncAsrCaptureWithPlayback();
        broadcastState();
      }
    });
  }

  function grantAsrStream(streamId) {
    if (!streamId) return;
    if (!state.totalEnabled || state.manualOriginal) return;
    if (state.mode !== MODE.ASR) state.mode = MODE.ASR;
    state.fatal = null;
    state.asrNeedsGesture = false;
    if (state.status !== 'active') state.status = 'loading';
    state.message = 'ASR 备用模式（正在启动音频捕获…）';
    if (scheduler) {
      scheduler.setMode(MODE.ASR);
      resetSchedulerPlaybackState();
      scheduler.setManualOriginal(false);
      if (!scheduler.active) scheduler.setActive(true);
    }
    if (asr.captureId || asr.started) bgSend({ type: M.STOP_ASR, captureId: asr.captureId }).then(function () {});
    const capId = Y.nextLocalId('cap');
    asr = makeAsrState();
    asr.captureId = capId;
    applyMuteState();
    updateControlButton();
    broadcastState();
    const mySid = session;
    const active = shouldAsrBeActive();
    bgSend({
      type: M.START_ASR_WITH_STREAM,
      streamId: streamId,
      captureId: capId,
      baseVideoTime: videoEl ? videoEl.currentTime : 0,
      rate: videoEl ? videoEl.playbackRate : 1,
      active: active
    }).then(function (resp) {
      if (mySid !== session || asr.captureId !== capId) return;
      if (!resp || resp.ok === false) {
        const err = (resp && resp.error) || { code: 'asr_capture_failed', message: '启动 ASR 失败' };
        handleAsrError(err, true, capId);
      } else if (!asr.started) {
        asr.started = true;
        setAsrListeningMessage();
        syncAsrCaptureWithPlayback();
        broadcastState();
      }
    });
  }

  function handleAsrError(err, fatal, captureId) {
    const e = err || { code: 'asr_error', message: 'ASR 识别失败' };
    if (!asr.captureId) return;
    if (captureId && captureId !== asr.captureId) return;
    const code = e.code || 'asr_error';
    const rawMessage = e.message || '未知错误';
    const sig = code + '|' + rawMessage + '|' + asr.captureId;
    if ((fatal || code === 'auth' || code === 'asr_gesture') && asr.lastErrSig === sig) return;
    if (fatal || code === 'auth' || code === 'asr_gesture') asr.lastErrSig = sig;

    if (code === 'asr_gesture' || /activeTab|invoked|user gesture|NotAllowedError|Permission denied/i.test(rawMessage)) {
      // Chrome requires extension invocation (toolbar icon click) for tabCapture.
      setFatalError('asr_gesture',
        '需要扩展授权才能捕获标签页音频：请点击浏览器工具栏的扩展图标，在 popup 中点击“启用 ASR 备用”',
        { asrGesture: true, detail: rawMessage });
      return;
    }
    if (code === 'auth') {
      setFatalError('auth', rawMessage, { status: e.status });
      return;
    }
    if (fatal) {
      const friendly = code === 'asr_capture_failed'
        ? 'ASR 备用启动失败：' + rawMessage
        : 'ASR 备用失败：' + rawMessage;
      setFatalError(code, friendly, { detail: rawMessage });
      return;
    }
    // Non-fatal per-chunk failure: skip the chunk and keep listening.
    recordError(code, 'ASR 识别失败，已跳过该段：' + rawMessage);
  }

  function handleAsrCaptureStarted(msg) {
    if (!msg || msg.type !== M.ASR_CAPTURE_STARTED) return;
    if (state.mode !== MODE.ASR || !asr.captureId || msg.captureId !== asr.captureId) return;
    if (!asr.started) {
      asr.started = true;
      setAsrListeningMessage();
      updateControlButton();
      broadcastState();
    }
    // Re-sync capture active state with the real playback state / current timestamp.
    syncAsrCaptureWithPlayback();
  }

  function handleAsrResult(msg) {
    if (!msg) return;
    if (state.mode !== MODE.ASR || !asr.captureId || msg.captureId !== asr.captureId || !asr.started) return;
    if (!state.totalEnabled || state.manualOriginal || state.fatal || state.nonEnglish) return;
    if (adActive) return;
    if (videoEl && (videoEl.paused || videoEl.ended)) return;
    const text = Y.normalizeWhitespace(msg.text || '');
    if (!text) return;

    const now = trustedMainTime();
    if (now == null) return; // ad (or ad-tail) clock: the stale chunk must not poison the timeline
    const rate = Math.max(0.25, Number(msg.rate) || 1);
    // Offscreen timestamps are wall-clock ms; scale by playbackRate to get media duration.
    const durationSec = Math.max(0.6, Math.min(30, ((Number(msg.durationMs) || 1000) / 1000) * rate));
    // ASR has inherent latency (chunk + network + translation). Anchor the new unit at "now"
    // so the scheduler's 2s late-start budget is spent on translation, not stale chunk timing.
    let start = Math.max(0, now);
    if (start < asr.lastStart) start = asr.lastStart;
    asr.lastStart = start;
    const end = Math.max(start + 0.2, start + durationSec);

    if (scheduler) {
      scheduler.setTime(now);
      const added = scheduler.appendUnits([{ start: start, end: end, text: text }]);
      if (!added.length) return;
      if (!scheduler.active) scheduler.setActive(true);
      else scheduler.tick();
    }
    broadcastState();
  }

  // ---------------------------------------------------------------------------
  // Ads / player events / navigation
  // ---------------------------------------------------------------------------
  function isAdShowing() {
    const p = document.querySelector('#movie_player') || playerEl;
    if (!p) return false;
    return p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting');
  }

  // The main-video currentTime, but only when the media element is provably on the content
  // source. While an ad is showing (or its source is still loaded right after the ad signal
  // clears) the element's clock belongs to the ad, and feeding it to the scheduler is what
  // permanently desynced dubbing after ads. Returns null when the time is not trustworthy.
  function trustedMainTime() {
    if (!videoEl || adActive) return null;
    const dur = Number(videoEl.duration);
    if (!Number.isFinite(dur) || dur <= 0) return null;
    if (Number.isFinite(contentDuration) && Math.abs(dur - contentDuration) > 0.5) {
      durMismatchTicks += 1;
      if (durMismatchTicks > 16) {
        // No ad signal but the element keeps reporting another duration for seconds:
        // our learned content duration is stale (e.g. loaded mid-ad), re-learn it.
        contentDuration = dur;
        durMismatchTicks = 0;
      }
      return null;
    }
    durMismatchTicks = 0;
    contentDuration = dur;
    return videoEl.currentTime;
  }

  // Best-known main-video time for (re)anchoring the scheduler. Unlike trustedMainTime this
  // falls back to the raw element time when metadata is still loading (duration NaN, so the
  // clock cannot be an ad yet), and returns null only when the element is on an ad source.
  function mainVideoAnchorTime() {
    if (!videoEl) return 0;
    const tt = trustedMainTime();
    if (tt != null) return tt;
    const dur = Number(videoEl.duration);
    if (!Number.isFinite(dur) || dur <= 0) return videoEl.currentTime;
    return null;
  }

  // Fast ad signal: the player toggles `ad-showing`/`ad-interrupting` on #movie_player the
  // moment an ad starts/ends. A class-attribute observer catches the transition immediately,
  // while the 250ms tickLoop poll below stays as the fallback if the observer misses it.
  function ensurePlayerAdObserver() {
    const p = playerEl;
    if (!p) return;
    if (observedAdPlayer === p) return;
    if (!playerAdObserver) {
      playerAdObserver = new MutationObserver(function () {
        const ad = isAdShowing();
        if (ad !== adActive) setAdActive(ad);
      });
    }
    playerAdObserver.disconnect();
    playerAdObserver.observe(p, { attributes: true, attributeFilter: ['class'] });
    observedAdPlayer = p;
  }

  function setAdActive(next) {
    const n = !!next;
    if (n === adActive) {
      state.adActive = n;
      return;
    }
    adActive = n;
    state.adActive = n;
    if (n) {
      if (scheduler) scheduler.setAdActive(true);
      if (state.mode === MODE.ASR) stopAsrCapture();
      applyMuteState(); // temp restore original audio during the ad
      updateControlButton();
      broadcastState();
      return;
    }
    // Ad finished: re-anchor the scheduler to the main-video timeline and reconcile the
    // pause state explicitly (ad playback fires pause/play events we must not trust).
    // If the element is still on the ad source (trustedMainTime null) the scheduler keeps
    // its last trusted time and stays paused; the restore's play/seeked/timeupdate events
    // then re-anchor and resume from the sentence covering the content position.
    if (scheduler) {
      const tt = trustedMainTime();
      scheduler.setAdActive(false, {
        time: tt != null ? tt : undefined,
        paused: !!(videoEl && videoEl.paused)
      });
    }
    applyMuteState();
    if (state.mode === MODE.ASR && state.totalEnabled && !state.manualOriginal && !state.fatal && !state.nonEnglish) {
      startAsr(); // restart capture (auto attempt; may need popup grant again)
    }
    updateControlButton();
    broadcastState();
  }

  function resetSession() {
    session += 1;
    sessionVideoId = null;
    if (scheduler) {
      scheduler.setActive(false); // cancels TTS via onStop
      scheduler.setManualOriginal(false);
      scheduler.setAdActive(false);
      scheduler.setPaused(false);
      scheduler.loadUnits([]);
    }
    if (ttsState.active || ttsState.id != null) {
      ttsState = makeTtsState();
      bgSend({ type: M.TTS_CANCEL }).then(function () {});
    } else {
      ttsState = makeTtsState();
    }
    if (asr.captureId || asr.started) {
      const oldId = asr.captureId;
      bgSend({ type: M.STOP_ASR, captureId: oldId }).then(function () {});
    }
    asr = makeAsrState();
    translationState = makeTranslationState();

    if (videoEl && state.appliedMute) {
      try { videoEl.muted = !!state.userMuted; } catch (e) {}
    }
    const userMuted = state.userMuted;
    state = createInitialState();
    state.userMuted = userMuted;
    adActive = isAdShowing();
    state.adActive = adActive;
    contentDuration = NaN;
    durMismatchTicks = 0;
    currentData = null;
    dataLoaded = false;
    lastButtonSig = '';
    updateControlButton();
  }

  function startNewVideo(vid) {
    resetSession();
    state.videoId = vid;
    sessionVideoId = vid;
    ensureVideoElement();
    state.title = getTitleFallback();
    state.totalEnabled = !!settings.enabledPreference;
    state.status = state.totalEnabled ? 'loading' : 'idle';
    state.forceThisVideo = false;
    updateControlButton();
    broadcastState();
    runLoadDataAndStart();
  }

  function runLoadDataAndStart() {
    const sid = session;
    loadVideoDataAndMaybeStart(sid).catch(function (err) {
      if (sid !== session) return;
      setFatalError('internal', '加载视频字幕流程出错：' + String((err && err.message) || err));
    });
  }

  function runDataAndStart() {
    const sid = session;
    applyDataAndRun(sid).catch(function (err) {
      if (sid !== session) return;
      setFatalError('internal', '处理视频数据出错：' + String((err && err.message) || err));
    });
  }

  function handleUrlNavigation() {
    const vid = getVideoIdFromUrl();
    if (vid === sessionVideoId) {
      ensureVideoElement();
      return;
    }
    if (!vid) {
      if (sessionVideoId || state.videoId) {
        resetSession();
        updateControlButton();
        broadcastState();
      }
      return;
    }
    startNewVideo(vid);
  }

  function attachVideoListeners(v) {
    v.addEventListener('play', function (ev) {
      if (ev.target !== videoEl) return;
      if (scheduler) scheduler.setPaused(false);
      syncAsrCaptureWithPlayback();
      broadcastState();
    });
    v.addEventListener('pause', function (ev) {
      if (ev.target !== videoEl) return;
      if (scheduler) scheduler.setPaused(true);
      syncAsrCaptureWithPlayback();
      broadcastState();
    });
    v.addEventListener('seeking', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt == null) return; // ad-source seeking is not a content seek
      if (scheduler) scheduler.seeked(tt);
      if (state.mode === MODE.ASR) {
        // ASR units are anchored to wall-clock arrival; clear them and restart from the new position.
        if (scheduler) scheduler.loadUnits([]);
        translationState = makeTranslationState();
        asr.lastStart = 0;
        if (asr.started && asr.captureId) sendAsrSetActive(false);
      }
      broadcastState();
    });
    v.addEventListener('seeked', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt == null) return; // ad-source seeking is not a content seek
      if (scheduler) scheduler.seeked(tt);
      syncAsrCaptureWithPlayback();
      broadcastState();
    });
    v.addEventListener('ratechange', function (ev) {
      if (ev.target !== videoEl) return;
      if (scheduler) scheduler.setPlaybackRate(v.playbackRate);
      syncAsrCaptureWithPlayback();
    });
    v.addEventListener('timeupdate', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt != null && scheduler) scheduler.setTime(tt);
    });
    v.addEventListener('ended', function (ev) {
      if (ev.target !== videoEl) return;
      const tt = trustedMainTime();
      if (tt != null && scheduler) scheduler.seeked(v.duration || tt);
      if (state.mode === MODE.ASR && asr.started && asr.captureId) sendAsrSetActive(false);
      broadcastState();
    });
  }

  function ensureVideoElement() {
    const p = document.querySelector('#movie_player') || document.getElementById('movie_player');
    if (p) {
      playerEl = p;
      ensurePlayerAdObserver();
    }
    const v = document.querySelector('#movie_player video.html5-main-video') || document.querySelector('video');
    if (v && v !== videoEl) {
      videoEl = v;
      state.userMuted = !!v.muted;
      state.appliedMute = false;
      attachVideoListeners(v);
    }
  }

  function tickLoop() {
    handleUrlNavigation();
    ensureVideoElement();
    ensureControlButton();
    const ad = isAdShowing();
    if (ad !== adActive) setAdActive(ad);
    if (videoEl && state.videoId && scheduler) {
      const pr = Number(videoEl.playbackRate) || 1;
      if (scheduler.playbackRate !== pr) scheduler.setPlaybackRate(pr);
      if (!state.fatal) {
        const tt = trustedMainTime();
        if (tt != null) scheduler.setTime(tt);
        // Safety net for play/pause events lost to a mid-ad element swap. No-op whenever the
        // scheduler already agrees with the element; the scheduler's own ad guard covers the
        // ad window, where the element's pause state does not belong to the main video.
        scheduler.setPaused(!!videoEl.paused);
      }
    }
    updateControlButton();
  }

  // ---------------------------------------------------------------------------
  // Settings sync
  // ---------------------------------------------------------------------------
  async function refreshSettings() {
    let next;
    try { next = await Y.getSettings(); } catch (e) { return; }
    const prev = Object.assign({}, settings);
    settings = next;
    handleSettingsApplied(prev);
    broadcastState();
  }

  function handleSettingsApplied(prev) {
    if (scheduler) scheduler.setBaseRate(settings.baseRate);
    if (!prev) return;
    const apiChanged = prev.apiKey !== settings.apiKey;
    const asrChanged = prev.asrFallbackEnabled !== settings.asrFallbackEnabled;
    if (apiChanged && settings.apiKey && state.fatal && state.fatal.code === 'auth' &&
      state.totalEnabled && !state.manualOriginal) {
      activateCurrentPipeline();
      return;
    }
    if (asrChanged) {
      if (!settings.asrFallbackEnabled && state.mode === MODE.ASR) {
        stopAsrCapture();
        setUnsupported();
        return;
      }
      if (settings.asrFallbackEnabled && state.fatal && state.fatal.code === 'unsupported' &&
        state.totalEnabled && !state.manualOriginal) {
        activateCurrentPipeline();
        return;
      }
    }
    if (prev.baseRate !== settings.baseRate && scheduler && videoEl) {
      const tt = trustedMainTime();
      if (tt != null) scheduler.setTime(tt);
    }
  }

  // ---------------------------------------------------------------------------
  // Extension message listener (background events + popup commands)
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return false;
    const type = msg.type;

    if (type === M.TTS_EVENT) {
      handleTtsEvent(msg);
      return false;
    }
    if (type === M.ASR_CAPTURE_STARTED) {
      handleAsrCaptureStarted(msg);
      return false;
    }
    if (type === M.ASR_RESULT) {
      handleAsrResult(msg);
      return false;
    }
    if (type === M.ASR_ERROR) {
      handleAsrError(msg.error || { code: 'asr_error', message: 'ASR 识别失败' }, !!msg.fatal, msg.captureId);
      return false;
    }
    if (type === M.GET_STATE) {
      sendResponse(buildPublicState());
      return false;
    }
    if (type === M.SET_TOTAL_ENABLED) {
      handleSetTotalEnabled(!!msg.enabled);
      sendResponse({ ok: true });
      return false;
    }
    if (type === M.SET_MANUAL_ORIGINAL) {
      handleSetManualOriginal(!!msg.original);
      sendResponse({ ok: true });
      return false;
    }
    if (type === M.RETRY) {
      bgSend({ type: M.TTS_RESET_DEGRADED }).then(function () {});
      retryPipeline();
      sendResponse({ ok: true });
      return false;
    }
    if (type === M.SETTINGS_CHANGED) {
      refreshSettings().then(function () { sendResponse({ ok: true }); });
      return true;
    }
    if (type === M.ASR_GRANT_STREAM) {
      grantAsrStream(msg.streamId);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  async function boot() {
    try {
      settings = await Y.getSettings();
    } catch (e) {
      settings = Object.assign({}, Y.DEFAULT_SETTINGS);
    }
    scheduler = new Y.DubScheduler({
      baseRate: settings.baseRate,
      callbacks: {
        onSpeak: handleSchedulerSpeak,
        onStop: handleSchedulerStop,
        onPause: handleSchedulerPause,
        onResume: handleSchedulerResume,
        onTranslateNeeded: handleTranslateNeeded,
        onPrefetch: handlePrefetch
      }
    });
    scheduler.setBaseRate(settings.baseRate);
    Y.onSettingsChanged(function (next, prev) {
      settings = next;
      handleSettingsApplied(prev);
      broadcastState();
    });

    document.addEventListener('yt-navigate-finish', function () { setTimeout(handleUrlNavigation, 0); });
    window.addEventListener('popstate', function () { setTimeout(handleUrlNavigation, 0); });
    document.addEventListener('yt-page-data-updated', function () { setTimeout(handleUrlNavigation, 0); });

    handleUrlNavigation();
    if (!tickTimer) tickTimer = setInterval(tickLoop, 250);
  }

  boot();
})();
