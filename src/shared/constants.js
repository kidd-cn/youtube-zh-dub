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

    API_BASE: 'https://open.bigmodel.cn/api/paas/v4',
    TRANSLATION_ENDPOINT: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    ASR_ENDPOINT: 'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions',
    TRANSLATION_MODEL: 'glm-4.7-flash',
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
      asrFallbackEnabled: true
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
    MAX_ERROR_LOG: 30,

    // ASR fallback
    ASR: {
      SAMPLE_RATE: 16000,
      MIN_CHUNK_MS: 3000,
      MAX_CHUNK_MS: 10000,
      SILENCE_MS: 600,
      SILENCE_RMS: 0.008,
      MIN_SPEECH_RMS: 0.004,
      MAX_LATENCY_SEC: 20,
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
      CLEAR_CACHE: 'CLEAR_CACHE',
      CACHE_STATS: 'CACHE_STATS',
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
      OFFSCREEN_START_CAPTURE: 'OFFSCREEN_START_CAPTURE',
      OFFSCREEN_STOP_CAPTURE: 'OFFSCREEN_STOP_CAPTURE',
      OFFSCREEN_ASR_RESET: 'OFFSCREEN_ASR_RESET',
      OFFSCREEN_ASR_SET_ACTIVE: 'OFFSCREEN_ASR_SET_ACTIVE',
      OFFSCREEN_ASR_CHUNK: 'OFFSCREEN_ASR_CHUNK',
      OFFSCREEN_CAPTURE_STATE: 'OFFSCREEN_CAPTURE_STATE',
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
