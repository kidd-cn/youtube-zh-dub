/* Azure Speech REST provider. Audio and prefetch remain memory-only.
 *
 * @deprecated 运行时主链路已不加载本文件：当前 Azure 走 multi-tts.js 内的
 * synthesizeAzureTts（REST SSML → MP3），由 offscreen 的 TTSManager 调度。
 * 本文件仅保留给 scripts/verify-azure-tts.js 手动验收脚本与 tests/azure-tts.test.js，
 * 新功能不要在此扩展；确认无人使用后可整体移除（连带其测试/脚本）。
 */
(function (root) {
  'use strict';
  const C = root.YTZH || (typeof require === 'function' ? require('./constants.js') : {});
  const A = C.AZURE_TTS || {};
  const FALLBACK_ZH_VOICES = [
    ['zh-CN-XiaoxiaoNeural', 'zh-CN', '晓晓'], ['zh-CN-YunxiNeural', 'zh-CN', '云希'],
    ['zh-CN-YunjianNeural', 'zh-CN', '云健'], ['zh-CN-XiaoyiNeural', 'zh-CN', '晓伊'],
    ['zh-CN-liaoning-XiaobeiNeural', 'zh-CN-liaoning', '晓北'], ['zh-CN-shaanxi-XiaoniNeural', 'zh-CN-shaanxi', '晓妮'],
    ['zh-TW-HsiaoChenNeural', 'zh-TW', '晓臻'], ['zh-TW-YunJheNeural', 'zh-TW', '云哲'],
    ['zh-HK-HiuGaaiNeural', 'zh-HK', '晓佳'], ['zh-HK-WanLungNeural', 'zh-HK', '云龙']
  ].map(function (v) { return { name: v[0], locale: v[1], baseLocale: v[1].slice(0, 5), displayName: v[2], localeLabel: label(v[1]), default: v[0] === 'zh-CN-XiaoxiaoNeural' }; });
  function label(locale) { return /^zh-CN/.test(locale) ? '普通话（中国大陆）' : locale === 'zh-HK' ? '粤语（香港）' : '中文（台湾）'; }
  function escapeXml(s) { return String(s || '').replace(/[<>&'\"]/g, function (c) { return ({ '<':'&lt;', '>':'&gt;', '&':'&amp;', "'":'&apos;', '"':'&quot;' })[c]; }); }
  function validRegion(r) { return /^[a-z0-9]+$/.test(String(r || '')); }
  function endpoint(region, path) { if (!validRegion(region)) throw new Error('Azure 区域格式无效'); return 'https://' + region + '.tts.speech.microsoft.com/cognitiveservices/' + path; }
  function abortAfter(ms) { const c = new AbortController(); const timer = setTimeout(function () { c.abort(); }, ms); return { signal: c.signal, clear: function () { clearTimeout(timer); } }; }
  function normalizeVoices(raw) { return (raw || []).filter(function (v) { return /^zh-(CN(?:-|$)|HK$|TW$)/i.test(v.Locale || v.locale || ''); }).map(function (v) { const locale = v.Locale || v.locale; return { name: v.ShortName || v.name, locale: locale, baseLocale: /^zh-CN/i.test(locale) ? 'zh-CN' : locale, displayName: v.LocalName || v.DisplayName || v.FriendlyName || v.ShortName || v.name, localeLabel: label(locale), gender: v.Gender || '', default: (v.ShortName || v.name) === 'zh-CN-XiaoxiaoNeural' }; }).sort(function (a, b) { return (b.default - a.default) || a.locale.localeCompare(b.locale) || a.name.localeCompare(b.name); }); }

  class AzureSpeechTTS {
    constructor(o) { o = o || {}; this.fetchFn = o.fetchFn || fetch.bind(root); this.AudioCtor = o.AudioCtor || root.Audio; this.createObjectUrl = o.createObjectUrl || URL.createObjectURL.bind(URL); this.revokeObjectUrl = o.revokeObjectUrl || URL.revokeObjectURL.bind(URL); this.onEvent = o.onEvent || function () {}; this.settings = {}; this.token = 0; this.current = null; this.prefetches = new Map(); }
    setSettings(s) { this.settings = Object.assign({}, this.settings, s || {}); }
    configured() { return !!(this.settings.azureSpeechKey && validRegion(this.settings.azureRegion)); }
    async getAzureVoices() { if (!this.configured()) return { voices: FALLBACK_ZH_VOICES, source: 'fallback', error: '未配置 Azure Key 或区域' }; const a = abortAfter(A.VOICES_FETCH_TIMEOUT_MS || 6000); try { const r = await this.fetchFn(endpoint(this.settings.azureRegion, 'voices/list'), { headers: { 'Ocp-Apim-Subscription-Key': this.settings.azureSpeechKey }, signal: a.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); const voices = normalizeVoices(await r.json()); return { voices: voices.length ? voices : FALLBACK_ZH_VOICES, source: voices.length ? 'live' : 'fallback' }; } catch (e) { return { voices: FALLBACK_ZH_VOICES, source: 'fallback', error: String(e.message || e) }; } finally { a.clear(); } }
    async getVoices() { return (await this.getAzureVoices()).voices; }
    async synthesize(payload) { const a = abortAfter(A.FIRST_AUDIO_TIMEOUT_MS || 3000); const voice = payload.voiceName || this.settings.azureVoiceName || 'zh-CN-XiaoxiaoNeural'; const rate = Math.max(.5, Math.min(1.3, Number(payload.rate) || 1)); const ssml = '<speak version="1.0" xml:lang="zh-CN"><voice name="' + escapeXml(voice) + '"><prosody rate="' + Math.round((rate - 1) * 100) + '%">' + escapeXml(payload.text) + '</prosody></voice></speak>'; try { const r = await this.fetchFn(endpoint(this.settings.azureRegion, 'v1'), { method: 'POST', headers: { 'Ocp-Apim-Subscription-Key': this.settings.azureSpeechKey, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': A.OUTPUT_FORMAT || 'audio-24khz-48kbitrate-mono-mp3' }, body: ssml, signal: a.signal }); if (!r.ok) throw new Error('Azure TTS HTTP ' + r.status); return await r.blob(); } finally { a.clear(); } }
    prefetch(p) { if (!this.configured()) return Promise.resolve(); const key = p.text + '|' + (p.voiceName || '') + '|' + p.rate; const job = this.synthesize(p).then(function (blob) { return blob; }).catch(function () { return null; }); this.prefetches.clear(); this.prefetches.set(key, job); return job; }
    speak(p) { const id = p.id; const token = ++this.token; this.cancel(); this.token = token; if (!this.configured()) { setTimeout(() => this.onEvent({ id: id, event: 'error', error: 'Azure 未配置' }), 0); return; } const key = p.text + '|' + (p.voiceName || '') + '|' + p.rate; const job = this.prefetches.get(key) || this.synthesize(p); this.prefetches.clear(); Promise.resolve(job).then((blob) => { if (token !== this.token || !blob) throw new Error('Azure 合成失败'); const audio = new this.AudioCtor(this.createObjectUrl(blob)); this.current = audio; audio.onplaying = () => { if (token === this.token) this.onEvent({ id:id, event:'start', error:null }); }; audio.onended = () => { if (token === this.token) { this.current = null; this.revokeObjectUrl(audio.src); this.onEvent({ id:id, event:'end', error:null }); } }; audio.onerror = () => { if (token === this.token) this.onEvent({ id:id, event:'error', error:'audio-playback-failed' }); }; return audio.play(); }).catch((e) => { if (token === this.token) this.onEvent({ id:id, event:'error', error:String((e && e.message) || e) }); }); }
    pause() { if (this.current) this.current.pause(); } resume() { if (this.current) this.current.play().catch(function () {}); } cancel() { this.token++; this.prefetches.clear(); if (this.current) { try { this.current.pause(); this.current.src = ''; } catch (e) {} this.current = null; } }
  }
  root.YTZH = Object.assign(root.YTZH || {}, { AzureSpeechTTS: AzureSpeechTTS, FALLBACK_AZURE_ZH_VOICES: FALLBACK_ZH_VOICES, normalizeAzureVoices: normalizeVoices, azureSsml: function (text, voice, rate) { return '<speak version="1.0" xml:lang="zh-CN"><voice name="' + escapeXml(voice) + '"><prosody rate="' + Math.round(((Number(rate) || 1) - 1) * 100) + '%">' + escapeXml(text) + '</prosody></voice></speak>'; }, validAzureRegion: validRegion });
  if (typeof module === 'object' && module.exports) module.exports = root.YTZH;
})(typeof globalThis !== 'undefined' ? globalThis : this);
