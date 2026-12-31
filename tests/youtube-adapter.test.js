'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/constants.js');
const A = require('../src/shared/youtube-adapter.js');

test('extractAssignedJson handles braces/escapes inside strings and trailing script code', () => {
  const obj = {
    videoDetails: { videoId: 'vid1', title: 'A {weird} "title"' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://x/en', languageCode: 'en' }] } }
  };
  const text = 'var ytInitialPlayerResponse = ' + JSON.stringify(obj) + '; window.foo = {bar: 1};';
  const parsed = A.extractAssignedJson(text);
  assert.deepEqual(parsed, obj);
  assert.equal(A.extractAssignedJson('no marker here'), null);
  assert.equal(A.extractAssignedJson('ytInitialPlayerResponse = {broken'), null);
});

test('normalizePlayerResponse validates videoId and filters tracks without baseUrl', () => {
  const json = {
    videoDetails: { videoId: 'vid1', title: 'T', shortDescription: 'D' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [
      { baseUrl: 'https://a', languageCode: 'en' },
      { baseUrl: '', languageCode: 'en' },
      { languageCode: 'en' }
    ] } }
  };
  const data = A.normalizePlayerResponse(json, 'vid1', () => 'fallback');
  assert.equal(data.videoId, 'vid1');
  assert.equal(data.title, 'T');
  assert.equal(data.description, 'D');
  assert.equal(data.tracks.length, 1);
  assert.equal(A.normalizePlayerResponse(json, 'other-video', () => 'x'), null);
  assert.equal(A.normalizePlayerResponse(null, 'vid1'), null);
});

test('readPagePlayerResponse prefers global object then inline scripts and rejects stale videoId', () => {
  const json = {
    videoDetails: { videoId: 'vid1', title: 'Script title' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://x/en', languageCode: 'en' }] } }
  };
  const doc = { scripts: [{ textContent: 'var ytInitialPlayerResponse = ' + JSON.stringify(json) + ';' }] };
  const fromScript = A.readPagePlayerResponse(doc, {}, 'vid1', () => 'fb');
  assert.equal(fromScript.title, 'Script title');
  assert.equal(fromScript.tracks.length, 1);
  assert.equal(A.readPagePlayerResponse(doc, {}, 'other', () => 'fb'), null);
  assert.equal(A.readPagePlayerResponse({ scripts: [] }, {}, 'vid1', () => 'fb'), null);
  const globalObj = { ytInitialPlayerResponse: Object.assign({}, json, { videoDetails: { videoId: 'vid1', title: 'Global title' } }) };
  const fromGlobal = A.readPagePlayerResponse({}, globalObj, 'vid1', () => 'fb');
  assert.equal(fromGlobal.title, 'Global title');
});

test('buildPlayerInit carries InnerTube client headers and JSON body', () => {
  const init = A.buildPlayerInit('vid1');
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.headers['X-YouTube-Client-Name'], require('../src/shared/constants.js').YOUTUBE_CLIENT_NAME_HEADER);
  const body = JSON.parse(init.body);
  assert.equal(body.videoId, 'vid1');
  assert.equal(body.contentCheckOk, true);
  assert.ok(body.context.client);
});
