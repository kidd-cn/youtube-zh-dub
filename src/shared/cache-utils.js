/*
 * Pure translation-cache validation/eviction helpers shared by the service worker and tests.
 */
(function (root) {
  'use strict';
  const C = root.YTZH && root.YTZH.CACHE_TTL_MS != null
    ? root.YTZH
    : (typeof require === 'function' ? require('./constants.js') : {});
  const U = root.YTZH && root.YTZH.normalizeWhitespace
    ? root.YTZH
    : (typeof require === 'function' ? require('./util.js') : {});

  function normalizeSource(text) {
    return U.normalizeWhitespace ? U.normalizeWhitespace(text) : String(text || '').trim();
  }

  function isCacheRowValid(row, source, now, ttl) {
    if (!row || typeof row.translation !== 'string' || !row.translation) {
      return { valid: false, reason: 'empty' };
    }
    const ttlMs = ttl != null ? Number(ttl) : Number(C.CACHE_TTL_MS || 0);
    const createdAt = Number(row.createdAt) || 0;
    if (ttlMs > 0 && createdAt > 0 && (now - createdAt) > ttlMs) {
      return { valid: false, reason: 'expired' };
    }
    if (row.expiresAt && now > Number(row.expiresAt)) {
      return { valid: false, reason: 'expired' };
    }
    if (source != null && row.source != null &&
        normalizeSource(row.source) !== normalizeSource(source)) {
      return { valid: false, reason: 'source_mismatch' };
    }
    return { valid: true, reason: '' };
  }

  function selectCacheEvictions(rows, now, ttl, maxEntries) {
    const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
    const ttlMs = ttl != null ? Number(ttl) : Number(C.CACHE_TTL_MS || 0);
    const max = maxEntries != null ? Number(maxEntries) : Number(C.CACHE_MAX_ENTRIES || 500);
    const drop = [];
    const expired = [];
    const live = [];
    list.forEach(function (row) {
      const createdAt = Number(row.createdAt) || 0;
      const expiredByTtl = ttlMs > 0 && createdAt > 0 && (now - createdAt) > ttlMs;
      const expiredByAt = row.expiresAt && now > Number(row.expiresAt);
      if (expiredByTtl || expiredByAt) {
        expired.push(row);
        drop.push(row.key);
      } else {
        live.push(row);
      }
    });
    if (max > 0 && live.length > max) {
      live.sort(function (a, b) {
        return (Number(a && a.createdAt) || 0) - (Number(b && b.createdAt) || 0);
      });
      live.slice(0, live.length - max).forEach(function (row) { drop.push(row.key); });
    }
    return { drop: drop, expired: expired.map(function (r) { return r.key; }), liveCount: Math.min(live.length, max > 0 ? max : live.length) };
  }

  const api = {
    normalizeSource: normalizeSource,
    isCacheRowValid: isCacheRowValid,
    selectCacheEvictions: selectCacheEvictions
  };
  root.YTZH = Object.assign(root.YTZH || {}, api);
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
