import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PROVIDER_ORDER,
  defaultProviders,
  liveQuote,
  mockQuote,
  settings,
  splitPair,
} from './providers.js';

const NOW = 1794915300000;
const FRESH = NOW - 5000;

// Base ENV for active providers (kraken, bybit, okx).
const ENV = {
  KRAKEN_API_URL: 'https://kraken.test/0/public/Ticker',
  BYBIT_API_URL: 'https://bybit.test/v5/market/tickers',
  OKX_API_URL: 'https://okx.test/api/v5/market/ticker',
  // bitstamp and coinbase-exchange URLs are only needed when their flags are on.
  BITSTAMP_API_URL: 'https://bitstamp.test/api/v2/ticker',
  COINBASE_EXCHANGE_API_URL: 'https://cbx.test',
};

// ENV with disabled providers enabled.
const ENV_ALL = {
  ...ENV,
  ENABLE_BITSTAMP: '1',
  ENABLE_COINBASE_EXCHANGE: '1',
};

// ENV with bitstamp enabled (the deployed Worker's setting).
const ENV_BITSTAMP = { ...ENV, ENABLE_BITSTAMP: '1' };

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const host = Object.keys(routes).find((key) => url.includes(key));
    if (!host) throw new Error('unexpected upstream ' + url);
    const stub = routes[host];
    if (stub.throws) throw new Error(stub.throws);
    return {
      ok: (stub.status || 200) < 400,
      status: stub.status || 200,
      json: async () => stub.body,
    };
  };
  impl.calls = calls;
  return impl;
}

// Response shape helpers (shape verified against official API docs).
// Kraken: GET /0/public/Ticker?pair=ETHUSDC
//   { error: [], result: { XETHZUSDC: { c: ["price", "lotvol"], ... } } }
//   Internal pair key (XETHZUSDC) may differ from query string; parser uses
//   first key in result[]. No per-tick timestamp; parser uses fetch time.
const kraken = (price) => ({
  body: {
    error: [],
    result: { XETHZUSDC: { c: [String(price), '0.41500000'] } },
  },
});

// Bybit: GET /v5/market/tickers?category=spot&symbol=ETHUSDC
//   { retCode: 0, result: { list: [{ symbol, lastPrice }] }, time: ms }
const bybit = (price, time = FRESH) => ({
  body: {
    retCode: 0,
    retMsg: 'OK',
    result: { category: 'spot', list: [{ symbol: 'ETHUSDC', lastPrice: String(price) }] },
    time: time,
  },
});

// OKX: GET /api/v5/market/ticker?instId=ETH-USDC
//   { code: "0", data: [{ instId, last, ts }] }
const okx = (price, ts = FRESH) => ({
  body: { code: '0', msg: '', data: [{ instId: 'ETH-USDC', last: String(price), ts: String(ts) }] },
});

// Bitstamp: GET /api/v2/ticker/ethusdc/
//   { last, timestamp: unix-seconds (meaning unverified; observed as HTTP response
//   time in 3 live calls on 2026-11-23, not confirmed as last-trade time), market_type: "SPOT" }
const bitstamp = (price, seconds = Math.floor(FRESH / 1000)) => ({
  body: {
    last: String(price),
    timestamp: String(seconds),
    market_type: 'SPOT',
  },
});

// Coinbase Exchange: GET /products/ETH-USDC/ticker (needs User-Agent)
//   { price, time: ISO-8601, ... }
const coinbaseExchange = (price, iso = new Date(FRESH).toISOString()) => ({
  body: { price: String(price), time: iso, trade_id: 1, size: '0.1', bid: '1', ask: '2', volume: '3' },
});

// Helper: run a single named provider against given routes.
async function quoteWith(name, routes, env = ENV, extraOpts = {}) {
  const allProviders = defaultProviders(env);
  const providers = allProviders.filter((provider) => provider.name === name);
  const fetchImpl = fakeFetch(routes);
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
    ...extraOpts,
  });
  return { payload, fetchImpl };
}

// --- provider set -------------------------------------------------------------

