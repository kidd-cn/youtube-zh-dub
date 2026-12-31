'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/shared/constants.js');
require('../src/shared/util.js');
const Cache = require('../src/shared/cache-utils.js');

test('isCacheRowValid rejects missing translation, source mismatch, ttl expiration and expiresAt', () => {
  const now = 1_000_000_000;
  const base = { key: 'k', source: 'Hello  world', translation: '你好世界', createdAt: now - 1000 };
  assert.equal(Cache.isCacheRowValid(base, 'Hello world', now, 60000).valid, true, 'normalized source matches');
  assert.deepEqual(Cache.isCacheRowValid(base, 'Different source', now, 60000), { valid: false, reason: 'source_mismatch' });
  assert.equal(Cache.isCacheRowValid(base, 'Hello world', now + 60001, 60000).reason, 'expired');
  assert.equal(Cache.isCacheRowValid(Object.assign({}, base, { expiresAt: now - 1 }), 'Hello world', now, 0).reason, 'expired');
  assert.equal(Cache.isCacheRowValid({ key: 'k', source: 'x', translation: '' }, 'x', now, 60000).reason, 'empty');
  assert.equal(Cache.isCacheRowValid(null, 'x', now, 60000).valid, false);
});

test('selectCacheEvictions removes expired rows and oldest live rows beyond the max', () => {
  const now = 2_000_000_000;
  const ttl = 1000;
  const rows = [
    { key: 'expired', createdAt: now - 5000 },
    { key: 'a', createdAt: now - 900 },
    { key: 'b', createdAt: now - 800 },
    { key: 'c', createdAt: now - 700 },
    { key: 'd', createdAt: now - 600 },
    { key: 'expiresAt', createdAt: now - 10, expiresAt: now - 1 }
  ];
  const plan = Cache.selectCacheEvictions(rows, now, ttl, 2);
  assert.deepEqual(plan.expired.sort(), ['expired', 'expiresAt']);
  assert.deepEqual(plan.drop.sort(), ['a', 'b', 'expired', 'expiresAt']);
  assert.equal(plan.liveCount, 2);
});

test('cache constants expose TTL and max entries governance values', () => {
  assert.ok(Number(C.CACHE_MAX_ENTRIES) >= 100);
  assert.ok(Number(C.CACHE_TTL_MS) >= 24 * 60 * 60 * 1000);
});
