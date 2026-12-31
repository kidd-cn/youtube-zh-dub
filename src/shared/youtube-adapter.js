/*
 * YouTube data/DOM adapter: keeps InnerTube request shape, page-response fallback parsing and
 * DOM selectors in one place so platform changes can be handled without touching the pipeline.
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.YOUTUBE_PLAYER_ENDPOINT
    ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});

  const DOM_SELECTORS = {
    player: '#movie_player',
    playerId: 'movie_player',
    video: '#movie_player video.html5-main-video',
    videoFallback: 'video',
    controls: '.ytp-right-controls',
    subtitlesButton: '.ytp-subtitles-button',
    controlButton: '.ytzh-control-button',
    adShowingClass: 'ad-showing',
    adInterruptingClass: 'ad-interrupting'
  };

  function buildPlayerBody(videoId) {
    return {
      context: { client: Object.assign({}, C.YOUTUBE_CLIENT || {}) },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    };
  }

  function buildPlayerInit(videoId, signal) {
    const init = {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': C.YOUTUBE_CLIENT_NAME_HEADER,
        'X-YouTube-Client-Version': C.YOUTUBE_CLIENT_VERSION_HEADER
      },
      body: JSON.stringify(buildPlayerBody(videoId))
    };
    if (signal) init.signal = signal;
    return init;
  }

  function normalizePlayerResponse(json, videoId, titleFallback) {
    if (!json || typeof json !== 'object') return null;
    const details = json.videoDetails || {};
    if (videoId && details.videoId && String(details.videoId) !== String(videoId)) return null;
    const tracks = (json.captions && json.captions.playerCaptionsTracklistRenderer &&
      json.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
    const micro = (json.microformat && json.microformat.playerMicroformatRenderer) || {};
    const microTitle = micro.title && (micro.title.simpleText || micro.title);
    return {
      videoId: videoId,
      title: String(details.title || microTitle || (titleFallback ? titleFallback() : '') || ''),
      description: String(details.shortDescription || ''),
      tracks: Array.isArray(tracks) ? tracks.filter(function (t) { return t && t.baseUrl; }) : [],
      isLive: !!(details.isLive || details.isLiveContent || (micro.liveBroadcastDetails && micro.liveBroadcastDetails.isLiveNow)),
      fetchedAt: Date.now(),
      fromPageFallback: true
    };
  }

  // Extract a balanced JSON object assigned to `ytInitialPlayerResponse = {...}` from inline
  // script text (the page's window object is not visible from the content script world).
  function extractAssignedJson(text, marker) {
    const src = String(text || '');
    const key = marker || 'ytInitialPlayerResponse';
    const at = src.indexOf(key);
    if (at < 0) return null;
    const eq = src.indexOf('=', at + key.length);
    if (eq < 0) return null;
    const start = src.indexOf('{', eq + 1);
    if (start < 0) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(src.slice(start, i + 1)); } catch (e) { return null; }
        }
      }
    }
    return null;
  }

  function readPagePlayerResponse(doc, globalObj, videoId, titleFallback) {
    try {
      if (globalObj && globalObj.ytInitialPlayerResponse && typeof globalObj.ytInitialPlayerResponse === 'object') {
        const data = normalizePlayerResponse(globalObj.ytInitialPlayerResponse, videoId, titleFallback);
        if (data) return data;
      }
    } catch (e) { /* ignore */ }
    const scripts = doc && doc.scripts;
    if (!scripts || !scripts.length) return null;
    for (let i = 0; i < scripts.length; i++) {
      const text = scripts[i] && scripts[i].textContent;
      if (!text || text.indexOf('ytInitialPlayerResponse') < 0) continue;
      const json = extractAssignedJson(text, 'ytInitialPlayerResponse');
      if (!json) continue;
      const data = normalizePlayerResponse(json, videoId, titleFallback);
      if (data) return data;
    }
    return null;
  }

  const api = {
    DOM_SELECTORS: DOM_SELECTORS,
    buildPlayerBody: buildPlayerBody,
    buildPlayerInit: buildPlayerInit,
    normalizePlayerResponse: normalizePlayerResponse,
    extractAssignedJson: extractAssignedJson,
    readPagePlayerResponse: readPagePlayerResponse
  };
  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