test('PROVIDER_ORDER is exactly kraken, bybit, okx, bitstamp', () => {
  assert.deepEqual(PROVIDER_ORDER, ['kraken', 'bybit', 'okx', 'bitstamp']);
});

test('default active set is kraken, bybit, okx (no bitstamp or coinbase-exchange)', () => {
  const names = defaultProviders(ENV).map((p) => p.name);
  // Exact set and order.
  assert.deepEqual(names, ['kraken', 'bybit', 'okx']);
});

test('ENABLE_BITSTAMP=1 adds bitstamp after the active three', () => {
  const names = defaultProviders({ ...ENV, ENABLE_BITSTAMP: '1' }).map((p) => p.name);
  assert.ok(names.includes('bitstamp'), 'bitstamp must be in list when flag is set');
  assert.ok(names.includes('kraken'), 'kraken must still be present');
  assert.ok(names.includes('bybit'), 'bybit must still be present');
  assert.ok(names.includes('okx'), 'okx must still be present');
});

test('ENABLE_COINBASE_EXCHANGE=1 adds coinbase-exchange after the active three', () => {
  const names = defaultProviders({ ...ENV, ENABLE_COINBASE_EXCHANGE: '1' }).map((p) => p.name);
  assert.ok(names.includes('coinbase-exchange'), 'coinbase-exchange must be in list when flag is set');
  assert.ok(names.includes('kraken'), 'kraken must still be present');
});

test('both flags on: all five providers present', () => {
  const names = defaultProviders(ENV_ALL).map((p) => p.name);
  for (const n of ['kraken', 'bybit', 'okx', 'bitstamp', 'coinbase-exchange']) {
    assert.ok(names.includes(n), n + ' must be present when both flags are on');
  }
});

test('mock mode produces one entry per active provider', () => {
  const payload = mockQuote({ pair: 'ETH/USDC', mockPriceX1E6: 3200000000, now: () => NOW });
  // Names must match PROVIDER_ORDER exactly.
  assert.deepEqual(
    payload.providers.map((q) => q.name),
    PROVIDER_ORDER,
  );
  assert.ok(payload.providers.every((q) => q.price_x1e6 === 3200000000));
  assert.ok(payload.providers.every((q) => q.mock === true));
  assert.equal(payload.mode, 'mock');
});

test('MOCK_TIMESTAMP_OFFSET_MS shifts the mock timestamp and defaults to 0', () => {
  const base = mockQuote({ pair: 'ETH/USDC', now: () => NOW });
  assert.equal(base.providers[0].timestamp, new Date(NOW).toISOString());
  assert.equal(base.providers[0].age_ms, 0);

  const shifted = mockQuote({
    pair: 'ETH/USDC',
    now: () => NOW,
    env: { MOCK_TIMESTAMP_OFFSET_MS: '300000' },
  });
  assert.equal(shifted.providers[0].timestamp, new Date(NOW + 300000).toISOString());
  // age_ms stays 0: the contract must judge the timestamp on its own clock.
  assert.equal(shifted.providers[0].age_ms, 0);
});

// --- pair parsing -------------------------------------------------------------

test('pair parsing separates base from quote', () => {
  assert.deepEqual(splitPair('eth/usdc'), {
    symbol: 'ETHUSDC',
    base: 'ETH',
    quote: 'USDC',
    display: 'ETH/USDC',
  });
  assert.throws(() => splitPair(''), /pair is required/);
});

test('settings read only the env object they are given', () => {
  assert.equal(settings({}).minSources, 2);
  assert.equal(settings({ MIN_SOURCES: '3' }).minSources, 3);
  assert.equal(settings({ MAX_QUOTE_AGE_MS: 'abc' }).maxAgeMs, 60000);
});

// --- kraken ------------------------------------------------------------------

test('kraken parses a valid ticker (XETHZUSDC key, fetch time as timestamp)', async () => {
  const { payload } = await quoteWith('kraken', { 'kraken.test': kraken(1809.47) });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].name, 'kraken');
  assert.equal(payload.providers[0].price_x1e6, 1809470000);
  // age_ms must be 0 because timestamp = fetch time (NOW).
  assert.equal(payload.providers[0].age_ms, 0);
  assert.deepEqual(payload.dropped_sources, []);
});

