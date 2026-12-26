#!/usr/bin/env node
'use strict';
/*
 * Live YouTube caption verifier (PRD §11.1 / docs/TECH-NOTES.md).
 *
 * Usage:
 *   node scripts/verify-youtube-captions.js            # verify the documented sample videos
 *   node scripts/verify-youtube-captions.js <videoId>  # verify a specific watch video
 *
 * Verifies that the IOS InnerTube player response returns metadata + caption tracks, that an
 * English manual/auto track exists when expected, and that the track URL returns parseable
 * captions (both default XML and &fmt=json3).
 */
const C = require('../src/shared/constants.js');
require('../src/shared/util.js');
const Y = require('../src/shared/captions.js');

const SAMPLES = [
  { id: 'aircAruvnKk', title: 'But what is a neural network?', expectEnglish: true },
  { id: 'dQw4w9WgXcQ', title: 'Rick Astley - Never Gonna Give You Up', expectEnglish: true },
  { id: 'M7lc1UVf-VE', title: 'YouTube Developers Live: Embedded Web Player', expectEnglish: true },
  { id: '8aGhZQkoFbQ', title: 'What the heck is the event loop anyway?', expectEnglish: true },
  { id: '9bZkp7q19f0', title: 'PSY - GANGNAM STYLE', expectEnglish: false },
  // Chinese title + bilingual zh-TW manual track, but English speech + en auto captions.
  { id: 'zzoiYL2m4cw', title: '吳恩達：你最大的風險不是被 AI 取代', expectEnglish: true }
];

async function fetchWithTimeout(url, options, ms) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
    return fetch(url, Object.assign({ signal: AbortSignal.timeout(ms || 20000) }, options || {}));
  }
  const ctrl = new AbortController();
  const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 20000);
  try {
    return await fetch(url, Object.assign({ signal: ctrl.signal }, options || {}));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPlayer(videoId) {
  const res = await fetchWithTimeout(C.YOUTUBE_PLAYER_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': C.YOUTUBE_CLIENT_NAME_HEADER,
      'X-YouTube-Client-Version': C.YOUTUBE_CLIENT_VERSION_HEADER
    },
    body: JSON.stringify({
      context: { client: Object.assign({}, C.YOUTUBE_CLIENT) },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    })
  }, 20000);
  if (!res.ok) throw new Error('InnerTube HTTP ' + res.status);
  const json = await res.json();
  const details = json.videoDetails || {};
  const tracks = (json.captions && json.captions.playerCaptionsTracklistRenderer &&
    json.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
  return {
    status: (json.playabilityStatus && json.playabilityStatus.status) || 'UNKNOWN',
    title: details.title || '',
    descriptionLength: String(details.shortDescription || '').length,
    tracks: Array.isArray(tracks) ? tracks.filter(function (t) { return t && t.baseUrl; }) : []
  };
}

async function fetchCaption(url) {
  const res = await fetchWithTimeout(url, {}, 15000);
  const text = await res.text();
  const cues = Y.parseCaptions(text);
  return { status: res.status, bytes: Buffer.byteLength(text), cues: cues.length };
}

function withJson3(baseUrl) {
  const u = new URL(baseUrl);
  u.searchParams.set('fmt', 'json3');
  return u.toString();
}

