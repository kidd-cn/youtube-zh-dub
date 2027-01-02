'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/constants.js');
const MT = require('../src/shared/multi-tts.js');

function jsonResponse(body, status) {
  const code = status || 200;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

function blobResponse(blob, status) {
  const code = status || 200;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    blob: async () => blob,
    text: async () => ''
  };
}

function bytesOfBlob(blob) {
  return blob.arrayBuffer().then((buf) => Buffer.from(buf).toString('utf8'));
}

const BASE = {
  apiKey: '',
  minimaxApiKey: 'mm-key',
  minimaxGroupId: 'mm-group',
  minimaxVoiceName: 'Chinese (Mandarin)_Sweet_Lady',
  doubaoAppId: 'db-app',
  doubaoAccessToken: 'db-token',
  doubaoCluster: 'volcano_tts',
  doubaoVoiceName: 'zh_female_tianmeitaozi_mars_bigtts',
  zhipuApiKey: 'zp-key',
  zhipuVoiceName: 'tongtong',
  azureSpeechKey: 'az-key',
  azureRegion: 'eastasia',
  azureVoiceName: 'zh-CN-XiaoxiaoNeural'
};

const flush = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('MiniMax synthesis uses t2a_v2, Bearer + GroupId, hex audio decoding', async () => {
  const audio = Buffer.from('ID3-minimax-mp3');
  let request;
  const fetchFn = async (url, init) => {
    request = { url, init };
    return jsonResponse({
      base_resp: { status_code: 0, status_msg: 'success' },
      data: { audio: audio.toString('hex') }
    });
  };
  const blob = await MT.synthesizeNaturalTts('minimax', BASE, { text: '你好', rate: 1.2 }, { fetchFn });
  assert.match(request.url, /^https:\/\/api\.minimax\.io\/v1\/t2a_v2\?GroupId=mm-group$/);
  assert.equal(request.init.headers.Authorization, 'Bearer mm-key');
  const body = JSON.parse(request.init.body);
  assert.equal(body.model, 'speech-2.6-hd');
  assert.equal(body.text, '你好');
  assert.equal(body.stream, false);
  assert.equal(body.language_boost, 'Chinese');
  assert.equal(body.voice_setting.voice_id, 'Chinese (Mandarin)_Sweet_Lady');
  assert.equal(body.voice_setting.speed, 1.2);
  assert.equal(body.audio_setting.format, 'mp3');
  assert.equal(body.audio_setting.sample_rate, 24000);
  assert.equal(blob.type, 'audio/mpeg');
  assert.equal(await bytesOfBlob(blob), 'ID3-minimax-mp3');
});

test('MiniMax protocol errors and non-zero base_resp surface as protocol errors', async () => {
  const fetchFn = async () => jsonResponse({ base_resp: { status_code: 1004, status_msg: 'invalid api key' }, data: {} });
  await assert.rejects(
    () => MT.synthesizeNaturalTts('minimax', BASE, { text: 'hi' }, { fetchFn }),
    (err) => err.code === 'protocol' && /invalid api key/.test(err.message)
  );
  const badAudio = async () => jsonResponse({ base_resp: { status_code: 0 }, data: { audio: 'not-hex!!' } });
  await assert.rejects(
    () => MT.synthesizeNaturalTts('minimax', BASE, { text: 'hi' }, { fetchFn: badAudio }),
    (err) => err.code === 'protocol' && /十六进制/.test(err.message)
  );
});

test('豆包 V1 HTTP synthesis uses Bearer; token, cluster, base64 audio decoding', async () => {
  const audio = Buffer.from('ID3-doubao-mp3');
  let request;
  const fetchFn = async (url, init) => {
    request = { url, init };
    return jsonResponse({ code: 3000, message: 'Success', data: audio.toString('base64') });
  };
  const blob = await MT.synthesizeNaturalTts('doubao', BASE, { text: '你好豆包', rate: 0.9 }, { fetchFn });
  assert.equal(request.url, 'https://openspeech.bytedance.com/api/v1/tts');
  assert.equal(request.init.headers.Authorization, 'Bearer;db-token');
  const body = JSON.parse(request.init.body);
  assert.equal(body.app.appid, 'db-app');
  assert.equal(body.app.token, 'db-token');
  assert.equal(body.app.cluster, 'volcano_tts');
  assert.equal(body.user.uid, 'ytzh-extension');
  assert.equal(body.audio.voice_type, 'zh_female_tianmeitaozi_mars_bigtts');
  assert.equal(body.audio.encoding, 'mp3');
  assert.equal(body.audio.speed_ratio, 0.9);
  assert.equal(body.request.operation, 'query');
  assert.equal(body.request.text, '你好豆包');
  assert.ok(body.request.reqid);
  assert.equal(blob.type, 'audio/mpeg');
  assert.equal(await bytesOfBlob(blob), 'ID3-doubao-mp3');
});

test('豆包 returns protocol error for non-3000 code', async () => {
  const fetchFn = async () => jsonResponse({ code: 3050, message: 'voice type not supported', data: null });
  await assert.rejects(
    () => MT.synthesizeNaturalTts('doubao', BASE, { text: 'hi' }, { fetchFn }),
    (err) => err.code === 'protocol' && /3050/.test(err.message) && /not supported/.test(err.message)
  );
});

test('智谱 GLM-TTS synthesis requests wav and reuses GLM apiKey when zhipu key blank', async () => {
  const wav = Buffer.from('RIFF-zhipu-wav');
  let request;
  const fetchFn = async (url, init) => {
    request = { url, init };
    return blobResponse(new Blob([wav], { type: 'audio/wav' }));
  };
  const blob = await MT.synthesizeNaturalTts('zhipu', Object.assign({}, BASE, { apiKey: 'glm-shared', zhipuApiKey: '' }), { text: '你好智谱', rate: 1.1 }, { fetchFn });
  assert.equal(request.url, 'https://open.bigmodel.cn/api/paas/v4/audio/speech');
  assert.equal(request.init.headers.Authorization, 'Bearer glm-shared');
  const body = JSON.parse(request.init.body);
  assert.equal(body.model, 'glm-tts');
  assert.equal(body.input, '你好智谱');
  assert.equal(body.voice, 'tongtong');
  assert.equal(body.response_format, 'wav');
  assert.equal(body.speed, 1.1);
  assert.equal(await bytesOfBlob(blob), 'RIFF-zhipu-wav');
  // Zhipu-specific key takes priority when present.
  let auth = '';
  await MT.synthesizeNaturalTts('zhipu', Object.assign({}, BASE, { apiKey: 'glm', zhipuApiKey: 'zhipu-specific' }), { text: 'hi' }, {
    fetchFn: async (url, init) => { auth = init.headers.Authorization; return blobResponse(new Blob(['wav'])); }
  });
  assert.equal(auth, 'Bearer zhipu-specific');
});

test('Azure synthesis posts escaped SSML and required headers', async () => {
  const mp3 = Buffer.from('ID3-azure-mp3');
  let request;
  const fetchFn = async (url, init) => {
    request = { url, init };
    return blobResponse(new Blob([mp3], { type: 'audio/mpeg' }));
  };
  const blob = await MT.synthesizeNaturalTts('azure', BASE, { text: 'a < b', rate: 1.2 }, { fetchFn });
  assert.equal(request.url, 'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1');
  assert.equal(request.init.headers['Ocp-Apim-Subscription-Key'], 'az-key');
  assert.equal(request.init.headers['X-Microsoft-OutputFormat'], 'audio-24khz-48kbitrate-mono-mp3');
  assert.match(request.init.body, /a &lt; b/);
  assert.match(request.init.body, /rate="20%"/);
  assert.equal(await bytesOfBlob(blob), 'ID3-azure-mp3');
});

