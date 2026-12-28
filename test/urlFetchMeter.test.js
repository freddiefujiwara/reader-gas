import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  meteredFetch_,
  meteredFetchAll_,
  urlFetchPacificDate_,
  urlFetchStats_,
  flushUrlFetchCount_,
  flushUrlFetchCountOnExit_,
  doGet,
  doPost,
} from '../src/main.js';

// UrlFetch consumption meter: daily counts in Script Properties
// under urlfetch_count_YYYY-MM-DD (Pacific Time), read back with
// action=urlfetch_stats (owner session, or the dedicated
// URLFETCH_STATS_TOKEN). Fixtures are
// dummy data only.

let props;
let fetchCalls;

function installGlobals() {
  delete globalThis.LockService;
  props = {};
  fetchCalls = [];
  globalThis.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = String(v); },
      deleteProperty: (k) => { delete props[k]; },
      getProperties: () => ({ ...props }),
    }),
  };
  globalThis.UrlFetchApp = {
    fetch: (url, params) => {
      fetchCalls.push([url, params]);
      return { getResponseCode: () => 200, getContentText: () => '{}' };
    },
    fetchAll: (requests) => requests.map(() => ({ getResponseCode: () => 200 })),
  };
  globalThis.Utilities = {
    formatDate: (date, timeZone, pattern) => {
      if (pattern !== 'yyyy-MM-dd') throw new Error('unexpected pattern ' + pattern);
      return new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(date);
    },
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    computeDigest: (algorithm, text) =>
      Array.from(createHash('sha256').update(String(text)).digest())
        .map((b) => (b > 127 ? b - 256 : b)),
  };
  globalThis.ContentService = {
    createTextOutput: (text) => {
      const out = {
        text: text || '',
        setMimeType: () => out,
        getContent: () => out.text,
      };
      return out;
    },
    MimeType: { JSON: 'application/json' },
  };
}

const shiftDate = (dateStr, days) => {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

beforeEach(() => { flushUrlFetchCount_(); installGlobals(); });

// First on purpose: the old-key cleanup runs once per execution
// (module state), so it must be exercised before other counts.
test('counts a fetch under today\'s Pacific key and prunes keys older than 14 days', () => {
  const today = urlFetchPacificDate_();
  props['urlfetch_count_' + shiftDate(today, -20)] = '100';
  props['urlfetch_count_' + shiftDate(today, -13)] = '50';
  props['UNRELATED'] = 'keep-me';

  meteredFetch_('https://example.com/', { muteHttpExceptions: true });

  // Batched in memory: nothing is written until a flush.
  assert.equal(props['urlfetch_count_' + today], undefined);
  flushUrlFetchCount_();
  assert.equal(props['urlfetch_count_' + today], '1');
  assert.equal(props['urlfetch_count_' + shiftDate(today, -20)], undefined);
  assert.equal(props['urlfetch_count_' + shiftDate(today, -13)], '50');
  assert.equal(props['UNRELATED'], 'keep-me');
  assert.deepEqual(fetchCalls, [['https://example.com/', { muteHttpExceptions: true }]]);
});

test('accumulates fetch and fetchAll (by request count) onto the existing count', () => {
  const today = urlFetchPacificDate_();
  props['urlfetch_count_' + today] = '5';

  meteredFetch_('https://example.com/a');
  const responses = meteredFetchAll_([
    { url: 'https://example.com/1' },
    { url: 'https://example.com/2' },
    { url: 'https://example.com/3' },
  ]);

  assert.equal(responses.length, 3);
  assert.equal(props['urlfetch_count_' + today], '5');
  flushUrlFetchCount_();
  assert.equal(props['urlfetch_count_' + today], '9');
  assert.deepEqual(fetchCalls, [['https://example.com/a', undefined]]);
});

test('does not create a count for an empty fetchAll', () => {
  meteredFetchAll_([]);
  flushUrlFetchCount_();
  assert.deepEqual(Object.keys(props).filter((k) => k.startsWith('urlfetch_count_')), []);
});

test('batches counts in memory and flushes at 50 pending', () => {
  const today = urlFetchPacificDate_();
  for (let i = 0; i < 49; i += 1) meteredFetch_('https://example.com/');
  assert.equal(props['urlfetch_count_' + today], undefined);
  meteredFetch_('https://example.com/');
  assert.equal(props['urlfetch_count_' + today], '50');
});

test('flush minimum is 1: interval flush writes even a single pending count; a stats read always flushes', () => {
  const today = urlFetchPacificDate_();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    meteredFetch_('https://example.com/a');
    now += 10000;
    meteredFetch_('https://example.com/b');
    // Flush minimum is 1 (2026-12-28): the first pending count
    // flushes once 10 seconds have elapsed.
    assert.equal(props['urlfetch_count_' + today], '1');
    // Reading the stats flushes whatever is pending, any count.
    assert.equal(urlFetchStats_().counts[today], 2);
    assert.equal(props['urlfetch_count_' + today], '2');
    // With 20 pending, the first fetch after 10 seconds flushes.
    for (let i = 0; i < 20; i += 1) meteredFetch_('https://example.com/');
    now += 10000;
    meteredFetch_('https://example.com/c');
    assert.equal(props['urlfetch_count_' + today], '22');
    assert.equal(urlFetchStats_().counts[today], 23);
  } finally {
    Date.now = realNow;
  }
});

test('exit flush writes even a single pending count', () => {
  const today = urlFetchPacificDate_();
  flushUrlFetchCountOnExit_();
  assert.equal(props['urlfetch_count_' + today], undefined);
  meteredFetch_('https://example.com/');
  flushUrlFetchCountOnExit_();
  assert.equal(props['urlfetch_count_' + today], '1');
  assert.equal(urlFetchStats_().counts[today], 1);
  for (let i = 0; i < 19; i += 1) meteredFetch_('https://example.com/');
  assert.equal(props['urlfetch_count_' + today], '1');
  flushUrlFetchCountOnExit_();
  assert.equal(props['urlfetch_count_' + today], '20');
});

