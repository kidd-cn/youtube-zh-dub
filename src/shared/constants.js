/*
 * Shared constants and defaults. Classic script: attaches to globalThis.YTZH.
 * Also exports via CommonJS for Node unit tests.
 */
(function (root) {
  'use strict';

  const C = {
    EXTENSION_NAME: 'YouTube 中文配音',
    STORAGE_KEY: 'ytzh_settings',
    CACHE_DB_NAME: 'ytzh-cache',
    CACHE_STORE: 'translations',
    CACHE_MAX_ENTRIES: 500,
    CACHE_TTL_MS: 30 * 24 * 60 * 60 * 1000,

    API_BASE: 'https://open.bigmodel.cn/api/paas/v4',
    TRANSLATION_ENDPOINT: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    ASR_ENDPOINT: 'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions',
    TRANSLATION_MODEL: 'glm-4.7-flash',
    // 免费文本模型回退链（按优先级）。2026-12-26 依据官方定价页核对：
    // https://docs.bigmodel.cn/cn/guide/start/pricing.md 中标记“免费”的文本模型仅两个：
    //   1. glm-4.7-flash（200K 上下文，免费）
    //   2. glm-4-flash-250414（128K 上下文，长期免费）
    // 不加入链内的免费/曾免费模型（避免撞同一后端或报“模型不存在”）：
    //   - glm-4.5-flash：2026-01-30 起下线，请求自动路由到 glm-4.7-flash，无法起到回退作用；
    //   - glm-z1-flash：GLM-Z1 系列已下线；
    //   - glm-4.6v-flash / glm-4v-flash：免费但为视觉理解模型，非文本模型，不用于本回退链。
    // 全程仅使用免费模型，不自动切换付费模型或付费档位。
    TRANSLATION_MODEL_CHAIN: ['glm-4.7-flash', 'glm-4-flash-250414'],
    // 推理模型（z1 系列）内置深度思考，不接受 thinking 关闭参数
    THINKING_UNSUPPORTED_MODEL_PREFIXES: ['glm-z1'],
    // 回退链节奏：首轮内 429 立即切换下一免费模型（不等待，保住首句 ≤2s）；
    // 一轮全部失败后短暂等待再整链重试 MODEL_CHAIN_RETRY_COUNT 轮；仍失败给出可读错误并跳过该句。
    MODEL_CHAIN_RETRY_COUNT: 2,
    MODEL_CHAIN_BASE_MS: 1000,
    TRANSLATE_CHAIN_TIMEOUT_MS: 30000,
    ASR_MODEL: 'glm-asr-2512',

    YOUTUBE_PLAYER_ENDPOINT: 'https://www.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8',
    YOUTUBE_CLIENT: {
      clientName: 'IOS',
      clientVersion: '20.03.2',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.22D60',
      hl: 'en',
      gl: 'US'
    },
    YOUTUBE_CLIENT_NAME_HEADER: '5',
    YOUTUBE_CLIENT_VERSION_HEADER: '20.03.2',

    DEFAULT_SETTINGS: {
      apiKey: '',
      enabledPreference: false,
      voiceName: '',
      baseRate: 1.0,
      asrFallbackEnabled: true,
      blogMode: false, // 已由 dubMode 取代：仅用于旧数据迁移读取
      dubMode: 'sentence', // 'sentence' | 'paragraph' | 'simultaneous'
      ttsProvider: 'auto',                   // auto priority or a manual provider
      minimaxApiKey: '', minimaxGroupId: '', minimaxVoiceName: 'Chinese (Mandarin)_Sweet_Lady',
      doubaoAppId: '', doubaoAccessToken: '', doubaoCluster: 'volcano_tts', doubaoVoiceName: 'zh_female_tianmeitaozi_mars_bigtts',
      zhipuApiKey: '', zhipuVoiceName: 'tongtong',
      azureSpeechKey: '',
      azureRegion: '',
      azureVoiceName: 'zh-CN-XiaoxiaoNeural', // 默认音色：晓晓（PRD §4.2）
      // 本地语音克隆引擎（v1 仅 macOS AS）
      localEndpoint: 'http://127.0.0.1:8377',
      localRefAudio: '',
      localRefId: '',
      localRefText: '',
      localVoiceName: 'my-voice'
    },

    // Azure Speech REST TTS（BYOK：用户自备订阅 Key 与区域，仅存本机）。
    //  - 合成端点：https://<region>.tts.speech.microsoft.com/cognitiveservices/v1 (SSML -> MP3)
    //  - 音色列表：https://<region>.tts.speech.microsoft.com/cognitiveservices/voices/list
    //  - 云 Provider 共用 3 秒首音频超时；旧 Edge WSS 实现已移除（见 docs/TECH-NOTES.md）。
    AZURE_TTS: {
      OUTPUT_FORMAT: 'audio-24khz-48kbitrate-mono-mp3',
      FIRST_AUDIO_TIMEOUT_MS: 3000,
      REQUEST_TIMEOUT_MS: 10000,
      VOICES_FETCH_TIMEOUT_MS: 6000,
      PREVIEW_TEXT: '你好，这是一段中文配音试听。',
      VOICES_STORAGE_KEY: 'ytzh_azure_voices_cache'
    },

    // Playback scheduling
    MIN_RATE: 0.5,
    MAX_RATE: 1.3,                 // adaptive TTS rate ceiling (PRD 5.4.2)
    LATE_START_MAX_SEC: 2.0,       // don't start a sentence more than 2s late
    RESYNC_LAG_SEC: 2.5,           // resync threshold when behind by >2.5s
    SPEAK_LEAD_SEC: 0.15,          // start slightly before unit.start to hide TTS startup
    UNIT_MAX_DURATION_SEC: 12,
    UNIT_MAX_CHARS: 240,
    UNIT_GAP_SPLIT_SEC: 1.2,
    EST_CHARS_PER_SEC: 4.6,        // rough Chinese TTS speed at rate 1.0

    // Translation
    PREFETCH_AHEAD: 5,
    MAX_TRANSLATION_CONCURRENCY: 2,
    TRANSLATE_TIMEOUT_MS: 15000,
    TEST_API_KEY_TIMEOUT_MS: 15000,
    CAPTION_TIMEOUT_MS: 10000,
    RETRY_COUNT: 2,
    RETRY_BASE_MS: 600,
    CONTEXT_DESC_CHARS: 600,
    MAX_OUTPUT_TOKENS: 384,
    MAX_OUTPUT_TOKENS_BLOG: 768, // 博客模式整段翻译上限（300-400 中文字译文）
    OVERRUN_MAX_LAG_SEC: 15, // overrun 模式（本地引擎）允许的漂移硬上限：句子完整 > 逐句同步
    MAX_ERROR_LOG: 30,

    // ASR fallback
    ASR: {
      SAMPLE_RATE: 16000,
      MIN_CHUNK_MS: 3000,
      MAX_CHUNK_MS: 10000,
      SILENCE_MS: 600,
      SILENCE_RMS: 0.008,
      MIN_SPEECH_RMS: 0.004,
      MAX_QUEUED_CHUNKS: 3,
      MAX_WAV_BYTES: 25 * 1024 * 1024,
      MAX_WAV_SECONDS: 30
    },

    // Runtime states
    STATE: {
      IDLE: 'idle',
      LOADING: 'loading',
      ACTIVE: 'active',
      ERROR: 'error'
    },
    MODE: {
      CAPTIONS: 'captions',
      ASR: 'asr'
    },
    MESSAGE: {
      // content <-> background
      TRANSLATE: 'TRANSLATE',
      TRANSLATE_CANCEL: 'TRANSLATE_CANCEL',
      GET_PUBLIC_SETTINGS: 'GET_PUBLIC_SETTINGS',
      SAVE_ENABLED_PREFERENCE: 'SAVE_ENABLED_PREFERENCE',
      CLEAR_CACHE: 'CLEAR_CACHE',
      CACHE_STATS: 'CACHE_STATS',
      GET_DIAGNOSTICS: 'GET_DIAGNOSTICS',
      TEST_API_KEY: 'TEST_API_KEY',
      PING_BACKGROUND: 'PING_BACKGROUND',
      TTS_SPEAK: 'TTS_SPEAK',
      TTS_PAUSE: 'TTS_PAUSE',
      TTS_RESUME: 'TTS_RESUME',
      TTS_CANCEL: 'TTS_CANCEL',
      TTS_GET_VOICES: 'TTS_GET_VOICES',
      START_ASR: 'START_ASR',
      START_ASR_WITH_STREAM: 'START_ASR_WITH_STREAM',
      STOP_ASR: 'STOP_ASR',
      ASR_RESET: 'ASR_RESET',
      ASR_SET_ACTIVE: 'ASR_SET_ACTIVE',
      // background -> content (tabs.sendMessage)
      TTS_EVENT: 'TTS_EVENT',
      ASR_CAPTURE_STARTED: 'ASR_CAPTURE_STARTED',
      ASR_RESULT: 'ASR_RESULT',
      ASR_ERROR: 'ASR_ERROR',
      ASR_STOPPED: 'ASR_STOPPED',
      // offscreen <-> background (runtime.sendMessage)
      OFFSCREEN_TTS_SPEAK: 'OFFSCREEN_TTS_SPEAK',
      OFFSCREEN_TTS_PAUSE: 'OFFSCREEN_TTS_PAUSE',
      OFFSCREEN_TTS_RESUME: 'OFFSCREEN_TTS_RESUME',
      OFFSCREEN_TTS_CANCEL: 'OFFSCREEN_TTS_CANCEL',
      OFFSCREEN_GET_VOICES: 'OFFSCREEN_GET_VOICES',
      OFFSCREEN_TTS_EVENT: 'OFFSCREEN_TTS_EVENT',
      // M2 Azure Speech TTS
      TTS_PREFETCH: 'TTS_PREFETCH',
      TTS_GET_AZURE_VOICES: 'TTS_GET_AZURE_VOICES',
      TTS_GET_PROVIDER_VOICES: 'TTS_GET_PROVIDER_VOICES',
      TTS_PROVIDER_STATE: 'TTS_PROVIDER_STATE',
      TTS_PREVIEW: 'TTS_PREVIEW',
      TTS_RESET_DEGRADED: 'TTS_RESET_DEGRADED',
      OFFSCREEN_TTS_PREFETCH: 'OFFSCREEN_TTS_PREFETCH',
      OFFSCREEN_GET_AZURE_VOICES: 'OFFSCREEN_GET_AZURE_VOICES',
      OFFSCREEN_GET_PROVIDER_VOICES: 'OFFSCREEN_GET_PROVIDER_VOICES',
      OFFSCREEN_GET_PROVIDER_STATE: 'OFFSCREEN_GET_PROVIDER_STATE',
      OFFSCREEN_TTS_PREVIEW: 'OFFSCREEN_TTS_PREVIEW',
      OFFSCREEN_TTS_RESET_DEGRADED: 'OFFSCREEN_TTS_RESET_DEGRADED',
      // 本地语音克隆引擎健康检查（background <-> offscreen / local-service）
      TTS_LOCAL_HEALTH: 'TTS_LOCAL_HEALTH',
      OFFSCREEN_TTS_LOCAL_HEALTH: 'OFFSCREEN_TTS_LOCAL_HEALTH',
      // offscreen documents have no chrome.storage: the service worker pushes TTS settings
      // (provider / voices) on change, and answers the offscreen's boot-time query.
      OFFSCREEN_APPLY_TTS_SETTINGS: 'OFFSCREEN_APPLY_TTS_SETTINGS',
      OFFSCREEN_GET_SETTINGS: 'OFFSCREEN_GET_SETTINGS',
      OFFSCREEN_START_CAPTURE: 'OFFSCREEN_START_CAPTURE',
      OFFSCREEN_STOP_CAPTURE: 'OFFSCREEN_STOP_CAPTURE',
      OFFSCREEN_ASR_RESET: 'OFFSCREEN_ASR_RESET',
      OFFSCREEN_ASR_SET_ACTIVE: 'OFFSCREEN_ASR_SET_ACTIVE',
      OFFSCREEN_ASR_CHUNK: 'OFFSCREEN_ASR_CHUNK',
      OFFSCREEN_CAPTURE_STATE: 'OFFSCREEN_CAPTURE_STATE',
      OFFSCREEN_GET_DIAGNOSTICS: 'OFFSCREEN_GET_DIAGNOSTICS',
      // popup <-> content (tabs.sendMessage)
      GET_STATE: 'GET_STATE',
      STATE_UPDATE: 'STATE_UPDATE',
      SET_TOTAL_ENABLED: 'SET_TOTAL_ENABLED',
      SET_MANUAL_ORIGINAL: 'SET_MANUAL_ORIGINAL',
      RETRY: 'RETRY',
      SETTINGS_CHANGED: 'SETTINGS_CHANGED',
      ASR_GRANT_STREAM: 'ASR_GRANT_STREAM'
    }
  };

  root.YTZH = Object.assign(root.YTZH || {}, C);
  if (typeof module === 'object' && module.exports) module.exports = C;
})(typeof globalThis !== 'undefined' ? globalThis : this);