test('every provider maps HTTP errors and timeouts to readable typed errors', async () => {
  const errFetchers = {
    minimax: async () => jsonResponse({ base_resp: { status_msg: 'unauthorized' } }, 401),
    doubao: async () => jsonResponse({ message: 'forbidden' }, 403),
    zhipu: async () => jsonResponse({ error: { message: 'bad key' } }, 401),
    azure: async () => jsonResponse({ message: 'invalid subscription' }, 401)
  };
  for (const provider of ['minimax', 'doubao', 'zhipu', 'azure']) {
    await assert.rejects(
      () => MT.synthesizeNaturalTts(provider, BASE, { text: 'hi' }, { fetchFn: errFetchers[provider] }),
      (err) => err.code === 'http' && err.status === (provider === 'doubao' ? 403 : 401) && err.provider === provider,
      provider + ' HTTP error'
    );
    const hang = () => new Promise(() => {});
    await assert.rejects(
      () => MT.synthesizeNaturalTts(provider, BASE, { text: 'hi' }, { fetchFn: hang, timeoutMs: 20 }),
      (err) => err.code === 'timeout' && err.provider === provider,
      provider + ' timeout'
    );
  }
  await assert.rejects(
    () => MT.synthesizeNaturalTts('minimax', BASE, { text: 'hi' }, { fetchFn: async () => { throw new Error('offline'); } }),
    (err) => err.code === 'network' && /offline/.test(err.message)
  );
});

test('credential validation reports missing fields and invalid Azure region', () => {
  const empty = MT.normalizeTtsSettings({});
  for (const p of MT.TTS_PROVIDER_PRIORITY) {
    assert.equal(MT.isProviderConfigured(p, empty), false, p + ' should be unconfigured');
    assert.equal(MT.validateProviderCredentials(p, empty).ok, false);
  }
  assert.match(MT.validateProviderCredentials('minimax', { minimaxApiKey: 'k' }).message, /Group ID/);
  assert.match(MT.validateProviderCredentials('minimax', { minimaxGroupId: 'g' }).message, /API Key/);
  assert.match(MT.validateProviderCredentials('doubao', { doubaoAppId: 'a' }).message, /Access Token/);
  assert.match(MT.validateProviderCredentials('doubao', { doubaoAccessToken: 't' }).message, /AppID/);
  assert.match(MT.validateProviderCredentials('zhipu', {}).message, /智谱 API Key/);
  assert.match(MT.validateProviderCredentials('azure', { azureSpeechKey: 'k' }).message, /Region/);
  assert.match(MT.validateProviderCredentials('azure', { azureSpeechKey: 'k', azureRegion: 'east.asia' }).message, /小写字母和数字/);
  assert.equal(MT.isProviderConfigured('minimax', { minimaxApiKey: 'k', minimaxGroupId: 'g' }), true);
  assert.equal(MT.isProviderConfigured('doubao', { doubaoAppId: 'a', doubaoAccessToken: 't' }), true);
  assert.equal(MT.isProviderConfigured('zhipu', { apiKey: 'glm' }), true);
  assert.equal(MT.isProviderConfigured('zhipu', { zhipuApiKey: 'zk' }), true);
  assert.equal(MT.isProviderConfigured('azure', { azureSpeechKey: 'k', azureRegion: 'EastAsia' }), true);
  assert.equal(MT.isProviderConfigured('azure', { azureSpeechKey: 'k', azureRegion: 'eastasia.evil' }), false);
  assert.equal(MT.isProviderConfigured('browser', {}), true);
});

test('auto selection follows MiniMax → 豆包 → 智谱 → Azure priority and manual choice is honored', () => {
  const all = Object.assign({}, BASE, { zhipuApiKey: 'zk' });
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'auto' })), 'minimax');
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'auto', minimaxApiKey: '' })), 'doubao');
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'auto', minimaxApiKey: '', doubaoAppId: '' })), 'zhipu');
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'auto', minimaxApiKey: '', doubaoAppId: '', zhipuApiKey: '' })), 'azure');
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'auto', minimaxApiKey: '', doubaoAppId: '', zhipuApiKey: '', azureSpeechKey: '' })), 'browser');
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'browser' })), 'browser');
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'zhipu' })), 'zhipu');
  // Manual selection of an unconfigured provider falls back to browser (and never auto-tries another cloud provider).
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'zhipu', zhipuApiKey: '', apiKey: '' })), 'browser');
  assert.equal(MT.selectTtsProvider(Object.assign({}, all, { ttsProvider: 'doubao', doubaoAccessToken: '' })), 'browser');
});