test('flushes under the script lock and drops counts when the lock is busy', () => {
  const today = urlFetchPacificDate_();
  let tryLockCalls = [];
  let releaseCalls = 0;
  let lockFree = true;
  globalThis.LockService = {
    getScriptLock: () => ({
      tryLock: (ms) => { tryLockCalls.push(ms); return lockFree; },
      releaseLock: () => { releaseCalls += 1; },
      hasLock: () => false,
    }),
  };
  meteredFetch_('https://example.com/');
  flushUrlFetchCount_();
  assert.deepEqual(tryLockCalls, [500]);
  assert.equal(releaseCalls, 1);
  assert.equal(props['urlfetch_count_' + today], '1');
  lockFree = false;
  meteredFetch_('https://example.com/');
  flushUrlFetchCount_();
  assert.equal(props['urlfetch_count_' + today], '1');
  assert.equal(releaseCalls, 1);
  delete globalThis.LockService;
  flushUrlFetchCount_();
  assert.equal(urlFetchStats_().counts[today], 1);
});

test('does not release a script lock the caller already holds', () => {
  const today = urlFetchPacificDate_();
  let tryLockCalls = 0;
  let releaseCalls = 0;
  globalThis.LockService = {
    getScriptLock: () => ({
      tryLock: () => { tryLockCalls += 1; return true; },
      releaseLock: () => { releaseCalls += 1; },
      hasLock: () => true,
    }),
  };
  meteredFetch_('https://example.com/');
  flushUrlFetchCount_();
  assert.equal(props['urlfetch_count_' + today], '1');
  assert.equal(tryLockCalls, 0);
  assert.equal(releaseCalls, 0);
  delete globalThis.LockService;
});

test('serves urlfetch_stats behind URLFETCH_STATS_TOKEN only (GET and POST)', () => {
  props.URLFETCH_STATS_TOKEN = 'stats-token';
  props['urlfetch_count_2026-01-01'] = '7';
  const viaGet = doGet({
    parameter: { action: 'urlfetch_stats', token: 'stats-token' },
  });
  assert.deepEqual(JSON.parse(viaGet.getContent()), {
    ok: true,
    counts: { '2026-01-01': 7 },
  });
  const viaPost = doPost({
    postData: {
      contents: JSON.stringify({ action: 'urlfetch_stats', token: 'stats-token' }),
    },
  });
  assert.deepEqual(JSON.parse(viaPost.getContent()), {
    ok: true,
    counts: { '2026-01-01': 7 },
  });
  for (const token of ['wrong', 'stats-tokem', undefined]) {
    const denied = doGet({ parameter: { action: 'urlfetch_stats', token } });
    assert.deepEqual(JSON.parse(denied.getContent()), { ok: false, error: 'unauthorized' });
  }
  // The stats token unlocks nothing else.
  const other = doPost({
    postData: {
      contents: JSON.stringify({ action: 'listFeeds', token: 'stats-token' }),
    },
  });
  assert.deepEqual(JSON.parse(other.getContent()), { ok: false, error: 'unauthorized' });
});

test('fails the stats token entry closed while URLFETCH_STATS_TOKEN is unset or empty', () => {
  props['urlfetch_count_2026-01-01'] = '7';
  const denied = doGet({
    parameter: { action: 'urlfetch_stats', token: 'stats-token' },
  });
  assert.deepEqual(JSON.parse(denied.getContent()), { ok: false, error: 'unauthorized' });
  props.URLFETCH_STATS_TOKEN = '';
  const deniedEmpty = doPost({
    postData: {
      contents: JSON.stringify({ action: 'urlfetch_stats', token: '' }),
    },
  });
  assert.deepEqual(JSON.parse(deniedEmpty.getContent()), { ok: false, error: 'unauthorized' });
});

test('refuses urlfetch_stats without an owner session', () => {
  props['urlfetch_count_2026-01-01'] = '7';
  const denied = doPost({
    postData: { contents: JSON.stringify({ action: 'urlfetch_stats' }) },
  });
  assert.deepEqual(JSON.parse(denied.getContent()), { ok: false, error: 'unauthorized' });
});

test('uses the Pacific Time date (quota reset), in winter and summer', () => {
  assert.equal(urlFetchPacificDate_(new Date('2026-01-15T07:30:00Z')), '2026-01-14');
  assert.equal(urlFetchPacificDate_(new Date('2026-07-15T06:30:00Z')), '2026-07-14');
});

test('falls back to Intl when Utilities.formatDate is unavailable', () => {
  globalThis.Utilities.formatDate = () => { throw new Error('no Utilities'); };
  assert.equal(urlFetchPacificDate_(new Date('2026-01-15T07:30:00Z')), '2026-01-14');
});

test('never breaks the caller when metering fails', () => {
  globalThis.PropertiesService = {
    getScriptProperties: () => { throw new Error('properties down'); },
  };
  const res = meteredFetch_('https://example.com/');
  assert.equal(res.getResponseCode(), 200);
  assert.deepEqual(urlFetchStats_(), { ok: true, counts: {} });
});

test('reports only urlfetch_count keys, as numbers', () => {
  props['urlfetch_count_2026-01-02'] = 'junk';
  props['urlfetch_count_2026-01-01'] = '7';
  props['urlfetch_count_not-a-date'] = '3';
  props['OTHER'] = '9';
  assert.deepEqual(urlFetchStats_(), {
    ok: true,
    counts: { '2026-01-01': 7, '2026-01-02': 0 },
  });
});
