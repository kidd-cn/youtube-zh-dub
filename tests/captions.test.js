'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
require('../src/shared/constants.js');
require('../src/shared/util.js');
const Y = require('../src/shared/captions.js');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

test('parseXmlCaptions parses legacy <text> captions with entities', () => {
  const cues = Y.parseXmlCaptions(fixture('captions-legacy.xml'));
  assert.equal(cues.length, 6); // [Music] is dropped
  assert.deepEqual(cues[0], { start: 0.12, end: 2.02, text: 'Hello everyone, welcome to the channel.' });
  assert.equal(cues[1].text, 'Today we\'re going to talk about neural networks & how they learn.');
  assert.equal(cues[2].text, 'It\'s really simpler than it looks.');
  assert.equal(cues[3].text, 'Let\'s start with a single neuron.');
  assert.equal(cues[4].text, 'A neuron takes inputs, adds them up,');
});

test('parseXmlCaptions parses srv3 <p t d> captions and skips a="1" events', () => {
  const cues = Y.parseXmlCaptions(fixture('captions-srv3.xml'));
  assert.equal(cues.length, 3);
  assert.deepEqual(cues[0], { start: 0, end: 1.5, text: 'First sentence here.' });
  assert.deepEqual(cues[1], { start: 1.6, end: 3.8, text: 'Second sentence continues with more words.' });
  assert.deepEqual(cues[2], { start: 4, end: 5.8, text: 'Third sentence is short.' });
});

test('parseJson3Captions and parseCaptions parse JSON3 strings/objects', () => {
  const raw = fixture('captions-sample.json');
  const cues = Y.parseCaptions(raw);
  assert.equal(cues.length, 3);
  assert.deepEqual(cues[0], { start: 0, end: 1.5, text: 'Hello world.' });
  assert.equal(cues[1].text, 'This is a test.');
  assert.equal(cues[2].text, '& entities work.');
  // parseCaptions accepts object too
  assert.equal(Y.parseCaptions(JSON.parse(raw)).length, 3);
  assert.deepEqual(Y.parseCaptions(''), []);
  assert.deepEqual(Y.parseCaptions(null), []);
  assert.deepEqual(Y.parseCaptions('{invalid'), []);
});

test('splitTextIntoSentences handles abbreviations, decimals, quotes and CJK punctuation', () => {
  assert.deepEqual(Y.splitTextIntoSentences('Hello world. How are you?'), ['Hello world.', 'How are you?']);
  assert.deepEqual(Y.splitTextIntoSentences('Dr. Smith met Mr. Jones at 3.5 p.m. today!'), ['Dr. Smith met Mr. Jones at 3.5 p.m. today!']);
  assert.deepEqual(Y.splitTextIntoSentences('He said "Hi." Then left.'), ['He said "Hi."', 'Then left.']);
  assert.deepEqual(Y.splitTextIntoSentences('你好。世界！'), ['你好。', '世界！']);
  assert.deepEqual(Y.splitTextIntoSentences('   '), []);
});

test('mergeCuesIntoSentences merges fragments into full sentences with timestamps', () => {
  const cues = [
    { start: 0, end: 1.5, text: 'Welcome to the channel.' },
    { start: 2.0, end: 3.0, text: 'Today we talk about' },
    { start: 3.1, end: 4.5, text: 'neural networks and deep learning.' }
  ];
  const units = Y.mergeCuesIntoSentences(cues, { gapSplitSec: 1.2 });
  assert.equal(units.length, 2);
  assert.deepEqual(units[0], { start: 0, end: 1.5, text: 'Welcome to the channel.' });
  assert.deepEqual(units[1], { start: 2, end: 4.5, text: 'Today we talk about neural networks and deep learning.' });
});