async function verifyVideo(sample) {
  const result = { id: sample.id, ok: true, notes: [], errors: [] };
  let player;
  try {
    player = await fetchPlayer(sample.id);
  } catch (err) {
    result.ok = false;
    result.errors.push('InnerTube 请求失败：' + (err && err.message || err));
    return result;
  }
  const lang = Y.detectVideoLanguage(player.tracks, player.title);
  const enCandidates = player.tracks.filter(function (t) {
    return /^en(?:[-_]|$)/i.test(String(t.languageCode || ''));
  }).sort(function (a, b) {
    const aAuto = Y.isAutoCaptionTrack(a) ? 1 : 0;
    const bAuto = Y.isAutoCaptionTrack(b) ? 1 : 0;
    return aAuto - bAuto;
  });
  const manualCount = enCandidates.filter(function (t) { return !Y.isAutoCaptionTrack(t); }).length;
  const autoCount = enCandidates.length - manualCount;

  result.title = player.title;
  result.playability = player.status;
  result.tracks = player.tracks.length;
  result.englishTracks = enCandidates.length;
  result.manualTracks = manualCount;
  result.autoTracks = autoCount;
  result.detectedLanguage = lang;

  if (player.status !== 'OK') {
    result.ok = false;
    result.errors.push('playabilityStatus=' + player.status);
  }
  if (sample.expectEnglish === true) {
    if (!enCandidates.length) {
      result.ok = false;
      result.errors.push('未找到英文人工/自动字幕轨道');
    }
    if (lang !== 'en') {
      result.ok = false;
      result.errors.push('语言判定应为 en，实际为 ' + lang);
    }
  } else if (sample.expectEnglish === false) {
    if (enCandidates.length) {
      result.ok = false;
      result.errors.push('预期非英文视频，却找到英文字幕轨道');
    }
    if (lang !== 'non-en') {
      result.ok = false;
      result.errors.push('语言判定应为 non-en，实际为 ' + lang);
    }
  }

  if (enCandidates.length) {
    const track = enCandidates[0];
    try {
      const legacy = await fetchCaption(track.baseUrl);
      result.xml = { status: legacy.status, bytes: legacy.bytes, cues: legacy.cues };
      if (legacy.status !== 200 || legacy.bytes === 0 || legacy.cues === 0) {
        result.ok = false;
        result.errors.push('默认字幕响应为空或无法解析（status=' + legacy.status + ', bytes=' + legacy.bytes + ', cues=' + legacy.cues + '）');
      }
    } catch (err) {
      result.ok = false;
      result.errors.push('字幕请求失败：' + (err && err.message || err));
    }
    try {
      const json3 = await fetchCaption(withJson3(track.baseUrl));
      result.json3 = { status: json3.status, bytes: json3.bytes, cues: json3.cues };
      if (json3.status !== 200 || json3.bytes === 0 || json3.cues === 0) {
        result.ok = false;
        result.errors.push('json3 字幕响应为空或无法解析（status=' + json3.status + ', bytes=' + json3.bytes + ', cues=' + json3.cues + '）');
      }
    } catch (err) {
      result.ok = false;
      result.errors.push('json3 字幕请求失败：' + (err && err.message || err));
    }
    result.chosenKind = Y.isAutoCaptionTrack(track) ? 'auto' : 'manual';
    result.captionTrack = String(track.languageCode || '') + (result.chosenKind === 'auto' ? '-asr' : '');
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2).filter(function (a) { return !a.startsWith('-'); });
  const samples = args.length
    ? args.map(function (id) { return { id: id, expectEnglish: undefined }; })
    : SAMPLES;

  console.log('YouTube caption verification (IOS InnerTube)');
  console.log('Endpoint: ' + C.YOUTUBE_PLAYER_ENDPOINT.replace(/key=[^&]+/, 'key=<public-web-key>'));
  console.log('');

  let failed = 0;
  for (const sample of samples) {
    const r = await verifyVideo(sample);
    const mark = r.ok ? 'PASS' : 'FAIL';
    if (!r.ok) failed += 1;
    console.log('[' + mark + '] ' + r.id + ' | ' + (r.title || '(no title)').slice(0, 48));
    console.log('       playability=' + r.playability + ' language=' + r.detectedLanguage +
      ' tracks=' + r.tracks + ' english=' + r.englishTracks +
      ' (manual=' + r.manualTracks + ', auto=' + r.autoTracks + ')');
    if (r.xml) console.log('       xml: status=' + r.xml.status + ' bytes=' + r.xml.bytes + ' cues=' + r.xml.cues);
    if (r.json3) console.log('       json3: status=' + r.json3.status + ' bytes=' + r.json3.bytes + ' cues=' + r.json3.cues);
    if (r.captionTrack) console.log('       chosen track: ' + r.captionTrack);
    for (const e of r.errors) console.log('       ERROR: ' + e);
  }

  console.log('');
  if (failed) {
    console.log('FAILED: ' + failed + '/' + samples.length + ' video(s) did not meet expectations.');
    process.exitCode = 1;
  } else {
    console.log('OK: ' + samples.length + '/' + samples.length + ' video(s) verified.');
  }
}

main().catch(function (err) {
  console.error('verify-youtube-captions fatal error:', err);
  process.exitCode = 1;
});