test('kraken rejects a non-empty error array', async () => {
  const { payload } = await quoteWith('kraken', {
    'kraken.test': { body: { error: ['EQuery:Unknown asset pair'], result: {} } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'kraken', reason: 'malformed_response' }]);
});

test('kraken rejects an empty result object', async () => {
  const { payload } = await quoteWith('kraken', {
    'kraken.test': { body: { error: [], result: {} } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'kraken', reason: 'malformed_response' }]);
});

test('kraken rejects a missing c field', async () => {
  const { payload } = await quoteWith('kraken', {
    'kraken.test': { body: { error: [], result: { XETHZUSDC: { a: ['1809.47', '1', '1.000'] } } } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'kraken', reason: 'malformed_response' }]);
});

test('kraken rejects a zero price', async () => {
  const { payload } = await quoteWith('kraken', {
    'kraken.test': { body: { error: [], result: { XETHZUSDC: { c: ['0', '1'] } } } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'kraken', reason: 'invalid_price' }]);
});

test('kraken requests the ETHUSDC pair', async () => {
  const { fetchImpl } = await quoteWith('kraken', { 'kraken.test': kraken(1809.47) });

  assert.ok(fetchImpl.calls[0].includes('pair=ETHUSDC'), fetchImpl.calls[0]);
});

test('kraken uses key containing ETH (key need not equal exact pair name)', async () => {
  // Kraken returns XETHZUSDC regardless of query string; parser must accept it.
  const { payload } = await quoteWith('kraken', {
    'kraken.test': {
      body: { error: [], result: { XETHZUSDC: { c: ['1812.50', '0.3'] } } },
    },
  });
  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].price_x1e6, 1812500000);
});

test('kraken result with an unrelated key (no ETH) is rejected', async () => {
  const { payload } = await quoteWith('kraken', {
    'kraken.test': {
      body: { error: [], result: { XXBTZUSD: { c: ['60000.00', '1.0'] } } },
    },
  });
  assert.deepEqual(payload.dropped_sources, [{ name: 'kraken', reason: 'malformed_response' }]);
});

// --- bybit -------------------------------------------------------------------

test('bybit parses a valid ticker', async () => {
  const { payload } = await quoteWith('bybit', { 'bybit.test': bybit(1808.94) });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].price_x1e6, 1808940000);
  assert.equal(payload.providers[0].timestamp, new Date(FRESH).toISOString());
});