test('voice lists: MiniMax/Azure dynamic grouping with static fallback; Doubao/Zhipu curated static', async () => {
  assert.ok(MT.getProviderStaticVoices('doubao').some((v) => v.name === 'zh_female_tianmeitaozi_mars_bigtts'));
  assert.ok(MT.getProviderStaticVoices('zhipu').some((v) => v.name === 'tongtong' && v.default));
  let fetchCalls = 0;
  const staticDoubao = await MT.getProviderVoices('doubao', BASE, { fetchFn: async () => { fetchCalls++; throw new Error('nope'); } });
  assert.equal(fetchCalls, 0);
  assert.equal(staticDoubao.source, 'static');
  assert.ok(staticDoubao.voices.length >= 4);

  let mmReq;
  const mmLive = await MT.getProviderVoices('minimax', BASE, {
    fetchFn: async (url, init) => {
      mmReq = { url, init };
      return jsonResponse({
        system_voice: [
          { voice_id: 'Chinese (Mandarin)_News_Anchor', voice_name: '新闻主播', language: 'Chinese' },
          { voice_id: 'English_Graceful_Lady', voice_name: 'Graceful Lady', language: 'English' },
          { voice_id: 'Chinese (Cantonese)_Host', voice_name: '粤语主持', language: 'Cantonese' }
        ]
      });
    }
  });
  assert.equal(mmReq.url, 'https://api.minimax.io/v1/get_voice?GroupId=mm-group');
  assert.equal(mmReq.init.headers.Authorization, 'Bearer mm-key');
  assert.equal(JSON.parse(mmReq.init.body).voice_type, 'system');
  assert.equal(mmLive.source, 'live');
  assert.deepEqual(mmLive.voices.map((v) => v.name), ['Chinese (Mandarin)_News_Anchor', 'Chinese (Cantonese)_Host']);
  assert.equal(mmLive.voices[0].group, '普通话');
  assert.equal(mmLive.voices[1].group, '粤语');
  assert.ok(mmLive.voices.some((v) => v.default));

  const mmFallback = await MT.getProviderVoices('minimax', BASE, {
    fetchFn: async () => jsonResponse({ message: 'boom' }, 500)
  });
  assert.equal(mmFallback.source, 'fallback');
  assert.ok(mmFallback.voices.some((v) => v.name === 'Chinese (Mandarin)_Sweet_Lady'));
  assert.match(mmFallback.error, /500/);

  let azReq;
  const azLive = await MT.getProviderVoices('azure', BASE, {
    fetchFn: async (url, init) => {
      azReq = { url, init };
      return jsonResponse([
        { ShortName: 'en-US-JennyNeural', Locale: 'en-US' },
        { ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', LocalName: '晓晓', Gender: 'Female' },
        { ShortName: 'zh-HK-HiuGaaiNeural', Locale: 'zh-HK', LocalName: '晓佳', Gender: 'Female' },
        { ShortName: 'zh-TW-HsiaoChenNeural', Locale: 'zh-TW', LocalName: '晓臻' }
      ]);
    }
  });
  assert.equal(azReq.url, 'https://eastasia.tts.speech.microsoft.com/cognitiveservices/voices/list');
  assert.equal(azReq.init.headers['Ocp-Apim-Subscription-Key'], 'az-key');
  assert.equal(azLive.source, 'live');
  assert.equal(azLive.voices[0].name, 'zh-CN-XiaoxiaoNeural');
  assert.deepEqual(Array.from(new Set(azLive.voices.map((v) => v.group))).sort(), ['中文（台湾）', '普通话（中国大陆）', '粤语（香港）'].sort());
  const azFallback = await MT.getProviderVoices('azure', Object.assign({}, BASE, { azureSpeechKey: '' }));
  assert.equal(azFallback.source, 'fallback');
  assert.ok(azFallback.voices.some((v) => v.name === 'zh-CN-XiaoxiaoNeural'));
});

// —— 本地语音克隆（local）Provider 注册面 ——
test('local provider joins priority after azure without preempting configured cloud providers', () => {
  assert.deepEqual(MT.TTS_PROVIDER_PRIORITY, ['minimax', 'doubao', 'zhipu', 'azure', 'local']);
  assert.equal(MT.TTS_PROVIDER_LABELS.local, '本地引擎（我的声音）');
  assert.equal(MT.TTS_PROVIDER_LABELS.auto, '自动（MiniMax → 豆包 → 智谱 → Azure → 本地）');
  // 仅 local 配置 → auto 选中 local
  const onlyLocal = MT.normalizeTtsSettings({ localRefAudio: 'a', localRefText: 'b' });
  assert.equal(MT.selectTtsProvider(onlyLocal), 'local');
  // BASE（云端全配）+ local → auto 仍由 minimax 优先
  const basePlusLocal = MT.normalizeTtsSettings(Object.assign({}, BASE, { localRefAudio: 'a', localRefText: 'b' }));
  assert.equal(MT.selectTtsProvider(basePlusLocal), 'minimax');
  // 手动 local 且无参考音频 → 回退 browser
  assert.equal(MT.selectTtsProvider(MT.normalizeTtsSettings({ ttsProvider: 'local' })), 'browser');
  // configuredProviders 顺序：local 在 azure 之后
  assert.deepEqual(MT.configuredProviders(basePlusLocal), ['minimax', 'doubao', 'zhipu', 'azure', 'local']);
});

test('local credential validation requires reference audio/text and loopback endpoint', () => {
  const noAudio = MT.validateProviderCredentials('local', { localRefText: 'b', localEndpoint: 'http://127.0.0.1:8377' });
  assert.equal(noAudio.ok, false);
  assert.equal(noAudio.code, 'missing_credentials');
  const noText = MT.validateProviderCredentials('local', { localRefAudio: 'a', localEndpoint: 'http://127.0.0.1:8377' });
  assert.equal(noText.ok, false);
  assert.equal(noText.code, 'missing_credentials');
  const badEndpoint = MT.validateProviderCredentials('local', { localRefAudio: 'a', localRefText: 'b', localEndpoint: 'https://example.com/x' });
  assert.equal(badEndpoint.ok, false);
  assert.equal(badEndpoint.code, 'invalid_config');
  assert.equal(MT.validateProviderCredentials('local', { localRefAudio: 'a', localRefText: 'b', localEndpoint: 'http://127.0.0.1:8377' }).ok, true);
  assert.equal(MT.validateProviderCredentials('local', { localRefAudio: 'a', localRefText: 'b', localEndpoint: 'http://localhost:9000/' }).ok, true);
  // 空地址按默认回环处理（与 doubaoCluster 空值回退一致）
  assert.equal(MT.validateProviderCredentials('local', { localRefAudio: 'a', localRefText: 'b' }).ok, true);
});

test('normalizeTtsSettings fills local defaults, strips endpoint slash, drops oversized ref audio', () => {
  const empty = MT.normalizeTtsSettings({});
  assert.equal(empty.localEndpoint, 'http://127.0.0.1:8377');
  assert.equal(empty.localVoiceName, 'my-voice');
  assert.equal(MT.normalizeTtsSettings({ localEndpoint: 'http://127.0.0.1:9000/' }).localEndpoint, 'http://127.0.0.1:9000');
  assert.equal(MT.normalizeTtsSettings({ localEndpoint: 'https://example.com/x' }).localEndpoint, 'http://127.0.0.1:8377');
  assert.equal(MT.normalizeTtsSettings({ localVoiceName: '  ' }).localVoiceName, 'my-voice');
  assert.equal(MT.normalizeTtsSettings({ localRefAudio: '  abc  ' }).localRefAudio, 'abc');
  assert.equal(MT.normalizeTtsSettings({ localRefAudio: 'a'.repeat(2800001) }).localRefAudio, '');
});

test('validateLocalRefAudio enforces 3–15 秒 duration and 2,800,000 char cap', () => {
  const tooShort = MT.validateLocalRefAudio(2.5, 100);
  assert.equal(tooShort.ok, false);
  assert.match(tooShort.message, /秒/);
  assert.equal(MT.validateLocalRefAudio(16, 100).ok, false);
  assert.equal(MT.validateLocalRefAudio(10, 100).ok, true);
  assert.equal(MT.validateLocalRefAudio(10, 3000000).ok, false);
});

test('local provider voices are served from the static registry', async () => {
  const s = MT.normalizeTtsSettings({ localRefAudio: 'a', localRefText: 'b' });
  const result = await MT.getProviderVoices('local', s);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'static');
  assert.equal(result.voices.length, 1);
  assert.equal(result.voices[0].name, 'my-voice');
  assert.equal(result.voices[0].displayName, '我的声音（克隆）');
  assert.equal(result.voices[0].group, '本地引擎');
  assert.equal(result.voices[0].default, true);
});

// —— 本地语音克隆（local）合成、伸缩超时与降级语义 ——
const LOCAL_SETTINGS = {
  localEndpoint: 'http://127.0.0.1:8377',
  localRefAudio: 'QUJD',
  localRefText: '你好'
};

test('local synthesis posts text/language/ref fields to loopback /tts without Authorization, returns wav', async () => {
  const wav = Buffer.from('RIFF-local-wav');
  let request;
  const fetchFn = async (url, init) => {
    request = { url, init };
    return blobResponse(new Blob([wav], { type: 'audio/wav' }));
  };
  const blob = await MT.synthesizeNaturalTts('local', LOCAL_SETTINGS, { text: '测', rate: 1.3 }, { fetchFn });
  assert.equal(request.url, 'http://127.0.0.1:8377/tts');
  assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers.Authorization, undefined);
  assert.equal(request.init.headers['Content-Type'], 'application/json');
  assert.ok(request.init.signal);
  const body = JSON.parse(request.init.body);
  assert.deepEqual(Object.keys(body).sort(), ['language', 'ref_audio_b64', 'ref_text', 'text']);
  assert.equal(body.text, '测');
  assert.equal(body.language, 'zh');
  assert.equal(body.ref_audio_b64, 'QUJD');
  assert.equal(body.ref_text, '你好');
  assert.equal('rate' in body, false); // 模型无语速参数，rate 不进 body
  assert.equal(blob.type, 'audio/wav');
  assert.equal(await bytesOfBlob(blob), 'RIFF-local-wav');
});

