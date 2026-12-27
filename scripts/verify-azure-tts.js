'use strict';
// Opt-in live check. It intentionally never prints the supplied subscription key.
const key = process.env.AZURE_SPEECH_KEY;
const region = process.env.AZURE_SPEECH_REGION;
if (!key || !region) { console.log('SKIP verify:azure-tts: set AZURE_SPEECH_KEY and AZURE_SPEECH_REGION to run the live Azure Speech check.'); process.exit(0); }
require('../src/shared/constants.js');
const A = require('../src/shared/azure-tts.js');
(async () => {
  const tts = new A.AzureSpeechTTS();
  tts.setSettings({ azureSpeechKey: key, azureRegion: region });
  if (!tts.configured()) throw new Error('AZURE_SPEECH_REGION must contain lowercase letters and numbers only');
  const voices = await tts.getAzureVoices();
  if (!voices.voices.length) throw new Error('Azure returned no Chinese voices');
  const blob = await tts.synthesize({ text: '你好，这是 Azure Speech 验证。', rate: 1, voiceName: 'zh-CN-XiaoxiaoNeural' });
  if (!blob || !blob.size) throw new Error('Azure returned empty audio');
  console.log('PASS Azure Speech: ' + voices.voices.length + ' Chinese voices; ' + blob.size + ' bytes MP3.');
})().catch(err => { console.error('FAIL verify:azure-tts:', err.message || err); process.exitCode = 1; });