test('bybit rejects a malformed payload', async () => {
  const { payload } = await quoteWith('bybit', {
    'bybit.test': { body: { retCode: 0, result: { list: [] } } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bybit', reason: 'malformed_response' }]);
});

test('bybit rejects a different symbol', async () => {
  const { payload } = await quoteWith('bybit', {
    'bybit.test': {
      body: { retCode: 0, result: { list: [{ symbol: 'ETHUSDT', lastPrice: '1808.94' }] }, time: FRESH },
    },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bybit', reason: 'wrong_pair' }]);
});

test('bybit rejects a zero price', async () => {
  const { payload } = await quoteWith('bybit', {
    'bybit.test': {
      body: { retCode: 0, result: { list: [{ symbol: 'ETHUSDC', lastPrice: '0' }] }, time: FRESH },
    },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bybit', reason: 'invalid_price' }]);
});

test('bybit rejects a stale timestamp', async () => {
  const { payload } = await quoteWith('bybit', { 'bybit.test': bybit(1808.94, NOW - 120000) });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bybit', reason: 'stale' }]);
});

test('bybit requests the ETHUSDC symbol', async () => {
  const { fetchImpl } = await quoteWith('bybit', { 'bybit.test': bybit(1808.94) });

  assert.ok(fetchImpl.calls[0].includes('symbol=ETHUSDC'), fetchImpl.calls[0]);
  assert.ok(fetchImpl.calls[0].includes('category=spot'), fetchImpl.calls[0]);
});

// --- okx ---------------------------------------------------------------------

test('okx parses a valid ticker', async () => {
  const { payload } = await quoteWith('okx', { 'okx.test': okx(1809.47) });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].name, 'okx');
  assert.equal(payload.providers[0].price_x1e6, 1809470000);
  assert.equal(payload.providers[0].timestamp, new Date(FRESH).toISOString());
  assert.deepEqual(payload.dropped_sources, []);
});

test('okx rejects a malformed payload', async () => {
  const { payload } = await quoteWith('okx', {
    'okx.test': { body: { code: '0', data: [] } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'malformed_response' }]);
});

test('okx rejects a different instrument', async () => {
  const { payload } = await quoteWith('okx', {
    'okx.test': {
      body: { code: '0', data: [{ instId: 'ETH-USDT', last: '1809.47', ts: String(FRESH) }] },
    },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'wrong_pair' }]);
});

test('okx rejects a zero price', async () => {
  const { payload } = await quoteWith('okx', {
    'okx.test': { body: { code: '0', data: [{ instId: 'ETH-USDC', last: '0', ts: String(FRESH) }] } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'invalid_price' }]);
});

test('okx rejects a stale timestamp', async () => {
  const { payload } = await quoteWith('okx', { 'okx.test': okx(1809.47, NOW - 120000) });

  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'stale' }]);
});

test('okx requests the ETH-USDC instrument', async () => {
  const { fetchImpl } = await quoteWith('okx', { 'okx.test': okx(1809.47) });

  assert.ok(fetchImpl.calls[0].includes('instId=ETH-USDC'), fetchImpl.calls[0]);
});

// --- okx 429 retry -----------------------------------------------------------

test('okx: first 429 triggers one retry; retry succeeds -> quote accepted', async () => {
  let callCount = 0;
  const fetchImpl = async (url) => {
    callCount++;
    if (callCount === 1) return { ok: false, status: 429, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => okx(1809.47).body,
    };
  };
  const sleepDelays = [];
  const sleep = async (ms) => { sleepDelays.push(ms); };
  const random = () => 0.5; // deterministic: delay = floor(0.5*151)+150 = 225

  const providers = defaultProviders(ENV).filter((p) => p.name === 'okx');
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep,
    random,
  });

  assert.equal(callCount, 2, 'exactly two fetch calls (first + one retry)');
  assert.equal(sleepDelays.length, 1, 'exactly one sleep');
  assert.ok(sleepDelays[0] >= 150 && sleepDelays[0] <= 300, 'delay in [150, 300]');
  assert.equal(payload.sources_count, 1);
  assert.deepEqual(payload.dropped_sources, []);
});

test('retry fails with 500 -> reason http_500', async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    if (callCount === 1) return { ok: false, status: 429, json: async () => ({}) };
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const sleep = async () => {};
  const random = () => 0.5;

  const providers = defaultProviders(ENV).filter((p) => p.name === 'okx');
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep,
    random,
  });

  assert.equal(callCount, 2, 'two fetch calls');
  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'http_500' }]);
});

test('retry throws -> reason request_failed', async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    if (callCount === 1) return { ok: false, status: 429, json: async () => ({}) };
    throw new Error('socket reset during retry');
  };
  const sleep = async () => {};
  const random = () => 0.5;

  const providers = defaultProviders(ENV).filter((p) => p.name === 'okx');
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep,
    random,
  });

  assert.equal(callCount, 2, 'two fetch calls');
  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'request_failed' }]);
});

test('kraken 429 then success is accepted', async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    if (callCount === 1) return { ok: false, status: 429, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => kraken(1810.0).body };
  };
  const sleep = async () => {};
  const random = () => 0.5;

  const providers = defaultProviders(ENV).filter((p) => p.name === 'kraken');
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep,
    random,
  });

  assert.equal(callCount, 2);
  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].name, 'kraken');
  assert.equal(payload.providers[0].price_x1e6, 1810000000);
});