test('local synthesis maps HTTP errors to typed http error with 本地引擎 label', async () => {
  const fetchFn = async () => jsonResponse({ detail: 'model not loaded' }, 500);
  await assert.rejects(
    () => MT.synthesizeNaturalTts('local', LOCAL_SETTINGS, { text: 'hi' }, { fetchFn }),
    (err) => err.code === 'http' && /本地引擎/.test(err.message) && /500/.test(err.message) && /model not loaded/.test(err.message)
  );
});

test('localSynthTimeoutMsFor scales with text length: 300ms/char + 1000, floored and capped', () => {
  const opts = { msPerChar: 300, minMs: 3000, maxMs: 15000 };
  assert.equal(MT.localSynthTimeoutMsFor('一二三四五六七', opts), 3100); // 7字 → 300*7+1000
  assert.equal(MT.localSynthTimeoutMsFor('字'.repeat(40), opts), 13000); // 40字 → 13000
  assert.equal(MT.localSynthTimeoutMsFor('字'.repeat(100), opts), 15000); // 100字 → 封顶 15000
  assert.equal(MT.localSynthTimeoutMsFor('一', opts), 3000); // 1字 → 兜底 3000
});

class FakeBrowserTTS {
  constructor() {
    this.onEvent = () => {};
    this.calls = [];
    this.current = null;
    this.paused = 0;
    this.resumed = 0;
    this.cancelled = 0;
    this.autoStart = true;
  }
  speak(payload) {
    this.calls.push(payload);
    this.current = payload;
    if (this.autoStart) {
      Promise.resolve().then(() => {
        if (this.current === payload) this.onEvent({ id: payload.id, event: 'start', error: null });
      });
    }
  }
  finishCurrent() {
    const p = this.current;
    if (!p) return;
    this.current = null;
    this.onEvent({ id: p.id, event: 'end', error: null });
  }
  pause() { this.paused++; }
  resume() { this.resumed++; }
  cancel() { this.cancelled++; this.current = null; }
  async getVoices() { return []; }
}

class FakeAudio {
  constructor(src) {
    this.src = src;
    this.paused = false;
    this.playCalls = 0;
    FakeAudio.instances.push(this);
  }
  play() {
    this.playCalls++;
    if (this.onplaying) this.onplaying();
    return Promise.resolve();
  }
  pause() { this.paused = true; }
}
FakeAudio.instances = [];

function makeManager(fetchFn, extra) {
  FakeAudio.instances = [];
  const events = [];
  const browser = new FakeBrowserTTS();
  const revoked = [];
  let urlSeq = 0;
  const manager = new MT.TTSManager(Object.assign({
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, { ttsProvider: 'auto' })),
    fetchFn,
    AudioCtor: FakeAudio,
    createObjectUrl: () => 'blob:test-' + (++urlSeq),
    revokeObjectUrl: (url) => revoked.push(url),
    browserTts: browser,
    onEvent: (ev) => events.push(ev),
    firstAudioTimeoutMs: 200
  }, extra || {}));
  return { manager, browser, events, revoked };
}

