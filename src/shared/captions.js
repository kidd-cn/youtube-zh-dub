/*
 * YouTube caption parsing, sentence grouping and track selection.
 * Pure functions (no DOM) so they can be unit tested in Node.
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.UNIT_MAX_DURATION_SEC ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.decodeHtmlEntities ? root.YTZH
    : (typeof require === 'function' ? require('./util.js') : {});

  function parseAttrs(attrText) {
    const attrs = {};
    const re = /([a-zA-Z0-9_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(attrText || '')) !== null) {
      attrs[m[1]] = m[2] != null ? m[2] : m[3];
    }
    return attrs;
  }

  function cleanCaptionText(raw) {
    let s = U.decodeHtmlEntities ? U.decodeHtmlEntities(raw, 2) : String(raw || '');
    s = s.replace(/<br\s*\/?>/gi, ' ');
    s = s.replace(/<[^>]+>/g, ' ');
    s = U.normalizeWhitespace ? U.normalizeWhitespace(s) : s.replace(/\s+/g, ' ').trim();
    return s;
  }

  function parseXmlCaptions(xml) {
    const text = String(xml || '');
    const cues = [];
    // srv3 <p t="ms" d="ms">...<s>word</s>...</p>
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let m;
    let foundP = false;
    while ((m = pRe.exec(text)) !== null) {
      foundP = true;
      const attrs = parseAttrs(m[1]);
      const t = Number(attrs.t);
      const d = Number(attrs.d);
      if (!Number.isFinite(t) || !Number.isFinite(d)) continue;
      // a="1" is a rolling auto-caption continuation event, usually empty newline.
      if (attrs.a === '1') continue;
      const content = cleanCaptionText(m[2]);
      if (!content) continue;
      if (U.stripNonSpeech && !U.stripNonSpeech(content)) continue;
      cues.push({ start: t / 1000, end: (t + d) / 1000, text: content });
    }
    if (foundP && cues.length > 0) return cues;

    // Legacy <transcript><text start="4.22" dur="1.18">...</text>
    const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    while ((m = textRe.exec(text)) !== null) {
      const attrs = parseAttrs(m[1]);
      const start = Number(attrs.start);
      const dur = Number(attrs.dur);
      if (!Number.isFinite(start)) continue;
      const content = cleanCaptionText(m[2]);
      if (!content) continue;
      if (U.stripNonSpeech && !U.stripNonSpeech(content)) continue;
      const duration = Number.isFinite(dur) && dur > 0 ? dur : 1.5;
      cues.push({ start: start, end: start + duration, text: content });
    }
    return cues;
  }

  function parseJson3Captions(data) {
    const events = Array.isArray(data && data.events) ? data.events : [];
    const cues = [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || !Array.isArray(ev.segs)) continue;
      let text = '';
      for (const seg of ev.segs) {
        if (seg && typeof seg.utf8 === 'string') text += seg.utf8;
      }
      text = cleanCaptionText(text);
      if (!text) continue;
      if (U.stripNonSpeech && !U.stripNonSpeech(text)) continue;
      const startMs = Number(ev.tStartMs) || 0;
      const durMs = Number(ev.dDurationMs);
      if (ev.aAppend === 1 && !Number.isFinite(durMs)) {
        // Rolling-caption append event; normally a newline only. Append real text to previous.
        if (cues.length && ev.segs.some(function (s) { return s && typeof s.utf8 === 'string' && s.utf8.trim(); })) {
          const last = cues[cues.length - 1];
          const joined = U.normalizeWhitespace(last.text + ' ' + text);
          if (joined && joined !== last.text) last.text = joined;
        }
        continue;
      }
      let duration = Number.isFinite(durMs) && durMs > 0 ? durMs : 0;
      if (!duration && Array.isArray(ev.segs)) {
        let maxOffset = 0;
        for (const seg of ev.segs) {
          if (seg && Number.isFinite(Number(seg.tOffsetMs))) maxOffset = Math.max(maxOffset, Number(seg.tOffsetMs));
        }
        duration = maxOffset + 800;
      }
      if (duration <= 0) duration = 1500;
      cues.push({ start: startMs / 1000, end: (startMs + duration) / 1000, text: text });
    }
    return cues;
  }

  function parseCaptions(raw) {
    if (raw == null) return [];
    if (typeof raw === 'object') {
      return parseJson3Captions(raw);
    }
    const s = String(raw).trim();
    if (!s) return [];
    if (s[0] === '{' || s[0] === '[') {
      try {
        const data = JSON.parse(s);
        return parseJson3Captions(data);
      } catch (e) {
        return [];
      }
    }
    return parseXmlCaptions(s);
  }

  const ABBREV_RE = /\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|U\.S|U\.K|a\.m|p\.m)\./gi;

  function splitTextIntoSentences(text) {
    let s = String(text == null ? '' : text).trim();
    if (!s) return [];
    // Protect periods in abbreviations and decimals.
    s = s.replace(ABBREV_RE, function (m) { return m.slice(0, -1) + '\u0001'; });
    s = s.replace(/(\d)\.(\d)/g, '$1\u0001$2');
    const sentences = [];
    let start = 0;
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '.' || ch === '!' || ch === '?' || ch === '…' || ch === '。' || ch === '！' || ch === '？') {
        let j = i + 1;
        while (j < s.length && /[.!?…。！？]/.test(s[j])) j++;
        while (j < s.length && /["'”’)\]]/.test(s[j])) j++;
        const punctRun = s.slice(i, j);
        if (j >= s.length || /\s/.test(s[j]) || /[。！？]/.test(punctRun)) {
          const piece = s.slice(start, j).trim();
          if (piece) sentences.push(piece);
          while (j < s.length && /\s/.test(s[j])) j++;
          start = j;
          i = j;
          continue;
        }
      }
      i++;
    }
    if (start < s.length) {
      const piece = s.slice(start).trim();
      if (piece) sentences.push(piece);
    }
    if (!sentences.length) return [s];
    return sentences.map(function (x) { return x.replace(/\u0001/g, '.'); });
  }

  function isSentenceEnd(text) {
    return /[.!?…。！？]["'”’)\]]*\s*$/.test(String(text || '').trim());
  }

  function splitCueIntoSentences(cue) {
    const pieces = splitTextIntoSentences(cue.text);
    if (pieces.length <= 1) return [{ start: cue.start, end: cue.end, text: cue.text }];
    const totalChars = pieces.reduce(function (a, p) { return a + p.length; }, 0) || 1;
    const totalDur = Math.max(0.4, cue.end - cue.start);
    const out = [];
    let cursor = cue.start;
    for (let i = 0; i < pieces.length; i++) {
      const isLast = i === pieces.length - 1;
      const dur = isLast ? Math.max(0.15, cue.end - cursor)
        : Math.max(0.15, totalDur * (pieces[i].length / totalChars));
      const end = isLast ? cue.end : Math.min(cue.end, cursor + dur);
      out.push({ start: cursor, end: Math.max(cursor + 0.1, end), text: pieces[i] });
      cursor = end;
    }
    return out;
  }

  function sanitizeCues(rawCues, videoDuration) {
    const cues = [];
    const src = Array.isArray(rawCues) ? rawCues : [];
    let prevText = '';
    let prevEnd = -Infinity;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (!c) continue;
      const start = Number(c.start);
      if (!Number.isFinite(start) || start < 0) continue;
      let end = Number(c.end);
      if (!Number.isFinite(end) || end <= start) end = start + 1.5;
      if (Number.isFinite(videoDuration) && videoDuration > 0) end = Math.min(end, Math.max(start + 0.2, videoDuration));
      const cleaned = cleanCaptionText(c.text);
      const spoken = U.stripNonSpeech ? U.stripNonSpeech(cleaned) : cleaned;
      if (!spoken) continue;
      if (spoken === prevText && start - prevEnd < 0.35) continue;
      const base = { start: Math.max(0, start), end: Math.max(start + 0.15, end), text: spoken };
      const split = splitCueIntoSentences(base);
      for (const piece of split) {
        if (!piece.text) continue;
        cues.push(piece);
        prevText = piece.text;
        prevEnd = piece.end;
      }
    }
    cues.sort(function (a, b) { return a.start - b.start || a.end - b.end; });
    return cues;
  }

  function round3(n) {
    return Math.round(n * 1000) / 1000;
  }

  function mergeCuesIntoSentences(rawCues, options) {
    const opts = options || {};
    const maxDuration = opts.maxDurationSec != null ? opts.maxDurationSec : C.UNIT_MAX_DURATION_SEC;
    const maxChars = opts.maxChars != null ? opts.maxChars : C.UNIT_MAX_CHARS;
    const gapSplit = opts.gapSplitSec != null ? opts.gapSplitSec : C.UNIT_GAP_SPLIT_SEC;
    const cues = sanitizeCues(rawCues, opts.videoDuration);
    const units = [];
    let cur = null;

    function flush() {
      if (!cur) return;
      const text = U.normalizeWhitespace
        ? U.normalizeWhitespace(cur.parts.join(' '))
        : cur.parts.join(' ').replace(/\s+/g, ' ').trim();
      if (text) {
        units.push({ start: round3(cur.start), end: round3(Math.max(cur.lastEnd, cur.start + 0.2)), text: text });
      }
      cur = null;
    }

    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (cur) {
        const gap = cue.start - cur.lastEnd;
        const tooLong = cue.end - cur.start > maxDuration;
        const tooManyChars = cur.chars + cue.text.length + 1 > maxChars;
        if (gap > gapSplit || tooLong || tooManyChars) flush();
      }
      if (!cur) {
        cur = {
          start: cue.start,
          lastEnd: cue.end,
          parts: [cue.text],
          chars: cue.text.length
        };
      } else {
        cur.parts.push(cue.text);
        cur.chars += cue.text.length + 1;
        cur.lastEnd = Math.max(cur.lastEnd, cue.end);
      }
      if (isSentenceEnd(cue.text)) flush();
    }
    flush();

    // Keep units non-overlapping by trimming the previous unit's end at the next start.
    for (let i = 0; i < units.length - 1; i++) {
      if (units[i].end > units[i + 1].start) {
        units[i].end = round3(Math.max(units[i].start + 0.2, units[i + 1].start));
      }
    }
    return units;
  }

  function buildUnits(rawCaptions, options) {
    const cues = Array.isArray(rawCaptions) ? rawCaptions : parseCaptions(rawCaptions);
    return mergeCuesIntoSentences(cues, options);
  }

  function isAutoCaptionTrack(track) {
    if (!track) return false;
    if (track.kind === 'asr') return true;
    if (typeof track.vssId === 'string' && track.vssId.charAt(0) === 'a') return true;
    return false;
  }

  function selectEnglishTrack(tracks) {
    const list = Array.isArray(tracks) ? tracks : [];
    const en = list.filter(function (t) {
      return t && U.isEnglishLanguageCode && U.isEnglishLanguageCode(t.languageCode);
    });
    if (!en.length) return null;
    const manual = en.filter(function (t) { return !isAutoCaptionTrack(t); });
    const auto = en.filter(isAutoCaptionTrack);
    if (manual.length) return { track: manual[0], kind: 'manual' };
    if (auto.length) return { track: auto[0], kind: 'asr' };
    return null;
  }

  function detectVideoLanguage(tracks, fallbackText) {
    const list = Array.isArray(tracks) ? tracks : [];
    if (list.length) {
      const hasEnglish = list.some(function (t) {
        return t && U.isEnglishLanguageCode && U.isEnglishLanguageCode(t.languageCode);
      });
      return hasEnglish ? 'en' : 'non-en';
    }
    // No caption tracks at all: weak heuristic from title/description.
    const text = String(fallbackText || '');
    const nonLatin = (text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length;
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    if (nonLatin > 0 && nonLatin * 4 > latin) return 'non-en';
    return 'unknown';
  }

  const api = {
    cleanCaptionText: cleanCaptionText,
    parseXmlCaptions: parseXmlCaptions,
    parseJson3Captions: parseJson3Captions,
    parseCaptions: parseCaptions,
    splitTextIntoSentences: splitTextIntoSentences,
    splitCueIntoSentences: splitCueIntoSentences,
    sanitizeCues: sanitizeCues,
    mergeCuesIntoSentences: mergeCuesIntoSentences,
    buildUnits: buildUnits,
    isAutoCaptionTrack: isAutoCaptionTrack,
    selectEnglishTrack: selectEnglishTrack,
    detectVideoLanguage: detectVideoLanguage
  };

  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