test('bybit 429 twice -> http_429', async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    return { ok: false, status: 429, json: async () => ({}) };
  };
  const sleep = async () => {};
  const random = () => 0.5;

  const providers = defaultProviders(ENV).filter((p) => p.name === 'bybit');
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep,
    random,
  });

  assert.equal(callCount, 2);
  assert.deepEqual(payload.dropped_sources, [{ name: 'bybit', reason: 'http_429' }]);
});

test('okx: non-429 errors are dropped immediately (no retry)', async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    return { ok: false, status: 503, json: async () => ({}) };
  };
  const sleep = async () => { throw new Error('sleep must not be called'); };

  const providers = defaultProviders(ENV).filter((p) => p.name === 'okx');
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep,
    random: Math.random,
  });

  assert.equal(callCount, 1, 'exactly one fetch call (no retry)');
  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'http_503' }]);
});

test('okx: network error (throws) drops immediately (no retry)', async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount++;
    throw new Error('socket hang up');
  };
  const sleep = async () => { throw new Error('sleep must not be called'); };

  const providers = defaultProviders(ENV).filter((p) => p.name === 'okx');
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep,
    random: Math.random,
  });

  assert.equal(callCount, 1);
  assert.deepEqual(payload.dropped_sources, [{ name: 'okx', reason: 'request_failed' }]);
});

// --- bitstamp (disabled by default; enabled via flag) ------------------------

test('bitstamp is NOT in defaultProviders when ENABLE_BITSTAMP is unset', () => {
  const names = defaultProviders(ENV).map((p) => p.name);
  assert.ok(!names.includes('bitstamp'), 'bitstamp must be absent without flag');
});

test('bitstamp parses a valid ticker when enabled', async () => {
  const { payload } = await quoteWith('bitstamp', { 'bitstamp.test': bitstamp(1809.48) }, ENV_ALL);

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].price_x1e6, 1809480000);
  assert.equal(payload.providers[0].timestamp, new Date(FRESH).toISOString());
});

test('bitstamp rejects a non-spot market when enabled', async () => {
  const { payload } = await quoteWith('bitstamp', {
    'bitstamp.test': {
      body: { last: '1809.48', timestamp: String(Math.floor(FRESH / 1000)), market_type: 'FUTURES' },
    },
  }, ENV_ALL);

  assert.deepEqual(payload.dropped_sources, [{ name: 'bitstamp', reason: 'malformed_response' }]);
});

test('bitstamp rejects a stale timestamp when enabled', async () => {
  const { payload } = await quoteWith('bitstamp', {
    'bitstamp.test': bitstamp(1809.48, Math.floor((NOW - 120000) / 1000)),
  }, ENV_ALL);

  assert.deepEqual(payload.dropped_sources, [{ name: 'bitstamp', reason: 'stale' }]);
});

test('bitstamp builds the ethusdc path when enabled', async () => {
  const { fetchImpl } = await quoteWith('bitstamp', { 'bitstamp.test': bitstamp(1809.48) }, ENV_ALL);

  assert.ok(fetchImpl.calls[0].endsWith('/api/v2/ticker/ethusdc/'), fetchImpl.calls[0]);
});

// --- coinbase-exchange (disabled by default; enabled via flag) ---------------

test('coinbase-exchange is NOT in defaultProviders when ENABLE_COINBASE_EXCHANGE is unset', () => {
  const names = defaultProviders(ENV).map((p) => p.name);
  assert.ok(!names.includes('coinbase-exchange'), 'coinbase-exchange must be absent without flag');
});

test('coinbase-exchange parses a valid ticker when enabled', async () => {
  const { payload } = await quoteWith('coinbase-exchange', { 'cbx.test': coinbaseExchange(1809.43) }, ENV_ALL);

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].price_x1e6, 1809430000);
  assert.equal(payload.providers[0].timestamp, new Date(FRESH).toISOString());
});

test('coinbase-exchange rejects an invalid product (HTTP 400) when enabled', async () => {
  const { payload } = await quoteWith('coinbase-exchange', {
    'cbx.test': { status: 400, body: { message: 'Not allowed for delisted products' } },
  }, ENV_ALL);

  assert.deepEqual(payload.dropped_sources, [
    { name: 'coinbase-exchange', reason: 'http_400' },
  ]);
});