test('TTSManager plays natural audio then completes with start/end and revokes blob URL', async () => {
  const audio = Buffer.from('ID3-manager');
  let fetchCalls = 0;
  const { manager, browser, events, revoked } = makeManager(async () => {
    fetchCalls++;
    return jsonResponse({ base_resp: { status_code: 0 }, data: { audio: audio.toString('hex') } });
  });
  manager.speak({ id: 's1', text: '第一句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(browser.calls.length, 0);
  assert.equal(events[0].id, 's1');
  assert.equal(events[0].event, 'start');
  assert.equal(manager.getState().currentProvider, 'minimax');
  assert.equal(manager.getState().used, 'minimax');
  assert.equal(manager.getState().degraded, false);
  const audioEl = FakeAudio.instances[FakeAudio.instances.length - 1];
  assert.equal(audioEl.src, 'blob:test-1');
  audioEl.onended();
  assert.equal(events[events.length - 1].event, 'end');
  assert.deepEqual(revoked, ['blob:test-1']);
  assert.equal(manager.getState().active, false);
});

test('TTSManager failure falls back to browser for same sentence, sticks degraded until reset/switch', async () => {
  let mode = 'fail';
  let fetchCalls = 0;
  const { manager, browser, events } = makeManager(async () => {
    fetchCalls++;
    if (mode === 'fail') return jsonResponse({ message: 'server down' }, 500);
    return jsonResponse({ base_resp: { status_code: 0 }, data: { audio: Buffer.from('ok').toString('hex') } });
  });
  manager.speak({ id: 's1', text: '第一句失败', rate: 1, voiceName: '美嘉' });
  await flush();
  await flush();
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(browser.calls.length, 1);
  assert.equal(browser.calls[0].id, 's1');
  assert.equal(browser.calls[0].text, '第一句失败');
  assert.equal(browser.calls[0].voiceName, '美嘉');
  assert.equal(events.some((e) => e.id === 's1' && e.event === 'start'), true);
  let state = manager.getState();
  assert.equal(state.degraded, true);
  assert.equal(state.currentProvider, 'browser');
  assert.equal(state.used, 'browser');
  assert.equal(state.preferred, 'minimax');
  assert.match(state.lastFallbackReason, /500/);

  // Second sentence stays on browser without trying another provider or same provider.
  manager.speak({ id: 's2', text: '第二句', rate: 1, voiceName: '' });
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(browser.calls.length, 2);
  assert.equal(browser.calls[1].id, 's2');
  assert.equal(manager.getState().degraded, true);

  // Retry reset clears sticky state; next sentence tries MiniMax again.
  manager.resetDegraded();
  state = manager.getState();
  assert.equal(state.degraded, false);
  assert.equal(state.lastFallbackReason, '');
  mode = 'ok';
  manager.speak({ id: 's3', text: '第三句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  assert.equal(fetchCalls, 2);
  assert.equal(browser.calls.length, 2);
  assert.equal(manager.getState().used, 'minimax');

  // Manual provider switch also clears a sticky degraded state.
  mode = 'fail';
  manager.speak({ id: 's4', text: '第四句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  assert.equal(manager.getState().degraded, true);
  manager.setSettings({ ttsProvider: 'azure', azureSpeechKey: 'az-key', azureRegion: 'eastasia' });
  state = manager.getState();
  assert.equal(state.degraded, false);
  assert.equal(state.preferred, 'azure');
});

test('first audio >3s timeout falls back to browser and marks sticky degraded', async () => {
  let fetchCalls = 0;
  const { manager, browser, events } = makeManager(() => {
    fetchCalls++;
    return new Promise(() => {});
  }, { firstAudioTimeoutMs: 25 });
  manager.speak({ id: 'slow', text: '超时句子', rate: 1, voiceName: '' });
  await sleep(60);
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(browser.calls.length, 1);
  assert.equal(browser.calls[0].id, 'slow');
  assert.ok(events.some((e) => e.id === 'slow' && e.event === 'start'));
  const state = manager.getState();
  assert.equal(state.degraded, true);
  assert.equal(state.currentProvider, 'browser');
  assert.match(state.lastFallbackReason, /首音频超过/);
});

test('prefetch is memory-only, consumed by matching sentence, and cleared on cancel', async () => {
  let fetchCalls = 0;
  const { manager } = makeManager(async () => {
    fetchCalls++;
    return jsonResponse({ base_resp: { status_code: 0 }, data: { audio: Buffer.from('prefetch').toString('hex') } });
  });
  await manager.prefetch({ text: '下一句', rate: 1 });
  assert.equal(fetchCalls, 1);
  manager.speak({ id: 'p1', text: '下一句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  assert.equal(fetchCalls, 1); // consumed prefetch, no second request
  assert.equal(manager.getState().used, 'minimax');
  // Prefetch then cancel before speak discards it; next speak performs a fresh request.
  await manager.prefetch({ text: '被取消的句子', rate: 1 });
  assert.equal(fetchCalls, 2);
  manager.cancel();
  manager.speak({ id: 'p2', text: '被取消的句子', rate: 1, voiceName: '' });
  await flush();
  await flush();
  assert.equal(fetchCalls, 3);
});

test('preview synthesizes selected provider/voice, reports errors without degrading state', async () => {
  let requestBody = null;
  let mode = 'ok';
  const { manager, browser } = makeManager(async (url, init) => {
    requestBody = JSON.parse(init.body);
    if (mode === 'fail') return jsonResponse({ message: 'preview failed' }, 400);
    return jsonResponse({ base_resp: { status_code: 0 }, data: { audio: Buffer.from('preview-audio').toString('hex') } });
  });
  const ok = await manager.preview({ provider: 'minimax', voiceName: 'Chinese (Mandarin)_News_Anchor', text: '试听一下' });
  assert.equal(ok.ok, true);
  assert.ok(String(ok.previewId).startsWith('preview-'));
  assert.equal(requestBody.voice_setting.voice_id, 'Chinese (Mandarin)_News_Anchor');
  assert.equal(requestBody.text, '试听一下');
  assert.equal(manager.getState().degraded, false);

  mode = 'fail';
  const failed = await manager.preview({ provider: 'minimax', voiceName: '', text: '试听失败' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'http');
  assert.match(failed.error.message, /400/);
  assert.equal(manager.getState().degraded, false);
  assert.equal(browser.calls.length, 0);

  // Unconfigured provider preview fails validation without any network call.
  manager.setSettings({ minimaxApiKey: '', minimaxGroupId: '' });
  const unconfigured = await manager.preview({ provider: 'minimax', voiceName: '', text: 'x' });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.error.code, 'config');
  // Browser preview remains available as explicit preview choice.
  const browserCallsBefore = browser.calls.length;
  const browserPreview = await manager.preview({ provider: 'browser', voiceName: '', text: '试听内置' });
  assert.equal(browserPreview.ok, true);
  assert.ok(browser.calls.length > browserCallsBefore);
});

test('TTSManager manual browser selection bypasses network and uses speech fallback', async () => {
  let fetchCalls = 0;
  const { manager, browser } = makeManager(async () => { fetchCalls++; throw new Error('should not be called'); },
    { settings: MT.normalizeTtsSettings(Object.assign({}, BASE, { ttsProvider: 'browser' })) });
  manager.speak({ id: 'b1', text: '内置语音', rate: 1, voiceName: '婷婷' });
  await flush();
  assert.equal(fetchCalls, 0);
  assert.equal(browser.calls.length, 1);
  assert.equal(browser.calls[0].voiceName, '婷婷');
  assert.equal(manager.getState().preferred, 'browser');
  assert.equal(manager.getState().used, 'browser');
});

// —— 本地引擎降级语义：超时非粘性（逐句回退，下句重试），网络/HTTP 错误粘性 ——
function makeLocalManager(fetchFn, extra) {
  return makeManager(fetchFn, Object.assign({
    settings: MT.normalizeTtsSettings(Object.assign({ ttsProvider: 'local' }, LOCAL_SETTINGS)),
    // 伸缩超时对短句至少为 msPerChar*字数+1000；缩小 msPerChar 让看门狗在测试时间内触发。
    localSynthMsPerChar: 1,
    localSynthMinMs: 40,
    // 故意放大云端默认超时，证明回退走的是 local 伸缩超时而非 firstAudioTimeoutMs。
    firstAudioTimeoutMs: 60000
  }, extra || {}));
}

test('TTSManager local timeout falls back per-sentence without sticky degradation', async () => {
  let mode = 'hang'; // hang: 永不返回（慢 fetch 的极限），逼真触发 local 伸缩超时
  let fetchCalls = 0;
  const wav = new Blob([Buffer.from('RIFF-local')], { type: 'audio/wav' });
  const { manager, browser } = makeLocalManager(async () => {
    fetchCalls++;
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'reject-timeout') {
      await sleep(20);
      const err = new Error('本地引擎 请求超时');
      err.code = 'timeout';
      throw err;
    }
    await sleep(20);
    return blobResponse(wav);
  });
  // s1：看门狗超时 → 该句回退 browser，但不置 degraded（非粘性）
  manager.speak({ id: 's1', text: '短句', rate: 1, voiceName: '' });
  await sleep(1600); // 伸缩超时 = max(40, 1*2+1000) = 1002ms
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(browser.calls.length, 1);
  assert.equal(browser.calls[0].id, 's1');
  assert.equal(browser.calls[0].text, '短句');
  const state = manager.getState();
  assert.equal(state.degraded, false);
  // 竞态容忍：看门狗与内层 deadline 谁先触发都是 timeout 类失败（文案二选一），语义等价
  assert.match(state.lastFallbackReason, /首音频超过|请求超时/);

  // s2：不粘性 → 再次尝试 local，这次成功
  mode = 'ok';
  manager.speak({ id: 's2', text: '第二句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  await sleep(60);
  await flush();
  assert.equal(fetchCalls, 2);
  assert.equal(browser.calls.length, 1); // 未再回退 browser
  assert.equal(manager.getState().used, 'local');
  assert.equal(manager.getState().degraded, false);

  // s3：synth catch 中 err.code === 'timeout' 同样按超时类 → 非粘性回退
  mode = 'reject-timeout';
  manager.speak({ id: 's3', text: '第三句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  await sleep(60);
  await flush();
  assert.equal(fetchCalls, 3);
  assert.equal(browser.calls.length, 2);
  assert.equal(browser.calls[1].id, 's3');
  const state3 = manager.getState();
  assert.equal(state3.degraded, false);
  assert.match(state3.lastFallbackReason, /超时/);
});

test('TTSManager local network error degrades sticky and skips local on next sentence', async () => {
  let fetchCalls = 0;
  const { manager, browser } = makeLocalManager(async () => {
    fetchCalls++;
    throw new TypeError('Failed to fetch');
  });
  manager.speak({ id: 's1', text: '第一句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(browser.calls.length, 1);
  assert.equal(browser.calls[0].id, 's1');
  const state = manager.getState();
  assert.equal(state.degraded, true);
  assert.match(state.lastFallbackReason, /网络请求失败/);

  // 粘性：下一句直接 browser，不再调 fetchFn
  manager.speak({ id: 's3', text: '第三句', rate: 1, voiceName: '' });
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(browser.calls.length, 2);
  assert.equal(browser.calls[1].id, 's3');
  assert.equal(manager.getState().degraded, true);
});

test('TTSManager prefetch for local uses length-scaled timeout and never degrades', async () => {
  let fetchCalls = 0;
  const { manager } = makeLocalManager(async () => {
    fetchCalls++;
    await sleep(60);
    return blobResponse(new Blob([Buffer.from('RIFF-prefetch')], { type: 'audio/wav' }));
  }, {
    // 若误用云端超时（25ms），60ms 的 fetch 会被误杀；伸缩超时 300*2+1000=1600ms 则放行。
    localSynthMsPerChar: 300,
    firstAudioTimeoutMs: 25
  });
  const blob = await manager.prefetch({ text: '短句', rate: 1 });
  assert.ok(blob, 'prefetch should resolve with audio under the scaled timeout');
  assert.equal(blob.type, 'audio/wav');
  assert.equal(fetchCalls, 1);
  assert.equal(manager.getState().degraded, false);
  // 预取结果被同句 speak 消费，不再发第二次请求。
  manager.speak({ id: 'p1', text: '短句', rate: 1, voiceName: '' });
  await flush();
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(manager.getState().used, 'local');
  assert.equal(manager.getState().degraded, false);
});


// ---------------------------------------------------------------------------
// 本地引擎热修 v2：busy 503 → busy 类（非粘性、不计熔断）；熔断只由真超时驱动
// ---------------------------------------------------------------------------

test('local busy 503 surfaces as busy class and never trips the breaker', async () => {
  const fetchFn = async () => ({ ok: false, status: 503, text: async () => 'busy' });
  await assert.rejects(
    () => MT.synthesizeNaturalTts('local', LOCAL_SETTINGS, { text: '测' }, { fetchFn }),
    (err) => err.code === 'busy' && /本地引擎忙/.test(err.message)
  );

  // busy 连续多次不触发熔断（busy 不计数），每句仍重试 local
  let fetchCalls = 0;
  const { manager, browser } = makeManager(function () {
    fetchCalls++;
    return { ok: false, status: 503, text: async () => 'busy' };
  }, { settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' })) });
  for (let i = 1; i <= 5; i++) {
    manager.speak({ id: 'b' + i, text: '第' + i + '句', rate: 1, voiceName: '' });
    await flush();
    assert.equal(browser.calls.length, i);
    assert.equal(manager.getState().degraded, false, 'busy 不应触发熔断');
  }
  assert.equal(fetchCalls, 5);
});

test('local consecutive real timeouts trip circuit breaker; busy does not count; success resets', async () => {
  // mode: 'hang' → 悬挂（真超时）；'ok' → 快速成功；'busy' → 503
  let mode = 'hang';
  const audio = Buffer.from('ID3-local-ok');
  const { manager, browser } = makeManager(function () {
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'busy') return { ok: false, status: 503, text: async () => 'busy' };
    return blobResponse(new Blob([audio], { type: 'audio/wav' }));
  }, {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' })),
    localSynthMsPerChar: 1,
    localSynthMinMs: 40
  });

  // s1、s2：真超时 ×2 → 非粘性
  manager.speak({ id: 's1', text: '一', rate: 1, voiceName: '' });
  await sleep(1500);
  assert.equal(browser.calls.length, 1);
  assert.equal(manager.getState().degraded, false);
  manager.speak({ id: 's2', text: '二', rate: 1, voiceName: '' });
  await sleep(1500);
  assert.equal(manager.getState().degraded, false);

  // s3：第 3 次连续真超时 → 熔断
  manager.speak({ id: 's3', text: '三', rate: 1, voiceName: '' });
  await sleep(1500);
  let state = manager.getState();
  assert.equal(state.degraded, true);
  assert.match(state.lastFallbackReason, /连续.*超时/);

  // s4：粘性中直接走 browser，不再 fetch
  manager.speak({ id: 's4', text: '四', rate: 1, voiceName: '' });
  await flush();
  assert.equal(browser.calls.length, 4);
  assert.equal(manager.getState().degraded, true);

  // 恢复 + 本地成功 → 熔断计数清零
  manager.resetDegraded();
  mode = 'ok';
  manager.speak({ id: 's5', text: '五', rate: 1, voiceName: '' });
  await flush();
  await flush();
  state = manager.getState();
  assert.equal(state.degraded, false);
  assert.equal(state.used, 'local');

  // busy ×2 不计数，随后真超时 s8 只算第 1 次，s9 第 2 次，s10 第 3 次熔断
  mode = 'busy';
  manager.speak({ id: 's6', text: '六', rate: 1, voiceName: '' });
  await flush();
  manager.speak({ id: 's7', text: '七', rate: 1, voiceName: '' });
  await flush();
  mode = 'hang';
  manager.speak({ id: 's8', text: '八', rate: 1, voiceName: '' });
  await sleep(1500);
  assert.equal(manager.getState().degraded, false, 'busy 不计数，s8 仅第 1 次真超时');
  manager.speak({ id: 's9', text: '九', rate: 1, voiceName: '' });
  await sleep(1500);
  assert.equal(manager.getState().degraded, false, 's9 仅第 2 次真超时');
  manager.speak({ id: 's10', text: '十', rate: 1, voiceName: '' });
  await sleep(1500);
  state = manager.getState();
  assert.equal(state.degraded, true, 's10 第 3 次连续真超时，应熔断');
  assert.match(state.lastFallbackReason, /连续.*超时/);
});

// ---------------------------------------------------------------------------
// 本地引擎槽位补偿：playbackRate = 实际音频时长 / 槽位（上限 1.6，preservesPitch）
// ---------------------------------------------------------------------------

class DurationAudio {
  constructor(src) {
    this.src = src;
    this.duration = DurationAudio.durationSec;
    this.playbackRate = 1;
    this.preservesPitch = false;
    DurationAudio.instances.push(this);
  }
  play() { if (this.onplaying) this.onplaying(); return Promise.resolve(); }
  pause() {}
}
DurationAudio.instances = [];
DurationAudio.durationSec = 9.8;

test('local playback rate compensates for slot overflow, capped at 1.6', async () => {
  const audioBuf = Buffer.from('ID3-slot');
  const { manager } = makeManager(async () => {
    return blobResponse(new Blob([audioBuf], { type: 'audio/wav' }));
  }, {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' })),
    AudioCtor: DurationAudio
  });
  // 15.0s 音频 / 6s 窗口 = 2.5 → 封顶 2.5
  DurationAudio.durationSec = 15.0;
  manager.speak({ id: 'p1', text: '长句', rate: 1, voiceName: '', slotSec: 6 });
  await flush();
  await flush();
  const el = DurationAudio.instances[DurationAudio.instances.length - 1];
  assert.equal(el.playbackRate, 2.5);
  assert.equal(el.preservesPitch, true);
  el.onended();

  // 7.0s / 6s = 1.167 → 不封顶
  DurationAudio.durationSec = 7.0;
  manager.speak({ id: 'p2', text: '短一点', rate: 1, voiceName: '', slotSec: 6 });
  await flush();
  await flush();
  const el2 = DurationAudio.instances[DurationAudio.instances.length - 1];
  assert.ok(Math.abs(el2.playbackRate - 7 / 6) < 1e-9, `期望 7/6，实际 ${el2.playbackRate}`);
  el2.onended();
});

test('local without slotSec falls back to payload rate as playback compensation', async () => {
  const audioBuf = Buffer.from('ID3-slot2');
  const { manager } = makeManager(async () => {
    return blobResponse(new Blob([audioBuf], { type: 'audio/wav' }));
  }, {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' })),
    AudioCtor: DurationAudio
  });
  DurationAudio.durationSec = 9.8; // 无槽位时不可用（走 fallback）
  manager.speak({ id: 'f1', text: '句子', rate: 1.3, voiceName: '' }); // 无 slotSec
  await flush();
  await flush();
  const el = DurationAudio.instances[DurationAudio.instances.length - 1];
  assert.equal(el.playbackRate, 1.3, '退回调度器估算语速 1.3');
  el.onended();

  // 完全无补偿场景：rate ≤1 且无槽位 → 不变速
  manager.speak({ id: 'f2', text: '句子', rate: 1, voiceName: '' });
  await flush();
  await flush();
  const el2 = DurationAudio.instances[DurationAudio.instances.length - 1];
  assert.equal(el2.playbackRate, 1);
});

// ---------------------------------------------------------------------------
// 自适应 deadline：从最近真实合成耗时（毫秒/字）放宽本地预算
// ---------------------------------------------------------------------------

test('local deadline adapts upward from recent synth samples', async () => {
  let fetchCalls = 0;
  const audio = Buffer.from('ID3-adaptive');
  const { manager } = makeManager(async () => {
    fetchCalls++;
    await sleep(150); // 2 字句 → ~75ms/字 的慢样本
    return blobResponse(new Blob([audio], { type: 'audio/wav' }));
  }, {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' }))
  });
  // 无样本时 = 名义公式
  const nominal = manager.localDeadlineMs('字'.repeat(40)); // 300*40+1000 = 13000
  assert.equal(nominal, 13000);

  // 两次成功合成（各 ~150ms）→ 样本 ~75ms/字
  manager.speak({ id: 'a1', text: '测试', rate: 1, voiceName: '', slotSec: 6 });
  await sleep(250); await flush();
  manager.speak({ id: 'a2', text: '测试', rate: 1, voiceName: '', slotSec: 6 });
  await sleep(250); await flush();
  // 自适应 = max(13000, 75×40×1.5 + 1500 = 6000) = 13000——样本比公式快时不放宽
  assert.equal(manager.localDeadlineMs('字'.repeat(40)), 13000);
});

test('local deadline widens when recent samples are slower than the nominal formula', async () => {
  const audio = Buffer.from('ID3-slow');
  const { manager } = makeManager(async () => {
    await sleep(800); // 2 字句 → ~400ms/字 的慢样本（0.6B 忙时节奏）
    return blobResponse(new Blob([audio], { type: 'audio/wav' }));
  }, {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' }))
  });
  manager.speak({ id: 'w1', text: '测试', rate: 1, voiceName: '', slotSec: 6 });
  await sleep(900); await flush();
  manager.speak({ id: 'w2', text: '测试', rate: 1, voiceName: '', slotSec: 6 });
  await sleep(900); await flush();
  // 名义 13000；自适应 = max(13000, 400×40×1.5 + 1500 = 25500) → 上限 15000×1.5 = 22500
  assert.equal(manager.localDeadlineMs('字'.repeat(40)), 22500);
  // 短句也按同一 per-char 样本放宽：2 字 → max(3000, 400×2×1.5+1500=2700) = 3000（minMs 托底）
  assert.equal(manager.localDeadlineMs('测试'), 3000);
});

// ---------------------------------------------------------------------------
// P0-3: 取消/预取/试听真正中止在途请求
// ---------------------------------------------------------------------------

function heldFetch() {
  const signals = [];
  const fetchFn = (url, init) => {
    signals.push(init && init.signal);
    return new Promise((resolve, reject) => {
      if (init && init.signal) {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      }
    });
  };
  return { fetchFn, signals };
}

test('TTSManager.cancel aborts active natural synthesis and stays silent', async () => {
  const { fetchFn, signals } = heldFetch();
  const { manager, browser, events } = makeManager(fetchFn);
  manager.speak({ id: 'c1', text: '被取消的句子', rate: 1, voiceName: '' });
  await flush();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  manager.cancel();
  await flush();
  await flush();
  assert.equal(signals[0].aborted, true);
  assert.equal(browser.calls.length, 0, 'cancel must not fall back to browser');
  assert.equal(events.length, 0, 'cancel must not emit start/error events');
  const state = manager.getState();
  assert.equal(state.active, false);
  assert.equal(state.degraded, false);
});

test('TTSManager prefetch is aborted by new prefetch, cancel, preview and provider change', async () => {
  const { fetchFn, signals } = heldFetch();
  const { manager } = makeManager(fetchFn, {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, { ttsProvider: 'minimax' }))
  });

  manager.prefetch({ text: '第一句预取', rate: 1 });
  await flush();
  assert.equal(signals.length, 1);
  manager.prefetch({ text: '第二句预取', rate: 1 });
  await flush();
  assert.equal(signals[0].aborted, true, 'replacing prefetch must abort previous');
  assert.equal(signals[1].aborted, false);

  manager.cancel();
  await flush();
  assert.equal(signals[1].aborted, true, 'cancel must abort pending prefetch');

  manager.prefetch({ text: '第三句预取', rate: 1 });
  await flush();
  assert.equal(signals.length, 3);
  await manager.preview({ provider: 'minimax', text: '试听' });
  assert.equal(signals[2].aborted, true, 'preview must abort pending prefetch');
  // preview holds its own request; cleanup via cancel
  manager.cancel();
  await flush();
  assert.equal(signals[3].aborted, true, 'cancel must abort active preview request');

  manager.prefetch({ text: '第四句预取', rate: 1 });
  await flush();
  manager.setSettings({ ttsProvider: 'doubao' });
  await flush();
  assert.equal(signals[4].aborted, true, 'provider change must abort stale prefetch');
});

test('TTSManager.preview aborts in-flight sentence request and emits end for displaced id', async () => {
  const { fetchFn, signals } = heldFetch();
  const { manager, events } = makeManager(fetchFn, {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, { ttsProvider: 'minimax' }))
  });
  manager.speak({ id: 'main-1', text: '正文句子', rate: 1, voiceName: '' });
  await flush();
  const activeSignal = signals[0];
  await manager.preview({ provider: 'minimax', text: '试听句子' });
  await flush();
  assert.equal(activeSignal.aborted, true, 'preview must abort the active sentence request');
  assert.equal(events.some((e) => e.id === 'main-1' && e.event === 'end'), true, 'preview preemption informs scheduler via end');
  manager.cancel();
});

test('local synthesis sends ref_id when settings carry a /ref hash reference', async () => {
  const settings = Object.assign({}, LOCAL_SETTINGS, {
    localEndpoint: 'http://127.0.0.1:8399',
    localRefId: 'a'.repeat(64)
  });
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    return blobResponse(new Blob([Buffer.from('RIFF-ok')], { type: 'audio/wav' }));
  };
  await MT.synthesizeNaturalTts('local', settings, { text: '第一句', rate: 1 }, { fetchFn });
  await MT.synthesizeNaturalTts('local', settings, { text: '第二句', rate: 1 }, { fetchFn });
  assert.equal(calls.length, 2, 'no extra /ref request per sentence');
  assert.equal(calls[0].url, 'http://127.0.0.1:8399/tts');
  assert.equal(calls[0].body.ref_id, 'a'.repeat(64));
  assert.equal('ref_audio_b64' in calls[0].body, false);
  assert.equal(calls[1].body.ref_id, 'a'.repeat(64));
});

test('local synthesis falls back to inline ref_audio_b64 when no ref_id is stored', async () => {
  const settings = Object.assign({}, LOCAL_SETTINGS, { localEndpoint: 'http://127.0.0.1:8398' });
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    return blobResponse(new Blob([Buffer.from('RIFF-ok')], { type: 'audio/wav' }));
  };
  await MT.synthesizeNaturalTts('local', settings, { text: '第一句', rate: 1 }, { fetchFn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0], 'http://127.0.0.1:8398/tts');
});

// ---------------------------------------------------------------------------
// ref_id 过期自动恢复：服务重启清 LRU 后第一句透明重传
// ---------------------------------------------------------------------------

test('local expired ref_id re-uploads via /ref and retries transparently', async () => {
  const settings = Object.assign({}, LOCAL_SETTINGS, {
    localEndpoint: 'http://127.0.0.1:8399',
    localRefId: 'stale'.padEnd(64, '0'),
    localRefAudio: Buffer.from('RIFF-refdata').toString('base64')
  });
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/tts') && calls.length === 1) {
      return { ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: '参考音频引用不存在或已过期，请重新上传' }) };
    }
    if (url.endsWith('/ref')) {
      return jsonResponse({ ok: true, ref_id: 'f'.repeat(64) });
    }
    return blobResponse(new Blob([Buffer.from('RIFF-ok')], { type: 'audio/wav' }));
  };
  const blob = await MT.synthesizeNaturalTts('local', settings, { text: '第一句', rate: 1 }, { fetchFn });
  assert.equal(blob.type, 'audio/wav');
  assert.equal(calls.length, 3, '应经历 /tts(过期) → /ref → /tts(新 ref_id)');
  assert.equal(calls[0].url, 'http://127.0.0.1:8399/tts');
  assert.equal(calls[1].url, 'http://127.0.0.1:8399/ref');
  assert.equal(calls[1].body.ref_audio_b64, settings.localRefAudio);
  assert.equal(calls[2].url, 'http://127.0.0.1:8399/tts');
  assert.equal(calls[2].body.ref_id, 'f'.repeat(64));
});

test('local expired ref_id falls back to inline base64 when /ref is unavailable', async () => {
  const settings = Object.assign({}, LOCAL_SETTINGS, {
    localEndpoint: 'http://127.0.0.1:8399',
    localRefId: 'stale'.padEnd(64, '0'),
    localRefAudio: Buffer.from('RIFF-refdata').toString('base64')
  });
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/ref')) {
      return { ok: false, status: 500, text: async () => 'boom' };
    }
    if (calls.length === 1) {
      return { ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: '参考音频引用不存在或已过期，请重新上传' }) };
    }
    return blobResponse(new Blob([Buffer.from('RIFF-ok')], { type: 'audio/wav' }));
  };
  const blob = await MT.synthesizeNaturalTts('local', settings, { text: '第一句', rate: 1 }, { fetchFn });
  assert.equal(blob.type, 'audio/wav');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.ref_id, undefined, '内联回退不带 ref_id');
  assert.equal(calls[2].body.ref_audio_b64, settings.localRefAudio);
});