test('mergeCuesIntoSentences splits on long gaps, duration, chars and trims overlap', () => {
  const gap = Y.mergeCuesIntoSentences([
    { start: 0, end: 1, text: 'First part' },
    { start: 3, end: 4, text: 'Second part.' }
  ], { gapSplitSec: 1.2 });
  assert.equal(gap.length, 2);

  const overlong = Y.mergeCuesIntoSentences([
    { start: 0, end: 6, text: 'Part one ' },
    { start: 6.5, end: 13, text: 'part two.' }
  ], { maxDurationSec: 12 });
  assert.equal(overlong.length, 2);

  const overlap = Y.mergeCuesIntoSentences([
    { start: 0, end: 5, text: 'One.' },
    { start: 1, end: 2, text: 'Two.' }
  ]);
  assert.ok(overlap[0].end <= overlap[1].start + 1e-9);
  assert.ok(overlap[0].end >= overlap[0].start + 0.2);

  const maxChars = Y.mergeCuesIntoSentences([
    { start: 0, end: 1, text: 'a'.repeat(100) },
    { start: 1.1, end: 2, text: 'b'.repeat(100) },
    { start: 2.1, end: 3, text: 'c'.repeat(100) }
  ], { maxChars: 150 });
  assert.equal(maxChars.length, 3);
});

test('buildUnits parses raw XML then merges', () => {
  const units = Y.buildUnits(fixture('captions-legacy.xml'));
  // First four cues are full sentences; cue 5 continues into cue 6 (no sentence end).
  assert.equal(units.length, 5);
  assert.equal(units[4].text, 'A neuron takes inputs, adds them up, and then applies a nonlinear function.');
  assert.ok(units[0].start < units[1].start);
});

test('selectEnglishTrack prefers manual English over auto English and ignores other languages', () => {
  const tracks = [
    { languageCode: 'ko', kind: '', vssId: '.ko', baseUrl: 'ko' },
    { languageCode: 'en', kind: 'asr', vssId: 'a.en', baseUrl: 'auto' },
    { languageCode: 'en-US', kind: '', vssId: '.en', baseUrl: 'manual' }
  ];
  const sel = Y.selectEnglishTrack(tracks);
  assert.equal(sel.kind, 'manual');
  assert.equal(sel.track.baseUrl, 'manual');

  const autoOnly = Y.selectEnglishTrack([
    { languageCode: 'ja', baseUrl: 'ja' },
    { languageCode: 'en', kind: 'asr', vssId: 'a.en', baseUrl: 'auto' }
  ]);
  assert.equal(autoOnly.kind, 'asr');
  assert.equal(autoOnly.track.baseUrl, 'auto');
  assert.equal(Y.selectEnglishTrack([{ languageCode: 'ko' }]), null);
  assert.equal(Y.selectEnglishTrack([]), null);
  assert.equal(Y.isAutoCaptionTrack({ kind: 'asr' }), true);
  assert.equal(Y.isAutoCaptionTrack({ vssId: 'a.en' }), true);
  assert.equal(Y.isAutoCaptionTrack({ vssId: '.en' }), false);
});

test('detectVideoLanguage identifies non-English by tracks or CJK title heuristic', () => {
  assert.equal(Y.detectVideoLanguage([{ languageCode: 'en' }]), 'en');
  assert.equal(Y.detectVideoLanguage([{ languageCode: 'en-US', kind: 'asr' }]), 'en');
  assert.equal(Y.detectVideoLanguage([{ languageCode: 'ko' }]), 'non-en');
  assert.equal(Y.detectVideoLanguage([], 'PSY - GANGNAM STYLE(강남스타일) M/V'), 'non-en');
  assert.equal(Y.detectVideoLanguage([], '中文标题 测试'), 'non-en');
  assert.equal(Y.detectVideoLanguage([], 'How CPUs work'), 'unknown');
  assert.equal(Y.detectVideoLanguage([], ''), 'unknown');
  // Chinese title / bilingual (zh-TW) manual track + English auto captions: English speech video.
  assert.equal(Y.detectVideoLanguage([
    { languageCode: 'zh-TW', vssId: '.zh-TW.GQiDQXhIZIs' },
    { languageCode: 'en', kind: 'asr', vssId: 'a.en' }
  ], '吳恩達：你最大的風險不是被 AI 取代｜雙語字幕'), 'en');
  const bilingual = Y.selectEnglishTrack([
    { languageCode: 'zh-TW', vssId: '.zh-TW.GQiDQXhIZIs', baseUrl: 'zh' },
    { languageCode: 'en', kind: 'asr', vssId: 'a.en', baseUrl: 'en-auto' }
  ]);
  assert.equal(bilingual.kind, 'asr');
  assert.equal(bilingual.track.baseUrl, 'en-auto');
});