test('coinbase-exchange sends a user-agent header when enabled', async () => {
  const providers = defaultProviders(ENV_ALL).filter((p) => p.name === 'coinbase-exchange');
  const seen = [];
  const fetchImpl = async (_url, options) => {
    seen.push(options.headers);
    return { ok: true, status: 200, json: async () => coinbaseExchange(1809.43).body };
  };

  await liveQuote({
    pair: 'ETH/USDC',
    env: ENV_ALL,
    providers,
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
  });

  assert.equal(seen[0]['user-agent'], 'agent-judge-relayer/2.0');
});

// --- aggregation -------------------------------------------------------------

test('three active providers agree -> correct median and near-zero spread', async () => {
  const fetchImpl = fakeFetch({
    'kraken.test': kraken(1809.47),
    'bybit.test': bybit(1809.47),
    'okx.test': okx(1809.47),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
  });

  assert.equal(payload.sources_count, defaultProviders(ENV).length);
  assert.equal(payload.sufficient, true);
  assert.equal(payload.median_price_x1e6, 1809470000);
  assert.equal(payload.spread_bps, 0);
  assert.deepEqual(payload.dropped_sources, []);
  assert.equal(fetchImpl.calls.length, defaultProviders(ENV).length);
});

test('a wide outlier widens spread but not the median', async () => {
  const fetchImpl = fakeFetch({
    'kraken.test': kraken(1809.47),
    'bybit.test': bybit(2400),
    'okx.test': okx(1809.47),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
  });

  assert.equal(payload.sources_count, defaultProviders(ENV).length);
  assert.equal(payload.median_price_x1e6, 1809470000);
  assert.ok(payload.spread_bps > 2000, 'expected a wide spread, got ' + payload.spread_bps);
});

test('failing providers are dropped with their reasons', async () => {
  const fetchImpl = fakeFetch({
    'kraken.test': kraken(1809.47),
    'bybit.test': { throws: 'socket hang up' },
    'okx.test': { status: 503, body: {} },
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
  });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.sufficient, false);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'bybit', reason: 'request_failed' },
    { name: 'okx', reason: 'http_503' },
  ]);
});

test('Bybit 403 with three fresh sources -> sufficient with sources_count 3', async () => {
  const fetchImpl = fakeFetch({
    'kraken.test': kraken(1809.47),
    'bybit.test': { status: 403, body: {} },
    'okx.test': okx(1809.47),
    'bitstamp.test': bitstamp(1809.47),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV_BITSTAMP,
    providers: defaultProviders(ENV_BITSTAMP),
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
  });

  assert.equal(payload.sources_count, 3);
  assert.equal(payload.sufficient, true);
  assert.equal(payload.median_price_x1e6, 1809470000);
  assert.equal(payload.spread_bps, 0);
  assert.deepEqual(payload.dropped_sources, [{ name: 'bybit', reason: 'http_403' }]);
});

test('Bybit and OKX down -> Kraken and Bitstamp still meet min sources', async () => {
  const fetchImpl = fakeFetch({
    'kraken.test': kraken(1809.47),
    'bybit.test': { status: 403, body: {} },
    'okx.test': { status: 503, body: {} },
    'bitstamp.test': bitstamp(1809.47),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV_BITSTAMP,
    providers: defaultProviders(ENV_BITSTAMP),
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
  });

  assert.equal(payload.sources_count, 2);
  assert.equal(payload.sufficient, true);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'bybit', reason: 'http_403' },
    { name: 'okx', reason: 'http_503' },
  ]);
});

test('a timestamp far in the future is dropped', async () => {
  const fetchImpl = fakeFetch({
    'kraken.test': kraken(1809.47),
    'bybit.test': bybit(1809.47, NOW + 900000),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV).filter((p) => p.name === 'kraken' || p.name === 'bybit'),
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    random: () => 0.5,
  });

  assert.deepEqual(payload.dropped_sources, [
    { name: 'bybit', reason: 'timestamp_in_future' },
  ]);
});