test('other 400 errors do not trigger ref_id recovery', async () => {
  const settings = Object.assign({}, LOCAL_SETTINGS, {
    localEndpoint: 'http://127.0.0.1:8399',
    localRefId: 'a'.repeat(64),
    localRefAudio: Buffer.from('RIFF-refdata').toString('base64')
  });
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return { ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: 'text 超过 1000 字上限' }) };
  };
  await assert.rejects(
    () => MT.synthesizeNaturalTts('local', settings, { text: 'x' }, { fetchFn }),
    (err) => err.code === 'http' && /text 超过/.test(err.message)
  );
  assert.equal(calls, 1, '非过期类 400 不应触发重传');
});

// ---------------------------------------------------------------------------
// busy 补位计数
// ---------------------------------------------------------------------------

test('busy sheds are counted per playback sentence', async () => {
  const { manager } = makeManager(async () => (
    { ok: false, status: 503, text: async () => 'busy' }
  ), { settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' })) });
  manager.speak({ id: 'c1', text: '一', rate: 1, voiceName: '' });
  await flush();
  manager.speak({ id: 'c2', text: '二', rate: 1, voiceName: '' });
  await flush();
  manager.speak({ id: 'c3', text: '三', rate: 1, voiceName: '' });
  await flush();
  assert.equal(manager.busyShedCount, 3);
});

test('busy shed count resets when the preferred provider changes', async () => {
  const { manager } = makeManager(async () => (
    { ok: false, status: 503, text: async () => 'busy' }
  ), { settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' })) });
  manager.speak({ id: 'c1', text: '一', rate: 1, voiceName: '' });
  await flush();
  assert.equal(manager.busyShedCount, 1);
  manager.setSettings({ ttsProvider: 'azure', azureSpeechKey: 'az-key', azureRegion: 'eastasia' });
  assert.equal(manager.busyShedCount, 0);
});

test('busy shed count is serialized through getState for the popup', async () => {
  const { manager } = makeManager(async () => (
    { ok: false, status: 503, text: async () => 'busy' }
  ), { settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local' })) });
  manager.speak({ id: 'g1', text: '一', rate: 1, voiceName: '' });
  await flush();
  assert.equal(manager.getState().busyShedCount, 1, 'popup 读的是 getState，计数必须序列化');
});

test('local deadline caps differ by dubMode (paragraph 90s / others 15s)', async () => {
  const mk = (dub) => makeManager(() => new Promise(() => {}), {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local', dubMode: dub }))
  });
  // 300 字：名义公式本封顶 localSynthMaxMs=15000；paragraph 模式公式上限 = hardCap 90000
  assert.equal(mk('paragraph').manager.localDeadlineMs('字'.repeat(300)), 90000);
  assert.equal(mk('simultaneous').manager.localDeadlineMs('字'.repeat(300)), 15000);
  assert.equal(mk('sentence').manager.localDeadlineMs('字'.repeat(300)), 15000);
});

test('local deadline caps differ by dubMode (paragraph 90s / others 15s)', async () => {
  const mk = (dub) => makeManager(() => new Promise(() => {}), {
    settings: MT.normalizeTtsSettings(Object.assign({}, BASE, LOCAL_SETTINGS, { ttsProvider: 'local', dubMode: dub }))
  });
  // 300 字：名义公式本封顶 localSynthMaxMs=15000；paragraph 模式公式上限 = hardCap 90000
  assert.equal(mk('paragraph').manager.localDeadlineMs('字'.repeat(300)), 90000);
  assert.equal(mk('simultaneous').manager.localDeadlineMs('字'.repeat(300)), 15000);
  assert.equal(mk('sentence').manager.localDeadlineMs('字'.repeat(300)), 15000);
});
