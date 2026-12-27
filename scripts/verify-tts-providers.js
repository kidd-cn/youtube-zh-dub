#!/usr/bin/env node
'use strict';
/*
 * Opt-in live verification for every BYOK TTS provider.
 *
 * Environment variables (all optional; each provider is skipped unless its required pair is set):
 *   MINIMAX_API_KEY + MINIMAX_GROUP_ID
 *   DOUBAO_APP_ID + DOUBAO_ACCESS_TOKEN (+ optional DOUBAO_CLUSTER, default volcano_tts)
 *   ZHIPU_API_KEY
 *   AZURE_SPEECH_KEY + AZURE_SPEECH_REGION
 *
 * Credentials are never printed. Network requests are made only for configured providers.
 */
require('../src/shared/constants.js');
const MT = require('../src/shared/multi-tts.js');

const env = process.env;
const PROVIDERS = [
  {
    id: 'minimax',
    label: 'MiniMax',
    required: ['MINIMAX_API_KEY', 'MINIMAX_GROUP_ID'],
    apply: function (base) {
      return Object.assign(base, {
        ttsProvider: 'minimax',
        minimaxApiKey: String(env.MINIMAX_API_KEY || '').trim(),
        minimaxGroupId: String(env.MINIMAX_GROUP_ID || '').trim()
      });
    }
  },
  {
    id: 'doubao',
    label: '豆包（火山引擎语音合成）',
    required: ['DOUBAO_APP_ID', 'DOUBAO_ACCESS_TOKEN'],
    any: ['DOUBAO_APP_ID', 'DOUBAO_ACCESS_TOKEN', 'DOUBAO_CLUSTER'],
    apply: function (base) {
      return Object.assign(base, {
        ttsProvider: 'doubao',
        doubaoAppId: String(env.DOUBAO_APP_ID || '').trim(),
        doubaoAccessToken: String(env.DOUBAO_ACCESS_TOKEN || '').trim(),
        doubaoCluster: String(env.DOUBAO_CLUSTER || 'volcano_tts').trim() || 'volcano_tts'
      });
    }
  },
  {
    id: 'zhipu',
    label: '智谱 GLM-TTS',
    required: ['ZHIPU_API_KEY'],
    apply: function (base) {
      return Object.assign(base, {
        ttsProvider: 'zhipu',
        zhipuApiKey: String(env.ZHIPU_API_KEY || '').trim()
      });
    }
  },
  {
    id: 'azure',
    label: 'Azure Speech',
    required: ['AZURE_SPEECH_KEY', 'AZURE_SPEECH_REGION'],
    apply: function (base) {
      return Object.assign(base, {
        ttsProvider: 'azure',
        azureSpeechKey: String(env.AZURE_SPEECH_KEY || '').trim(),
        azureRegion: String(env.AZURE_SPEECH_REGION || '').trim()
      });
    }
  }
];

function present(name) {
  return !!(env[name] && String(env[name]).trim());
}

async function main() {
  let ranAny = false;
  let failed = 0;
  for (const item of PROVIDERS) {
    const anySet = item.any ? item.any.some(present) : item.required.some(present);
    if (!anySet) {
      console.log('SKIP ' + item.label + ': set ' + item.required.join(' + ') + ' to run the live check.');
      continue;
    }
    const missing = item.required.filter(function (name) { return !present(name); });
    if (missing.length) {
      console.log('SKIP ' + item.label + ': missing ' + missing.join(' / ') + '.');
      continue;
    }
    ranAny = true;
    try {
      const settings = MT.normalizeTtsSettings(item.apply({}));
      const check = MT.validateProviderCredentials(item.id, settings);
      if (!check.ok) throw new Error(check.message || '凭据校验失败');
      const listed = await MT.getProviderVoices(item.id, settings, { timeoutMs: 6000 });
      const voice = MT.getDefaultTtsVoice(item.id);
      const blob = await MT.synthesizeNaturalTts(item.id, settings, {
        text: '你好，这是一段中文语音合成验证。',
        rate: 1,
        voiceName: voice
      }, { timeoutMs: 15000 });
      if (!blob || !blob.size) throw new Error('返回空音频');
      const voiceInfo = (listed.voices ? listed.voices.length : 0) + ' 个中文音色（' + listed.source +
        (listed.error ? '：' + listed.error : '') + '）';
      console.log('PASS ' + item.label + ': 音色 ' + voiceInfo + '；默认音色 ' + voice + '；合成 ' + blob.size + ' 字节（' + (blob.type || 'audio') + '）。');
    } catch (err) {
      failed += 1;
      console.error('FAIL ' + item.label + ': ' + ((err && err.message) || err));
    }
  }
  if (!ranAny) {
    console.log('SKIP verify:tts-providers: no provider credentials set; set any of MINIMAX_API_KEY/MINIMAX_GROUP_ID, DOUBAO_APP_ID/DOUBAO_ACCESS_TOKEN, ZHIPU_API_KEY, AZURE_SPEECH_KEY/AZURE_SPEECH_REGION.');
    return;
  }
  if (failed) process.exitCode = 1;
}

main().catch(function (err) {
  console.error('FAIL verify:tts-providers:', (err && err.message) || err);
  process.exitCode = 1;
});
