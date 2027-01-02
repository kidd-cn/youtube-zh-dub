/*
 * BYOK natural-TTS providers (MiniMax, 豆包/火山引擎, 智谱 GLM-TTS, Azure Speech, 本地语音克隆).
 * Classic script: attaches to globalThis.YTZH; also exports CommonJS for Node tests.
 *
 * Credentials are read from settings and only sent to the matching provider endpoint.
 * Nothing here logs credentials or writes audio to storage.
 */
(function (root) {
  'use strict';

  const C = root.YTZH && root.YTZH.DEFAULT_SETTINGS
    ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});

  const PRIORITY = ['minimax', 'doubao', 'zhipu', 'azure', 'local'];
  const PROVIDERS = PRIORITY.concat(['browser']);
  const LABELS = {
    auto: '自动（MiniMax → 豆包 → 智谱 → Azure → 本地）',
    minimax: 'MiniMax',
    doubao: '豆包（火山引擎语音合成）',
    zhipu: '智谱 GLM-TTS',
    azure: 'Azure Speech',
    local: '本地引擎（我的声音）',
    browser: '浏览器内置语音'
  };
  const DEFAULT_VOICES = {
    minimax: 'Chinese (Mandarin)_Sweet_Lady',
    doubao: 'zh_female_tianmeitaozi_mars_bigtts',
    zhipu: 'tongtong',
    azure: 'zh-CN-XiaoxiaoNeural',
    local: 'my-voice'
  };
  const DEFAULT_FIRST_AUDIO_TIMEOUT_MS = 3000;
  const LOCAL_TIMEOUT_STREAK_LIMIT = 3; // 连续超时熔断阈值：N 次非粘性超时后置粘性降级
  const LOCAL_MAX_PLAYBACK_RATE = 2.5; // 本地音频可用窗口补偿的播放变速上限（preservesPitch；截断比略快更伤体验）
  const VOICES_TIMEOUT_MS = 6000;
  // 本地语音克隆引擎（v1 仅 macOS AS）：地址仅允许本机回环；参考音频时长 3–15 秒，
  // base64 字符数上限 2,800,000（超出置空，防止存储无限膨胀）。
  const LOCAL_ENDPOINT_PATTERN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/;
  const LOCAL_REF_AUDIO_MAX_CHARS = 2800000;
  const LOCAL_REF_AUDIO_MIN_SEC = 3;
  const LOCAL_REF_AUDIO_MAX_SEC = 15;
  // 本地克隆合成的伸缩超时：按句长 300ms/字 + 1000ms 兜底，下限 3s、上限 15s。
  const LOCAL_SYNTH_MS_PER_CHAR = 300;
  const LOCAL_SYNTH_MIN_MS = 3000;
  const LOCAL_SYNTH_MAX_MS = 15000;
  const LOCAL_SYNTH_BASE_MS = 1000;

  function v(name, displayName, group, extra) {
    return Object.assign({ name: name, displayName: displayName, group: group }, extra || {});
  }

  // Curated official Chinese voices for providers without a public voice-list API,
  // and offline fallbacks when a live voice list cannot be fetched.
  const STATIC_VOICES = {
    minimax: [
      v('Chinese (Mandarin)_Sweet_Lady', '甜美女士', '普通话', { default: true }),
      v('Chinese (Mandarin)_News_Anchor', '新闻主播', '普通话'),
      v('Chinese (Mandarin)_Warm_Girl', '温暖女孩', '普通话'),
      v('Chinese (Mandarin)_Gentleman', '绅士', '普通话'),
      v('Chinese (Mandarin)_IntellectualGirl', '知性女孩', '普通话'),
      v('Chinese (Mandarin)_Cute_Spirit', '灵动少女', '普通话'),
      v('Chinese (Mandarin)_Wise_Women', '知性女士', '普通话'),
      v('Chinese (Mandarin)_Lyrical_Voice', '抒情女声', '普通话'),
      v('Chinese (Mandarin)_Male_Announcer', '男播音员', '普通话')
    ],
    // Volcengine V1 HTTP (/api/v1/tts) compatible Chinese voices from the official list.
    // Avoid 2.0 *_uranus_bigtts voices which V1 HTTP does not accept.
    doubao: [
      v('zh_female_tianmeitaozi_mars_bigtts', '甜美桃子', '普通话 · 女声', { default: true }),
      v('zh_female_qingxinnvsheng_mars_bigtts', '清新女声', '普通话 · 女声'),
      v('zh_female_shuangkuaisisi_moon_bigtts', '爽快思思', '普通话 · 女声'),
      v('zh_female_wanqudashu_moon_bigtts', '湾趣女声', '普通话 · 女声')
    ],
    // GLM-TTS official voice enum.
    zhipu: [
      v('tongtong', '彤彤', '官方中文音色', { default: true }),
      v('chuichui', '锤锤', '官方中文音色'),
      v('xiaochen', '小陈', '官方中文音色'),
      v('jam', 'Jam', '官方中文音色'),
      v('kazi', '卡兹', '官方中文音色'),
      v('douji', '豆汁', '官方中文音色'),
      v('luodo', '罗德', '官方中文音色')
    ],
    azure: [
      v('zh-CN-XiaoxiaoNeural', '晓晓', '普通话（中国大陆）', { locale: 'zh-CN', default: true }),
      v('zh-CN-YunxiNeural', '云希', '普通话（中国大陆）', { locale: 'zh-CN' }),
      v('zh-CN-YunjianNeural', '云健', '普通话（中国大陆）', { locale: 'zh-CN' }),
      v('zh-CN-XiaoyiNeural', '晓伊', '普通话（中国大陆）', { locale: 'zh-CN' }),
      v('zh-CN-liaoning-XiaobeiNeural', '晓北', '普通话（中国大陆）', { locale: 'zh-CN-liaoning' }),
      v('zh-CN-shaanxi-XiaoniNeural', '晓妮', '普通话（中国大陆）', { locale: 'zh-CN-shaanxi' }),
      v('zh-TW-HsiaoChenNeural', '晓臻', '中文（台湾）', { locale: 'zh-TW' }),
      v('zh-TW-YunJheNeural', '云哲', '中文（台湾）', { locale: 'zh-TW' }),
      v('zh-HK-HiuGaaiNeural', '晓佳', '粤语（香港）', { locale: 'zh-HK' }),
      v('zh-HK-WanLungNeural', '云龙', '粤语（香港）', { locale: 'zh-HK' })
    ],
    // 本地语音克隆：音色由用户录制的参考音频决定，注册面仅暴露唯一克隆音色。
    local: [
      v('my-voice', '我的声音（克隆）', '本地引擎', { default: true })
    ]
  };

  function trimString(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function validAzureRegion(value) {
    return /^[a-z0-9]+$/.test(String(value || ''));
  }

  function sanitizeRegion(value) {
    const region = trimString(value).toLowerCase();
    return validAzureRegion(region) ? region : '';
  }

  function defaultLocalEndpoint() {
    return (C.DEFAULT_SETTINGS && C.DEFAULT_SETTINGS.localEndpoint) || 'http://127.0.0.1:8377';
  }

  function sanitizeLocalEndpoint(value) {
    const endpoint = trimString(value);
    return LOCAL_ENDPOINT_PATTERN.test(endpoint) ? endpoint.replace(/\/$/, '') : defaultLocalEndpoint();
  }

  // 校验本地克隆参考音频：时长 3–15 秒、base64 字符数 ≤ 2,800,000；返回 { ok, message }。
  function validateLocalRefAudio(durationSec, base64Chars) {
    const duration = Number(durationSec);
    if (!Number.isFinite(duration) || duration < LOCAL_REF_AUDIO_MIN_SEC || duration > LOCAL_REF_AUDIO_MAX_SEC) {
      return { ok: false, message: '参考音频时长需在 3 到 15 秒之间' };
    }
    const chars = Number(base64Chars);
    if (!Number.isFinite(chars) || chars < 0 || chars > LOCAL_REF_AUDIO_MAX_CHARS) {
      return { ok: false, message: '参考音频过大（base64 需不超过 2,800,000 字符），请重新录制更短的音频' };
    }
    return { ok: true, message: '' };
  }

  function clampRate(rate) {
    const n = Number(rate) || 1;
    const min = C.MIN_RATE || 0.5;
    const max = C.MAX_RATE || 1.3;
    return Math.max(min, Math.min(max, n));
  }

  function normalizeTtsSettings(input) {
    const defaults = Object.assign({}, C.DEFAULT_SETTINGS || {});
    const src = input && typeof input === 'object' ? input : {};
    const out = Object.assign({}, defaults, src);
    [
      'apiKey', 'ttsProvider', 'voiceName',
      'minimaxApiKey', 'minimaxGroupId', 'minimaxVoiceName',
      'doubaoAppId', 'doubaoAccessToken', 'doubaoCluster', 'doubaoVoiceName',
      'zhipuApiKey', 'zhipuVoiceName',
      'azureSpeechKey', 'azureRegion', 'azureVoiceName',
      'localEndpoint', 'localRefAudio', 'localRefText', 'localVoiceName'
    ].forEach(function (key) {
      if (typeof defaults[key] === 'string' || typeof src[key] === 'string') {
        out[key] = trimString(src[key] !== undefined ? src[key] : defaults[key]);
      }
    });
    out.ttsProvider = (out.ttsProvider === 'auto' || PROVIDERS.indexOf(out.ttsProvider) >= 0) ? out.ttsProvider : 'auto';
    out.blogMode = !!src.blogMode;
    out.dubMode = ['sentence', 'paragraph', 'simultaneous'].indexOf(src.dubMode) >= 0 ? src.dubMode : 'sentence';
    out.azureRegion = sanitizeRegion(out.azureRegion);
    out.localEndpoint = sanitizeLocalEndpoint(out.localEndpoint);
    if (out.localRefAudio.length > LOCAL_REF_AUDIO_MAX_CHARS) out.localRefAudio = '';
    if (!out.doubaoCluster) out.doubaoCluster = 'volcano_tts';
    if (!out.minimaxVoiceName) out.minimaxVoiceName = DEFAULT_VOICES.minimax;
    if (!out.doubaoVoiceName) out.doubaoVoiceName = DEFAULT_VOICES.doubao;
    if (!out.zhipuVoiceName) out.zhipuVoiceName = DEFAULT_VOICES.zhipu;
    if (!out.azureVoiceName) out.azureVoiceName = DEFAULT_VOICES.azure;
    if (!out.localVoiceName) out.localVoiceName = DEFAULT_VOICES.local;
    if (!(Number(out.baseRate) > 0)) out.baseRate = 1;
    return out;
  }

  function validateProviderCredentials(provider, settings) {
    const s = settings || {};
    if (provider === 'browser') return { ok: true };
    if (provider === 'minimax') {
      if (!trimString(s.minimaxApiKey)) return { ok: false, code: 'missing_credentials', message: '请填写 MiniMax API Key' };
      if (!trimString(s.minimaxGroupId)) return { ok: false, code: 'missing_credentials', message: '请填写 MiniMax Group ID' };
      return { ok: true };
    }
    if (provider === 'doubao') {
      if (!trimString(s.doubaoAppId)) return { ok: false, code: 'missing_credentials', message: '请填写豆包（火山引擎）AppID' };
      if (!trimString(s.doubaoAccessToken)) return { ok: false, code: 'missing_credentials', message: '请填写豆包（火山引擎）Access Token' };
      if (trimString(s.doubaoCluster || 'volcano_tts') && !/^[a-zA-Z0-9_\-]+$/.test(trimString(s.doubaoCluster || 'volcano_tts'))) {
        return { ok: false, code: 'invalid_config', message: '豆包 Cluster 只能包含字母、数字、下划线和连字符' };
      }
      return { ok: true };
    }
    if (provider === 'zhipu') {
      if (!trimString(s.zhipuApiKey) && !trimString(s.apiKey)) {
        return { ok: false, code: 'missing_credentials', message: '请填写智谱 API Key（可复用 GLM API Key）' };
      }
      return { ok: true };
    }
    if (provider === 'azure') {
      if (!trimString(s.azureSpeechKey)) return { ok: false, code: 'missing_credentials', message: '请填写 Azure Speech Subscription Key' };
      const region = trimString(s.azureRegion).toLowerCase();
      if (!region) return { ok: false, code: 'missing_credentials', message: '请填写 Azure Region（例如 eastasia）' };
      if (!validAzureRegion(region)) return { ok: false, code: 'invalid_config', message: 'Azure Region 只能包含小写字母和数字，例如 eastasia' };
      return { ok: true };
    }
    if (provider === 'local') {
      if (!trimString(s.localRefAudio) || !trimString(s.localRefText)) {
        return { ok: false, code: 'missing_credentials', message: '请先录制参考音频并填写参考文本' };
      }
      // 空地址按默认回环地址处理（与 doubaoCluster 空值回退一致）。
      const endpoint = trimString(s.localEndpoint) || defaultLocalEndpoint();
      if (!LOCAL_ENDPOINT_PATTERN.test(endpoint)) {
        return { ok: false, code: 'invalid_config', message: '本地引擎地址仅支持 http(s)://127.0.0.1 或 localhost' };
      }
      return { ok: true };
    }
    return { ok: false, code: 'unknown_provider', message: '未知的语音服务：' + provider };
  }

  function isProviderConfigured(provider, settings) {
    return validateProviderCredentials(provider, settings).ok;
  }

  function configuredProviders(settings) {
    return PRIORITY.filter(function (p) { return isProviderConfigured(p, settings); });
  }

  // Resolve the active natural provider:
  // - manual browser -> browser
  // - manual provider -> that provider only if configured, else browser
  // - auto -> first configured provider in priority order, else browser
  function selectTtsProvider(settings) {
    const s = settings && typeof settings === 'object' ? settings : {};
    const mode = s.ttsProvider || 'auto';
    if (mode === 'browser') return 'browser';
    if (PRIORITY.indexOf(mode) >= 0) return isProviderConfigured(mode, s) ? mode : 'browser';
    for (let i = 0; i < PRIORITY.length; i++) {
      if (isProviderConfigured(PRIORITY[i], s)) return PRIORITY[i];
    }
    return 'browser';
  }

  function getDefaultTtsVoice(provider) {
    return DEFAULT_VOICES[provider] || '';
  }

  function voiceFor(provider, settings, override) {
    if (override) return override;
    const s = settings || {};
    const key = provider + 'VoiceName';
    return trimString(s[key]) || getDefaultTtsVoice(provider);
  }

  function getProviderStaticVoices(provider) {
    const list = STATIC_VOICES[provider] || [];
    return list.map(function (item) { return Object.assign({}, item); });
  }

  function ttsError(code, message, extra) {
    const err = new Error(message);
    err.code = code;
    if (extra) Object.assign(err, extra);
    return err;
  }

  function createDeadline(ms, label, providerId, externalSignal) {
    let timer = null;
    let timedOut = false;
    let cancelled = false;
    const timeoutMs = Math.max(1, Number(ms) || DEFAULT_FIRST_AUDIO_TIMEOUT_MS);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let rejectTimeout;
    let onExternalAbort = null;
    const timeoutPromise = new Promise(function (_, reject) {
      rejectTimeout = reject;
      function cancel() {
        if (timedOut || cancelled) return;
        cancelled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (controller) { try { controller.abort(); } catch (e) {} }
        reject(ttsError('cancelled', (label || '语音服务') + ' 请求已取消', { provider: providerId || label }));
      }
      if (externalSignal) {
        if (externalSignal.aborted) {
          cancel();
          return;
        }
        onExternalAbort = cancel;
        try { externalSignal.addEventListener('abort', onExternalAbort, { once: true }); } catch (e) {}
      }
      timer = setTimeout(function () {
        if (timedOut || cancelled) return;
        timedOut = true;
        if (controller) { try { controller.abort(); } catch (e) {} }
        reject(ttsError('timeout', (label || '语音服务') + ' 请求超时（>' + Math.round(timeoutMs / 1000) + ' 秒）', { provider: providerId || label }));
      }, timeoutMs);
    });
    return {
      signal: controller ? controller.signal : undefined,
      timedOut: function () { return timedOut; },
      cancelled: function () { return cancelled || !!(externalSignal && externalSignal.aborted); },
      run: function (task) {
        return Promise.race([Promise.resolve().then(task), timeoutPromise]);
      },
      clear: function () {
        if (timer) { clearTimeout(timer); timer = null; }
        if (externalSignal && onExternalAbort) {
          try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (e) {}
          onExternalAbort = null;
        }
      }
    };
  }

  // 本地克隆合成的伸缩超时（纯函数，供 TTSManager 与测试共用）：
  // min(maxMs, max(minMs, msPerChar * 字数 + 基础开销 1000ms))。
  function localSynthTimeoutMsFor(text, opts) {
    const o = opts || {};
    const msPerChar = Number(o.msPerChar) > 0 ? Number(o.msPerChar) : LOCAL_SYNTH_MS_PER_CHAR;
    const minMs = Number(o.minMs) > 0 ? Number(o.minMs) : LOCAL_SYNTH_MIN_MS;
    const maxMs = Number(o.maxMs) > 0 ? Number(o.maxMs) : LOCAL_SYNTH_MAX_MS;
    const chars = String(text || '').length;
    return Math.min(maxMs, Math.max(minMs, msPerChar * chars + LOCAL_SYNTH_BASE_MS));
  }

  function wrapFetchError(err, providerId, label, deadline) {
    if (err && (err.code === 'timeout' || err.code === 'busy' || err.code === 'http' || err.code === 'protocol' || err.code === 'config' || err.code === 'unknown_provider' || err.code === 'cancelled')) return err;
    if (deadline && deadline.cancelled && deadline.cancelled()) {
      return ttsError('cancelled', label + ' 请求已取消', { provider: providerId });
    }
    if (deadline && deadline.timedOut()) {
      return ttsError('timeout', label + ' 请求超时（>' + Math.round((C.AZURE_TTS && C.AZURE_TTS.FIRST_AUDIO_TIMEOUT_MS || DEFAULT_FIRST_AUDIO_TIMEOUT_MS) / 1000) + ' 秒）', { provider: providerId });
    }
    if (err && (err.name === 'AbortError' || /aborted/i.test(String(err.message || '')))) {
      return ttsError('timeout', label + ' 请求超时或已取消', { provider: providerId });
    }
    return ttsError('network', label + ' 网络请求失败：' + String((err && err.message) || err), { provider: providerId, detail: String((err && err.message) || err) });
  }

  async function readErrorBody(response) {
    try {
      if (response && typeof response.text === 'function') {
        const text = await response.text();
        return String(text || '').slice(0, 300);
      }
      if (response && typeof response.json === 'function') {
        const json = await response.json();
        return JSON.stringify(json).slice(0, 300);
      }
    } catch (e) { /* best effort */ }
    return '';
  }

  function bytesToBlob(bytes, type) {
    return new Blob([bytes], { type: type || 'audio/mpeg' });
  }

  function base64ToBlob(value, type) {
    const clean = String(value || '').replace(/\s+/g, '');
    if (!clean || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
      throw ttsError('protocol', '语音服务返回了无效的 Base64 音频');
    }
    let bytes;
    if (typeof atob === 'function') {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(clean, 'base64'));
    } else {
      throw ttsError('protocol', '当前环境不支持 Base64 解码');
    }
    return bytesToBlob(bytes, type || 'audio/mpeg');
  }

  function hexToBlob(value, type) {
    const clean = String(value || '').replace(/\s+/g, '');
    if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
      throw ttsError('protocol', 'MiniMax 返回了无效的十六进制音频');
    }
    const bytes = new Uint8Array(clean.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return bytesToBlob(bytes, type || 'audio/mpeg');
  }

  function escapeXml(value) {
    return String(value || '').replace(/[<>&'"]/g, function (ch) {
      return ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[ch];
    });
  }

  function azureSsml(text, voice, rate) {
    const percent = Math.round((clampRate(rate) - 1) * 100);
    return '<speak version="1.0" xml:lang="zh-CN"><voice name="' + escapeXml(voice) + '">' +
      '<prosody rate="' + percent + '%">' + escapeXml(text) + '</prosody></voice></speak>';
  }

  function randomRequestId() {
    try {
      if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    } catch (e) {}
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'ytzh-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }

  function defaultFetch() {
    if (typeof root.fetch === 'function') return root.fetch.bind(root);
    if (typeof fetch === 'function') return fetch;
    return null;
  }

  async function responseJson(response, label) {
    if (!response || typeof response.json !== 'function') {
      throw ttsError('protocol', label + ' 返回了无法解析的响应');
    }
    try {
      return await response.json();
    } catch (e) {
      throw ttsError('protocol', label + ' 返回了无效的 JSON');
    }
  }

  async function responseBlob(response, label, fallbackType) {
    if (response && typeof response.blob === 'function') {
      const blob = await response.blob();
      if (blob && blob.size > 0) return blob;
      throw ttsError('protocol', label + ' 返回了空音频');
    }
    if (response && typeof response.arrayBuffer === 'function') {
      const buffer = await response.arrayBuffer();
      if (buffer && buffer.byteLength > 0) return new Blob([buffer], { type: fallbackType || 'audio/mpeg' });
      throw ttsError('protocol', label + ' 返回了空音频');
    }
    throw ttsError('protocol', label + ' 返回了无法读取的音频');
  }

  async function synthesizeMiniMax(settings, payload, deadline, fetchFn) {
    const s = normalizeTtsSettings(settings);
    const validation = validateProviderCredentials('minimax', s);
    if (!validation.ok) throw ttsError('config', validation.message, { provider: 'minimax' });
    const voice = voiceFor('minimax', s, payload.voiceName);
    const rate = clampRate(payload.rate);
    const url = 'https://api.minimax.io/v1/t2a_v2' + (s.minimaxGroupId ? '?GroupId=' + encodeURIComponent(s.minimaxGroupId) : '');
    const body = {
      model: 'speech-2.6-hd',
      text: String(payload.text || ''),
      stream: false,
      language_boost: 'Chinese',
      voice_setting: { voice_id: voice, speed: rate, vol: 1, pitch: 0 },
      audio_setting: { format: 'mp3', sample_rate: 24000, bitrate: 128000, channel: 1 }
    };
    const r = await fetchFn(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + s.minimaxApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: deadline.signal
    });
    if (!r || !r.ok) {
      const detail = await readErrorBody(r);
      let parsed = null;
      try { parsed = detail ? JSON.parse(detail) : null; } catch (e) {}
      const msg = (parsed && parsed.base_resp && parsed.base_resp.status_msg) || detail;
      throw ttsError('http', 'MiniMax HTTP ' + ((r && r.status) || '错误') + (msg ? '：' + msg : ''), { provider: 'minimax', status: (r && r.status) || 0, detail: detail });
    }
    const json = await responseJson(r, 'MiniMax');
    const base = json && json.base_resp;
    if (base && base.status_code != null && Number(base.status_code) !== 0) {
      throw ttsError('protocol', 'MiniMax TTS 失败：' + (base.status_msg || ('status ' + base.status_code)), { provider: 'minimax', providerCode: base.status_code });
    }
    const audio = json && json.data && json.data.audio;
    if (!audio) throw ttsError('protocol', 'MiniMax 响应缺少 data.audio', { provider: 'minimax' });
    return hexToBlob(audio, 'audio/mpeg');
  }

  async function synthesizeDoubao(settings, payload, deadline, fetchFn) {
    const s = normalizeTtsSettings(settings);
    const validation = validateProviderCredentials('doubao', s);
    if (!validation.ok) throw ttsError('config', validation.message, { provider: 'doubao' });
    const voice = voiceFor('doubao', s, payload.voiceName);
    const rate = clampRate(payload.rate);
    const url = 'https://openspeech.bytedance.com/api/v1/tts';
    const body = {
      app: {
        appid: s.doubaoAppId,
        token: s.doubaoAccessToken,
        cluster: s.doubaoCluster || 'volcano_tts'
      },
      user: { uid: 'ytzh-extension' },
      audio: { voice_type: voice, encoding: 'mp3', speed_ratio: rate },
      request: { reqid: randomRequestId(), text: String(payload.text || ''), operation: 'query' }
    };
    const r = await fetchFn(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer;' + s.doubaoAccessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: deadline.signal
    });
    if (!r || !r.ok) {
      const detail = await readErrorBody(r);
      throw ttsError('http', '豆包 TTS HTTP ' + ((r && r.status) || '错误') + (detail ? '：' + detail : ''), { provider: 'doubao', status: (r && r.status) || 0, detail: detail });
    }
    const json = await responseJson(r, '豆包 TTS');
    if (!json || Number(json.code) !== 3000) {
      const code = json && json.code != null ? json.code : '未知';
      const msg = (json && json.message) || '响应异常';
      throw ttsError('protocol', '豆包 TTS 失败（code=' + code + '）：' + msg, { provider: 'doubao', providerCode: code });
    }
    if (!json.data) throw ttsError('protocol', '豆包 TTS 响应缺少音频数据', { provider: 'doubao' });
    return base64ToBlob(json.data, 'audio/mpeg');
  }

  async function synthesizeZhipu(settings, payload, deadline, fetchFn) {
    const s = normalizeTtsSettings(settings);
    const validation = validateProviderCredentials('zhipu', s);
    if (!validation.ok) throw ttsError('config', validation.message, { provider: 'zhipu' });
    const voice = voiceFor('zhipu', s, payload.voiceName);
    const rate = clampRate(payload.rate);
    const url = 'https://open.bigmodel.cn/api/paas/v4/audio/speech';
    const body = {
      model: 'glm-tts',
      input: String(payload.text || ''),
      voice: voice,
      response_format: 'wav',
      speed: rate
    };
    const r = await fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + (s.zhipuApiKey || s.apiKey),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: deadline.signal
    });
    if (!r || !r.ok) {
      const detail = await readErrorBody(r);
      throw ttsError('http', '智谱 TTS HTTP ' + ((r && r.status) || '错误') + (detail ? '：' + detail : ''), { provider: 'zhipu', status: (r && r.status) || 0, detail: detail });
    }
    return responseBlob(r, '智谱 TTS', 'audio/wav');
  }

  async function synthesizeAzure(settings, payload, deadline, fetchFn) {
    const s = normalizeTtsSettings(settings);
    const validation = validateProviderCredentials('azure', s);
    if (!validation.ok) throw ttsError('config', validation.message, { provider: 'azure' });
    const voice = voiceFor('azure', s, payload.voiceName);
    const rate = clampRate(payload.rate);
    const url = 'https://' + s.azureRegion + '.tts.speech.microsoft.com/cognitiveservices/v1';
    const outputFormat = (C.AZURE_TTS && C.AZURE_TTS.OUTPUT_FORMAT) || 'audio-24khz-48kbitrate-mono-mp3';
    const r = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': s.azureSpeechKey,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': outputFormat
      },
      body: azureSsml(payload.text, voice, rate),
      signal: deadline.signal
    });
    if (!r || !r.ok) {
      const detail = await readErrorBody(r);
      throw ttsError('http', 'Azure TTS HTTP ' + ((r && r.status) || '错误') + (detail ? '：' + detail : ''), { provider: 'azure', status: (r && r.status) || 0, detail: detail });
    }
    return responseBlob(r, 'Azure TTS', 'audio/mpeg');
  }

  // 本地语音克隆引擎：回环 HTTP 服务，参考音频（base64 或 /ref 返回的 hash 引用）
  // + 参考文本驱动克隆音色。无鉴权头（本机服务），模型无语速参数，rate 不进请求体。
  async function synthesizeLocal(settings, payload, deadline, fetchFn) {
    const s = normalizeTtsSettings(settings);
    const validation = validateProviderCredentials('local', s);
    if (!validation.ok) throw ttsError('config', validation.message, { provider: 'local' });
    const endpoint = trimString(s.localEndpoint) || defaultLocalEndpoint();
    const url = endpoint + '/tts';
    const text = String(payload.text || '');
    const inlineBody = { text: text, language: 'zh', ref_audio_b64: s.localRefAudio, ref_text: s.localRefText };
    let body = s.localRefId
      ? { text: text, language: 'zh', ref_id: s.localRefId, ref_text: s.localRefText }
      : inlineBody;
    // ref_id 引用服务端内存 LRU（重启即清空）。首次 400「不存在或已过期」时用存储的
    // base64 重传 /ref 换新引用并重试一次；/ref 不可用（旧服务）则退回内联 base64。
    for (let attempt = 1; ; attempt++) {
      const r = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: deadline.signal
      });
      if (r && r.status === 503) {
        // 服务端有界排队已满：忙时快速拒绝。busy 类：非粘性（本句回浏览器、下一句重试），
        // 但不计入连续超时熔断——忙不是坏，本地引擎忙时有机会就出声。
        throw ttsError('busy', '本地引擎忙，本句跳过', { provider: 'local', status: 503 });
      }
      const detail = !r || !r.ok ? await readErrorBody(r) : '';
      const isExpiredRef = r && r.status === 400 && attempt === 1 && !!body.ref_id && !!s.localRefAudio &&
        /不存在或已过期/.test(detail);
      if (isExpiredRef) {
        const up = await fetchFn(endpoint + '/ref', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ref_audio_b64: s.localRefAudio }),
          signal: deadline.signal
        });
        let newId = '';
        if (up && up.ok) {
          try {
            const j = await up.json();
            newId = j && typeof j.ref_id === 'string' ? j.ref_id : '';
          } catch (e) { /* 响应异常：退回内联 base64 */ }
        }
        body = newId
          ? { text: text, language: 'zh', ref_id: newId, ref_text: s.localRefText }
          : inlineBody;
        continue;
      }
      if (!r || !r.ok) {
        throw ttsError('http', '本地引擎 HTTP ' + ((r && r.status) || '错误') + (detail ? '：' + detail : ''), { provider: 'local', status: (r && r.status) || 0, detail: detail });
      }
      return responseBlob(r, '本地引擎', 'audio/wav');
    }
  }

  async function synthesizeNaturalTts(provider, settings, payload, options) {
    const o = options || {};
    const fetchFn = o.fetchFn || defaultFetch();
    if (!fetchFn) throw ttsError('config', '当前环境不支持网络请求');
    if (PRIORITY.indexOf(provider) < 0) throw ttsError('unknown_provider', '不支持的语音服务：' + provider);
    const p = payload || {};
    const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULT_FIRST_AUDIO_TIMEOUT_MS;
    const label = LABELS[provider] || provider;
    const deadline = createDeadline(timeoutMs, label, provider, o.signal || null);
    try {
      return await deadline.run(function () {
        if (provider === 'minimax') return synthesizeMiniMax(settings, p, deadline, fetchFn);
        if (provider === 'doubao') return synthesizeDoubao(settings, p, deadline, fetchFn);
        if (provider === 'zhipu') return synthesizeZhipu(settings, p, deadline, fetchFn);
        if (provider === 'local') return synthesizeLocal(settings, p, deadline, fetchFn);
        return synthesizeAzure(settings, p, deadline, fetchFn);
      });
    } catch (err) {
      throw wrapFetchError(err, provider, label, deadline);
    } finally {
      deadline.clear();
    }
  }

  function normalizeDynamicMiniMaxVoices(json) {
    const raw = [];
    function collect(list) {
      if (Array.isArray(list)) {
        for (let i = 0; i < list.length; i++) raw.push(list[i]);
      }
    }
    if (json && typeof json === 'object') {
      collect(json.system_voice);
      collect(json.voice_list);
      collect(json.voices);
      if (json.data && typeof json.data === 'object') {
        collect(json.data.system_voice);
        collect(json.data.voice_list);
        collect(json.data.voices);
      }
    }
    const out = [];
    const seen = new Set();
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (!item || typeof item !== 'object') continue;
      const name = trimString(item.voice_id || item.voiceId || item.id || item.name);
      if (!name || seen.has(name)) continue;
      const displayName = trimString(item.voice_name || item.name || item.displayName) || name;
      const description = trimString(item.description || item.desc || item.voice_desc);
      const language = trimString(item.language || item.lang || item.locale);
      const haystack = [name, displayName, description, language, item.voice_type || ''].join(' ');
      if (!/chinese|mandarin|cantonese|zh|中文|普通话|粤语|粤語/i.test(haystack)) continue;
      seen.add(name);
      const group = /cantonese|粤|粵/i.test(haystack) ? '粤语' : /taiwan|台湾|臺灣/i.test(haystack) ? '中文（台湾）' : '普通话';
      out.push({
        name: name,
        displayName: displayName,
        group: group,
        description: description,
        default: name === DEFAULT_VOICES.minimax || (!out.some(function (x) { return x.default; }) && out.length === 0)
      });
    }
    if (out.length && !out.some(function (x) { return x.default; })) out[0].default = true;
    return out;
  }

  function normalizeAzureVoices(json) {
    if (!Array.isArray(json)) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < json.length; i++) {
      const item = json[i];
      if (!item || typeof item !== 'object') continue;
      const locale = trimString(item.Locale || item.locale);
      if (!/^zh-(CN(?:-|$)|HK$|TW$)/i.test(locale)) continue;
      const name = trimString(item.ShortName || item.name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const group = /^zh-CN/i.test(locale) ? '普通话（中国大陆）' : /^zh-HK/i.test(locale) ? '粤语（香港）' : '中文（台湾）';
      out.push({
        name: name,
        displayName: trimString(item.LocalName || item.DisplayName || item.FriendlyName) || name,
        group: group,
        locale: locale,
        gender: trimString(item.Gender),
        default: name === DEFAULT_VOICES.azure
      });
    }
    out.sort(function (a, b) {
      return (Number(b.default) - Number(a.default)) || a.group.localeCompare(b.group) || a.name.localeCompare(b.name);
    });
    return out;
  }

  async function getProviderVoices(provider, settings, options) {
    const o = options || {};
    if (PRIORITY.indexOf(provider) < 0) {
      return { ok: false, provider: provider, voices: [], source: 'static', error: '未知的语音服务：' + provider };
    }
    const staticVoices = getProviderStaticVoices(provider);
    const s = normalizeTtsSettings(settings || {});
    const fetchFn = o.fetchFn || defaultFetch();
    const validation = validateProviderCredentials(provider, s);
    if (!validation.ok) {
      return { ok: true, provider: provider, voices: staticVoices, source: 'fallback', error: validation.message };
    }
    if (provider === 'doubao' || provider === 'zhipu' || provider === 'local') {
      return { ok: true, provider: provider, voices: staticVoices, source: 'static', fetchedAt: Date.now() };
    }
    if (!fetchFn) {
      return { ok: true, provider: provider, voices: staticVoices, source: 'fallback', error: '当前环境不支持网络请求' };
    }
    const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : VOICES_TIMEOUT_MS;
    const deadline = createDeadline(timeoutMs, LABELS[provider] || provider, provider);
    try {
      let voices;
      if (provider === 'minimax') {
        const url = 'https://api.minimax.io/v1/get_voice' + (s.minimaxGroupId ? '?GroupId=' + encodeURIComponent(s.minimaxGroupId) : '');
        const r = await deadline.run(function () {
          return fetchFn(url, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + s.minimaxApiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ voice_type: 'system' }),
            signal: deadline.signal
          });
        });
        if (!r || !r.ok) throw ttsError('http', 'MiniMax 音色列表 HTTP ' + ((r && r.status) || '错误'), { provider: 'minimax', status: (r && r.status) || 0 });
        const json = await deadline.run(function () { return responseJson(r, 'MiniMax 音色列表'); });
        voices = normalizeDynamicMiniMaxVoices(json);
        if (!voices.length) throw ttsError('protocol', 'MiniMax 未返回可用中文音色', { provider: 'minimax' });
      } else {
        const url = 'https://' + s.azureRegion + '.tts.speech.microsoft.com/cognitiveservices/voices/list';
        const r = await deadline.run(function () {
          return fetchFn(url, {
            method: 'GET',
            headers: { 'Ocp-Apim-Subscription-Key': s.azureSpeechKey },
            signal: deadline.signal
          });
        });
        if (!r || !r.ok) throw ttsError('http', 'Azure 音色列表 HTTP ' + ((r && r.status) || '错误'), { provider: 'azure', status: (r && r.status) || 0 });
        const json = await deadline.run(function () { return responseJson(r, 'Azure 音色列表'); });
        voices = normalizeAzureVoices(json);
        if (!voices.length) throw ttsError('protocol', 'Azure 未返回中文音色', { provider: 'azure' });
      }
      return { ok: true, provider: provider, voices: voices, source: 'live', fetchedAt: Date.now() };
    } catch (err) {
      return {
        ok: true,
        provider: provider,
        voices: staticVoices,
        source: 'fallback',
        error: String((err && err.message) || err)
      };
    } finally {
      deadline.clear();
    }
  }

  function defaultVoiceEventError(reason) {
    return String(reason || '语音服务失败');
  }

  class TTSManager {
    constructor(options) {
      const o = options || {};
      this.fetchFn = o.fetchFn || defaultFetch();
      this.AudioCtor = o.AudioCtor || root.Audio;
      this.createObjectUrl = o.createObjectUrl || (root.URL && root.URL.createObjectURL ? root.URL.createObjectURL.bind(root.URL) : function (blob) { return blob; });
      this.revokeObjectUrl = o.revokeObjectUrl || (root.URL && root.URL.revokeObjectURL ? root.URL.revokeObjectURL.bind(root.URL) : function () {});
      this.onEvent = o.onEvent || function () {};
      this.onState = o.onState || function () {};
      this.firstAudioTimeoutMs = Number(o.firstAudioTimeoutMs) > 0
        ? Number(o.firstAudioTimeoutMs)
        : ((C.AZURE_TTS && C.AZURE_TTS.FIRST_AUDIO_TIMEOUT_MS) || DEFAULT_FIRST_AUDIO_TIMEOUT_MS);
      // local provider 专用伸缩超时参数（按句长换算，见 localSynthTimeoutMsFor）。
      this.localSynthMsPerChar = Number(o.localSynthMsPerChar) > 0 ? Number(o.localSynthMsPerChar) : LOCAL_SYNTH_MS_PER_CHAR;
      this.localSynthMinMs = Number(o.localSynthMinMs) > 0 ? Number(o.localSynthMinMs) : LOCAL_SYNTH_MIN_MS;
      this.localSynthMaxMs = Number(o.localSynthMaxMs) > 0 ? Number(o.localSynthMaxMs) : LOCAL_SYNTH_MAX_MS;
      this.previewText = (C.AZURE_TTS && C.AZURE_TTS.PREVIEW_TEXT) || '你好，这是一段中文配音试听。';
      this.browser = o.browserTts || new root.YTZH.BrowserSpeechTTS({});
      this.browser.onEvent = (ev) => this._handleBrowserEvent(ev);
      this.settings = normalizeTtsSettings(o.settings || {});
      this.degraded = false;
      this.degradedProvider = null;
      this.fallbackReason = '';
      this.activeId = null;
      this.activeProvider = null;
      this.usedProvider = null;
      this.pendingPayload = null;
      this.paused = false;
      this.currentAudio = null;
      this.currentAudioUrl = null;
      this.prefetched = null;
      this.previewId = null;
      this._previewSeq = 0;
      this._attempt = 0;
      this._localTimeoutStreak = 0;
      this._localSynthPerCharMs = [];
      this.busyShedCount = 0;
      this._watchdog = null;
      this._naturalStarted = false;
      this._activeController = null;
      this._previewController = null;
    }

    _newController() {
      return typeof AbortController !== 'undefined' ? new AbortController() : null;
    }

    _abortController(ctrl) {
      if (!ctrl) return;
      try { ctrl.abort(); } catch (e) {}
    }

    getState() {
      const preferred = selectTtsProvider(this.settings);
      return {
        preferred: preferred,
        selection: this.settings.ttsProvider || 'auto',
        used: this.usedProvider,
        currentProvider: this.activeProvider,
        degraded: this.degraded,
        // Legacy field kept for callers from the Azure-only M2 UI.
        azureDown: this.degraded,
        lastFallbackReason: this.fallbackReason,
        active: this.activeId != null,
        previewing: this.previewId != null,
        voiceName: preferred !== 'browser' ? voiceFor(preferred, this.settings) : (this.settings.voiceName || ''),
        azureVoiceName: this.settings.azureVoiceName,
        ttsProvider: this.settings.ttsProvider || 'auto',
        busyShedCount: this.busyShedCount,
        configured: configuredProviders(this.settings)
      };
    }

    setSettings(next) {
      const prevSettings = this.settings;
      const prevPreferred = selectTtsProvider(prevSettings);
      const merged = normalizeTtsSettings(Object.assign({}, prevSettings || {}, next || {}));
      const nextPreferred = selectTtsProvider(merged);
      const prevMode = prevSettings.ttsProvider || 'auto';
      const nextMode = merged.ttsProvider || 'auto';
      if (prevMode !== nextMode || prevPreferred !== nextPreferred) {
        this._clearPrefetch();
        if (this.degraded) this.resetDegraded(false);
        this.busyShedCount = 0;
      }
      const prevVoiceKey = prevPreferred !== 'browser' ? voiceFor(prevPreferred, prevSettings) : '';
      const nextVoiceKey = nextPreferred !== 'browser' ? voiceFor(nextPreferred, merged) : '';
      if (prevVoiceKey !== nextVoiceKey) this._clearPrefetch();
      this.settings = merged;
      this._emitState();
    }

    resetDegraded(emit) {
      const had = this.degraded || this.fallbackReason;
      this.degraded = false;
      this.degradedProvider = null;
      this.fallbackReason = '';
      this._localTimeoutStreak = 0;
      if (had && emit !== false) this._emitState();
    }

    _emit(ev) {
      try { this.onEvent({ id: ev.id, event: ev.event, error: ev.error || null }); } catch (e) {}
    }

    _emitState() {
      try { this.onState(this.getState()); } catch (e) {}
    }

    _clearWatchdog() {
      if (this._watchdog) { clearTimeout(this._watchdog); this._watchdog = null; }
    }

    _clearPrefetch() {
      const pref = this.prefetched;
      this.prefetched = null;
      if (pref && !pref.consumed) this._abortController(pref.controller);
    }

    _cleanupAudio() {
      if (this.currentAudio) {
        const audio = this.currentAudio;
        this.currentAudio = null;
        try { audio.onplaying = null; audio.onended = null; audio.onerror = null; } catch (e) {}
        try { if (typeof audio.pause === 'function') audio.pause(); } catch (e) {}
      }
      if (this.currentAudioUrl) {
        try { this.revokeObjectUrl(this.currentAudioUrl); } catch (e) {}
        this.currentAudioUrl = null;
      }
    }

    _abortActive() {
      this._attempt += 1;
      this._clearWatchdog();
      this._abortController(this._activeController);
      this._activeController = null;
      this._abortController(this._previewController);
      this._previewController = null;
      this._cleanupAudio();
      try { this.browser.cancel(); } catch (e) {}
      this.activeId = null;
      this.activeProvider = null;
      this.pendingPayload = null;
      this.previewId = null;
      this.paused = false;
      this._naturalStarted = false;
    }

    _voiceForProvider(provider, override) {
      return voiceFor(provider, this.settings, override);
    }

    // local 引擎合成慢且耗时随句长增长：按句长伸缩，其余 provider 沿用云端首包超时。
    // 自适应层：从最近几次真实合成耗时（毫秒/字，EWMA 窗口 5）学习实际节奏并放宽预算——
    // overrun 模式下音频晚到也会完整播出，等比掐掉更划算。
    // 博客模式（整段长文本）硬顶放宽至 90s：300 字块合成 30-60s 必须能活完预算。
    localDeadlineMs(text) {
      const chars = Math.max(1, String(text || '').length);
      // 博客模式（整段长文本）合成预算硬顶放宽到 90s；非博客维持 15000（自适应上限 22500）
      const formulaMax = this.settings.dubMode === 'paragraph' ? 90000 : this.localSynthMaxMs;
      const hardCap = this.settings.dubMode === 'paragraph' ? 90000 : this.localSynthMaxMs * 1.5;
      let ms = localSynthTimeoutMsFor(text, {
        msPerChar: this.localSynthMsPerChar,
        minMs: this.localSynthMinMs,
        maxMs: formulaMax
      });
      const samples = this._localSynthPerCharMs;
      if (samples.length >= 2) {
        const avg = samples.reduce(function (a, b) { return a + b; }, 0) / samples.length;
        ms = Math.max(ms, avg * chars * 1.5 + 1500);
        ms = Math.min(ms, hardCap);
      }
      return Math.round(ms);
    }

    _recordLocalSynthSample(text, wallMs) {
      const chars = Math.max(1, String(text || '').length);
      this._localSynthPerCharMs.push(wallMs / chars);
      if (this._localSynthPerCharMs.length > 5) this._localSynthPerCharMs.shift();
    }

    localTimeoutMs(text) {
      return this.localDeadlineMs(text);
    }

    speak(payload) {
      const p = payload || {};
      const data = {
        id: p.id,
        text: String(p.text || ''),
        rate: Number(p.rate) || 1,
        voiceName: trimString(p.voiceName),
        slotSec: Number(p.slotSec) > 0 ? Number(p.slotSec) : 0
      };
      this._abortActive();
      if (!data.text) {
        const id = data.id;
        setTimeout(() => { try { this._emit({ id: id, event: 'error', error: 'empty text' }); } catch (e) {} }, 0);
        return;
      }
      this.activeId = data.id;
      this.pendingPayload = data;
      this.usedProvider = null;
      const preferred = selectTtsProvider(this.settings);
      if (preferred === 'browser' || this.degraded) {
        this._startBrowser(data);
      } else {
        this._startNatural(preferred, data);
      }
    }

    _startBrowser(data) {
      this.activeProvider = 'browser';
      this.usedProvider = 'browser';
      this._naturalStarted = false;
      try {
        this.browser.speak({
          id: data.id,
          text: data.text,
          rate: data.rate,
          voiceName: this.settings.voiceName || data.voiceName || ''
        });
        if (this.paused && this.browser.pause) this.browser.pause();
      } catch (e) {
        const err = defaultVoiceEventError(e && e.message);
        const id = data.id;
        setTimeout(() => { this._emit({ id: id, event: 'error', error: err }); }, 0);
      }
      this._emitState();
    }

    _reasonFromError(err) {
      if (!err) return '语音服务失败';
      if (err.code === 'timeout') return err.message || '请求超时';
      if (err.code === 'http') return err.message || 'HTTP 请求失败';
      if (err.code === 'config') return err.message || '凭据未配置';
      if (err.code === 'network') return err.message || '网络请求失败';
      return (err && err.message) || defaultVoiceEventError(err);
    }

    _takePrefetched(provider, data) {
      const pref = this.prefetched;
      this.prefetched = null;
      if (!pref) return null;
      const voice = this._voiceForProvider(provider);
      if (pref.provider !== provider || pref.text !== data.text || pref.rate !== data.rate || pref.voice !== voice) {
        if (!pref.consumed) this._abortController(pref.controller);
        return null;
      }
      pref.consumed = true;
      return pref;
    }

    _startNatural(provider, data) {
      const attempt = ++this._attempt;
      this.activeProvider = provider;
      this._naturalStarted = false;
      const p = data;
      const providerId = provider;
      const startedAt = Date.now();
      const timeoutMs = provider === 'local' ? this.localTimeoutMs(data.text) : this.firstAudioTimeoutMs;
      let settled = false;
      const pref = this._takePrefetched(provider, data);
      const controller = (pref && pref.controller) ? pref.controller : this._newController();
      this._activeController = controller;
      const signal = controller ? controller.signal : undefined;
      // timeoutClass：看门狗/post-synth 超时、synth 抛出的 timeout/busy 错误。
      // local 的超时不粘性（下一句重试 local）；云端 provider 与其余错误维持粘性降级。
      // streakWorthy=false（busy）：非粘性但不计入熔断——忙不是坏。
      const fail = (reason, timeoutClass, streakWorthy) => {
        if (settled || this._attempt !== attempt || this.activeId !== p.id) return;
        settled = true;
        if (this._activeController === controller) {
          this._abortController(controller);
          this._activeController = null;
        }
        const nonSticky = timeoutClass === true && providerId === 'local';
        if (nonSticky && streakWorthy !== false) {
          // 连续超时熔断：连续 LOCAL_TIMEOUT_STREAK_LIMIT 次真超时后置粘性降级，
          // 防止慢合成请求风暴堆满服务端队列（「重试当前视频」/切音源恢复）。
          this._localTimeoutStreak += 1;
          if (this._localTimeoutStreak >= LOCAL_TIMEOUT_STREAK_LIMIT) {
            this._localTimeoutStreak = 0;
            this._fallbackToBrowser(providerId, '本地引擎连续 ' + LOCAL_TIMEOUT_STREAK_LIMIT + ' 次超时，已暂停本地引擎', true);
            return;
          }
        }
        this._fallbackToBrowser(providerId, defaultVoiceEventError(reason), !nonSticky);
      };
      const mgr = this;
      this._watchdog = setTimeout(function () {
        if (settled || mgr._attempt !== attempt || mgr.activeId !== p.id || mgr._naturalStarted) return;
        fail('首音频超过 ' + Math.round(timeoutMs / 1000) + ' 秒', true, true);
      }, timeoutMs);

      let synth;
      if (pref) {
        synth = Promise.resolve(pref.promise).then(function (blob) {
          if (blob) return blob;
          throw ttsError(pref.errorCode || 'timeout', pref.error || '预合成失败');
        });
      } else {
        const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
        synth = synthesizeNaturalTts(provider, this.settings, {
          text: data.text,
          rate: data.rate,
          voiceName: this._voiceForProvider(provider)
        }, { fetchFn: this.fetchFn, timeoutMs: remaining, signal: signal });
      }

      Promise.resolve(synth).then((blob) => {
        if (settled || this._attempt !== attempt || this.activeId !== p.id || this.activeProvider !== provider) return;
        if (this._activeController === controller) this._activeController = null;
        if (provider === 'local') this._recordLocalSynthSample(data.text, Date.now() - startedAt);
        if (!blob) { fail('合成失败'); return; }
        if (Date.now() - startedAt > timeoutMs) { fail('首音频超过 ' + Math.round(timeoutMs / 1000) + ' 秒', true, true); return; }
        if (!this.AudioCtor) { fail('当前环境不支持音频播放'); return; }
        const url = this.createObjectUrl(blob);
        let audio;
        try { audio = new this.AudioCtor(url); } catch (e) { this.revokeObjectUrl(url); fail('音频播放初始化失败'); return; }
        this.currentAudio = audio;
        this.currentAudioUrl = url;
        if (provider === 'local') {
          // 槽位补偿：本地引擎无语速参数，按 实际音频时长/字幕槽位 提升播放速率，
          // 句子完整播完而非被下一句掐断（preservesPitch 默认变速基本不变调）。
          // duration 在 blob 元数据就绪前可能是 NaN，因此立即应用一次，
          // loadedmetadata 后再应用一次；槽位未知时退回调度器的估算语速补偿。
          const applySlotRate = function () {
            const slotSec = Number(data.slotSec) > 0 ? Number(data.slotSec) : 0;
            let pr = 1;
            if (slotSec > 0 && isFinite(audio.duration) && audio.duration > 0) {
              pr = Math.max(1, Math.min(LOCAL_MAX_PLAYBACK_RATE, audio.duration / slotSec));
            } else if (data.rate > 1) {
              pr = Math.min(LOCAL_MAX_PLAYBACK_RATE, data.rate);
            }
            if (pr > 1) {
              try { audio.preservesPitch = true; } catch (e) {}
              try { audio.playbackRate = pr; } catch (e) {}
            }
          };
          applySlotRate();
          try { audio.addEventListener('loadedmetadata', applySlotRate); } catch (e) {}
        }
        let started = false;
        const markStarted = () => {
          if (settled || started || this._attempt !== attempt || this.activeId !== p.id) return;
          started = true;
          settled = true;
          this._naturalStarted = true;
          this._clearWatchdog();
          this.usedProvider = provider;
          if (provider === 'local') this._localTimeoutStreak = 0; // 成功即清零熔断计数
          if (this.paused && typeof audio.pause === 'function') { try { audio.pause(); } catch (e) {} }
          this._emit({ id: p.id, event: 'start', error: null });
          this._emitState();
        };
        audio.onplaying = markStarted;
        audio.onended = () => {
          if (this._attempt !== attempt || this.activeId !== p.id || this.currentAudio !== audio) return;
          this._clearWatchdog();
          if (this._activeController === controller) this._activeController = null;
          this._cleanupAudio();
          this.activeId = null;
          this.activeProvider = null;
          this.pendingPayload = null;
          this.paused = false;
          this._naturalStarted = false;
          this._emit({ id: p.id, event: 'end', error: null });
          this._emitState();
        };
        audio.onerror = () => {
          if (this._attempt !== attempt || this.activeId !== p.id || this.currentAudio !== audio) return;
          const reason = '音频播放失败';
          if (!started) { fail(reason); return; }
          settled = true;
          this._fallbackToBrowser(provider, reason);
        };
        try {
          const playResult = audio.play && audio.play();
          if (playResult && typeof playResult.then === 'function') {
            playResult.then(markStarted, function (err) {
              const reason = '播放失败：' + String((err && err.message) || err || 'play failed');
              if (!started) fail(reason);
            });
          }
        } catch (e) {
          fail('播放失败：' + String((e && e.message) || e));
        }
      }).catch((err) => {
        if (settled || this._attempt !== attempt || this.activeId !== p.id) return;
        const code = err && err.code;
        if (code === 'busy') this.busyShedCount += 1;
        if (code === 'cancelled') {
          settled = true;
          if (this._activeController === controller) this._activeController = null;
          return;
        }
        // 真超时「不」记录为合成耗时样本：超时说明等了 budget 还没拿到音频，
        // 把 budget 当作真实耗时学习会让预算逐句自我放大（1.5×+1500 的正反馈回路），
        // 最终用户每句都要白等数十秒才回退浏览器。持续慢/挂由连续超时熔断器兜底，
        // 自适应预算只从真实成功的合成耗时学习（overrun 模式的放宽意图不变）。
        fail(this._reasonFromError(err), code === 'timeout' || code === 'busy', code !== 'busy');
      });
    }

    // sticky=false（local 超时）：本句回退 browser 并记录 fallbackReason 供 popup 展示，
    // 但不置 degraded/degradedProvider，下一句仍会重试该 provider；其余错误默认粘性降级。
    _fallbackToBrowser(provider, reason, sticky = true) {
      const p = this.pendingPayload;
      this._attempt += 1;
      this._clearWatchdog();
      this._abortController(this._activeController);
      this._activeController = null;
      this._cleanupAudio();
      if (sticky !== false) {
        this.degraded = true;
        this.degradedProvider = provider;
      }
      this.fallbackReason = String(reason || '语音服务失败');
      this._naturalStarted = false;
      this.activeProvider = 'browser';
      this.usedProvider = 'browser';
      if (p) {
        try {
          this.browser.speak({
            id: p.id,
            text: p.text,
            rate: p.rate,
            voiceName: this.settings.voiceName || p.voiceName || ''
          });
          if (this.paused && this.browser.pause) this.browser.pause();
        } catch (e) {
          const id = p.id;
          const errText = String((e && e.message) || e);
          setTimeout(() => this._emit({ id: id, event: 'error', error: errText }), 0);
        }
      }
      this._emitState();
    }

    _handleBrowserEvent(ev) {
      if (!ev || ev.id !== this.activeId || this.activeProvider !== 'browser') return;
      if (ev.event === 'start') {
        this.usedProvider = 'browser';
        this._emit({ id: ev.id, event: 'start', error: null });
        this._emitState();
        return;
      }
      if (ev.event === 'end' || ev.event === 'error') {
        const isPreview = this.previewId === ev.id;
        this.activeId = null;
        this.activeProvider = null;
        this.pendingPayload = null;
        this.paused = false;
        if (isPreview) this.previewId = null;
        this._emit({ id: ev.id, event: ev.event, error: ev.error || null });
        this._emitState();
      }
    }

    prefetch(payload) {
      const p = payload || {};
      this._clearPrefetch();
      const provider = selectTtsProvider(this.settings);
      if (provider === 'browser' || this.degraded) return null;
      if (!isProviderConfigured(provider, this.settings)) return null;
      const text = String(p.text || '');
      if (!text) return null;
      const rate = Number(p.rate) || 1;
      const voice = this._voiceForProvider(provider);
      const controller = this._newController();
      const record = {
        provider: provider,
        text: text,
        rate: rate,
        voice: voice,
        controller: controller,
        consumed: false,
        error: '',
        errorCode: ''
      };
      const promise = synthesizeNaturalTts(provider, this.settings, {
        text: text,
        rate: rate,
        voiceName: voice
      }, {
        fetchFn: this.fetchFn,
        timeoutMs: provider === 'local' ? this.localTimeoutMs(text) : this.firstAudioTimeoutMs,
        signal: controller ? controller.signal : undefined
      }).catch((err) => {
        // 保留原始错误码：消费端据此分类（如 network→粘性、timeout→local 非粘性），不能一律按 timeout 处理。
        record.errorCode = (err && err.code) || '';
        record.error = this._reasonFromError(err);
        return null;
      });
      record.promise = promise;
      this.prefetched = record;
      return promise;
    }

    pause() {
      this.paused = true;
      if (this.activeProvider === 'browser') {
        try { if (this.browser.pause) this.browser.pause(); } catch (e) {}
      } else if (this.currentAudio && typeof this.currentAudio.pause === 'function') {
        try { this.currentAudio.pause(); } catch (e) {}
      }
    }

    resume() {
      this.paused = false;
      if (this.activeProvider === 'browser') {
        try { if (this.browser.resume) this.browser.resume(); } catch (e) {}
      } else if (this.currentAudio && typeof this.currentAudio.play === 'function') {
        try {
          const result = this.currentAudio.play();
          if (result && typeof result.catch === 'function') result.catch(function () {});
        } catch (e) {}
      }
    }

    cancel() {
      this._abortActive();
      this._clearPrefetch();
      this._emitState();
    }

    async preview(payload) {
      const p = payload || {};
      const provider = p.provider && PRIORITY.indexOf(p.provider) >= 0
        ? p.provider
        : (p.provider === 'browser' ? 'browser' : selectTtsProvider(this.settings));
      const text = String(p.text || this.previewText);
      const rate = 1;
      if (provider !== 'browser') {
        const validation = validateProviderCredentials(provider, this.settings);
        if (!validation.ok) {
          const err = ttsError('config', validation.message, { provider: provider });
          return { ok: false, error: { code: err.code, message: err.message } };
        }
      }
      const displacedId = this.activeId;
      const displacedWasPreview = displacedId != null && displacedId === this.previewId;
      const attempt = ++this._attempt;
      this._clearWatchdog();
      this._clearPrefetch();
      this._abortController(this._activeController);
      this._activeController = null;
      this._abortController(this._previewController);
      this._previewController = null;
      this._cleanupAudio();
      try { this.browser.cancel(); } catch (e) {}
      this.activeId = null;
      this.activeProvider = null;
      this.pendingPayload = null;
      this.previewId = null;
      this.paused = false;
      this._naturalStarted = false;
      if (displacedId != null && !displacedWasPreview) {
        // Let the scheduler/content side advance cleanly after a preview preempts a sentence.
        this._emit({ id: displacedId, event: 'end', error: null });
      }
      const previewId = 'preview-' + Date.now() + '-' + (++this._previewSeq);
      const voice = p.voiceName || (provider === 'browser' ? (this.settings.voiceName || '') : this._voiceForProvider(provider));
      if (provider === 'browser') {
        this.previewId = previewId;
        this.activeId = previewId;
        this.activeProvider = 'browser';
        this.usedProvider = 'browser';
        try {
          this.browser.speak({ id: previewId, text: text, rate: rate, voiceName: voice });
        } catch (e) {
          this.previewId = null;
          this.activeId = null;
          this.activeProvider = null;
          return { ok: false, error: { code: 'playback', message: String((e && e.message) || e) } };
        }
        this._emitState();
        return { ok: true, previewId: previewId, provider: provider };
      }
      let blob;
      const previewController = this._newController();
      this._previewController = previewController;
      try {
        blob = await synthesizeNaturalTts(provider, this.settings, {
          text: text,
          rate: rate,
          voiceName: voice
        }, {
          fetchFn: this.fetchFn,
          timeoutMs: provider === 'local' ? this.localTimeoutMs(text) : this.firstAudioTimeoutMs,
          signal: previewController ? previewController.signal : undefined
        });
      } catch (err) {
        if (this._previewController === previewController) this._previewController = null;
        if (this._attempt === attempt) {
          this.activeId = null;
          this.activeProvider = null;
          this.previewId = null;
          this._emitState();
        }
        const message = this._reasonFromError(err);
        const code = (err && err.code) || 'synthesis';
        return { ok: false, error: { code: code, message: message } };
      }
      if (this._previewController === previewController) this._previewController = null;
      if (this._attempt !== attempt) {
        return { ok: false, error: { code: 'cancelled', message: '试听已取消' } };
      }
      if (!this.AudioCtor) return { ok: false, error: { code: 'playback', message: '当前环境不支持音频播放' } };
      const url = this.createObjectUrl(blob);
      let audio;
      try { audio = new this.AudioCtor(url); } catch (e) {
        this.revokeObjectUrl(url);
        return { ok: false, error: { code: 'playback', message: '音频播放初始化失败' } };
      }
      this.previewId = previewId;
      this.activeId = previewId;
      this.activeProvider = provider;
      this.usedProvider = provider;
      this.currentAudio = audio;
      this.currentAudioUrl = url;
      audio.onplaying = () => {
        if (this.activeId !== previewId) return;
        this._emit({ id: previewId, event: 'start', error: null });
      };
      const finishPreview = (eventName, error) => {
        if (this.activeId !== previewId) return;
        this._cleanupAudio();
        this.activeId = null;
        this.activeProvider = null;
        this.previewId = null;
        this._emit({ id: previewId, event: eventName, error: error || null });
        this._emitState();
      };
      audio.onended = () => finishPreview('end');
      audio.onerror = () => finishPreview('error', '音频播放失败');
      try {
        const playResult = audio.play && audio.play();
        if (playResult && typeof playResult.catch === 'function') {
          playResult.catch(() => { finishPreview('error', '播放失败'); });
        }
      } catch (e) {
        finishPreview('error', '播放失败');
      }
      this._emitState();
      return { ok: true, previewId: previewId, provider: provider };
    }
  }

  const api = {
    TTS_PROVIDER_PRIORITY: PRIORITY,
    TTS_PROVIDER_LIST: PROVIDERS,
    TTS_PROVIDER_LABELS: LABELS,
    TTS_PROVIDER_VOICES: STATIC_VOICES,
    TTS_DEFAULT_VOICES: DEFAULT_VOICES,
    TTS_FIRST_AUDIO_TIMEOUT_MS: DEFAULT_FIRST_AUDIO_TIMEOUT_MS,
    validateProviderCredentials: validateProviderCredentials,
    validateLocalRefAudio: validateLocalRefAudio,
    isProviderConfigured: isProviderConfigured,
    isTtsProviderConfigured: isProviderConfigured,
    configuredProviders: configuredProviders,
    selectTtsProvider: selectTtsProvider,
    resolveTtsProvider: selectTtsProvider,
    getDefaultTtsVoice: getDefaultTtsVoice,
    getProviderStaticVoices: getProviderStaticVoices,
    getProviderVoices: getProviderVoices,
    normalizeDynamicMiniMaxVoices: normalizeDynamicMiniMaxVoices,
    normalizeAzureVoices: normalizeAzureVoices,
    synthesizeNaturalTts: synthesizeNaturalTts,
    localSynthTimeoutMsFor: localSynthTimeoutMsFor,
    normalizeTtsSettings: normalizeTtsSettings,
    hexToBlob: hexToBlob,
    base64ToBlob: base64ToBlob,
    azureSsml: azureSsml,
    TTSManager: TTSManager
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = root.YTZH;
})(typeof globalThis !== 'undefined' ? globalThis : this);
