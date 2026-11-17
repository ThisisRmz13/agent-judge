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

const ENV = {
  OKX_API_URL: 'https://okx.test/api/v5/market/ticker',
  BYBIT_API_URL: 'https://bybit.test/v5/market/tickers',
  BITSTAMP_API_URL: 'https://bitstamp.test/api/v2/ticker',
  COINBASE_EXCHANGE_API_URL: 'https://cbx.test',
};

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

// Shape references: OKX Ticker, Bybit v5 market/tickers, Bitstamp v2 ticker,
// Coinbase Exchange products/{id}/ticker.
const okx = (price, ts = FRESH) => ({
  body: { code: '0', msg: '', data: [{ instId: 'ETH-USDC', last: String(price), ts: String(ts) }] },
});
const bybit = (price, time = FRESH) => ({
  body: {
    retCode: 0,
    retMsg: 'OK',
    result: { category: 'spot', list: [{ symbol: 'ETHUSDC', lastPrice: String(price) }] },
    time: time,
  },
});
const bitstamp = (price, seconds = Math.floor(FRESH / 1000)) => ({
  body: {
    last: String(price),
    timestamp: String(seconds),
    market_type: 'SPOT',
  },
});
const coinbaseExchange = (price, iso = new Date(FRESH).toISOString()) => ({
  body: { price: String(price), time: iso, trade_id: 1, size: '0.1', bid: '1', ask: '2', volume: '3' },
});

async function quoteWith(name, routes) {
  const providers = defaultProviders(ENV).filter((provider) => provider.name === name);
  const fetchImpl = fakeFetch(routes);
  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: providers,
    fetchImpl: fetchImpl,
    now: () => NOW,
  });
  return { payload, fetchImpl };
}

const HOSTS = {
  okx: 'okx.test',
  bybit: 'bybit.test',
  bitstamp: 'bitstamp.test',
  'coinbase-exchange': 'cbx.test',
};

test('pair parsing separates base from quote', () => {
  assert.deepEqual(splitPair('eth/usdc'), {
    symbol: 'ETHUSDC',
    base: 'ETH',
    quote: 'USDC',
    display: 'ETH/USDC',
  });
  assert.throws(() => splitPair(''), /pair is required/);
});

test('the active provider list is the four ETH/USDC exchanges', () => {
  assert.deepEqual(PROVIDER_ORDER, ['okx', 'bybit', 'bitstamp', 'coinbase-exchange']);
  assert.deepEqual(
    defaultProviders(ENV).map((provider) => provider.name),
    ['okx', 'bybit', 'bitstamp', 'coinbase-exchange'],
  );
});

test('settings read only the env object they are given', () => {
  assert.equal(settings({}).minSources, 2);
  assert.equal(settings({ MIN_SOURCES: '3' }).minSources, 3);
  assert.equal(settings({ MAX_QUOTE_AGE_MS: 'abc' }).maxAgeMs, 60000);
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

// --- bitstamp ----------------------------------------------------------------

test('bitstamp parses a valid ticker', async () => {
  const { payload } = await quoteWith('bitstamp', { 'bitstamp.test': bitstamp(1809.48) });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].price_x1e6, 1809480000);
  assert.equal(payload.providers[0].timestamp, new Date(FRESH).toISOString());
});

test('bitstamp rejects a malformed payload', async () => {
  const { payload } = await quoteWith('bitstamp', {
    'bitstamp.test': { body: { last: '1809.48' } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bitstamp', reason: 'malformed_response' }]);
});

test('bitstamp rejects a non-spot market', async () => {
  const { payload } = await quoteWith('bitstamp', {
    'bitstamp.test': { body: { last: '1809.48', timestamp: String(Math.floor(FRESH / 1000)), market_type: 'FUTURES' } },
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bitstamp', reason: 'malformed_response' }]);
});

test('bitstamp rejects a zero price', async () => {
  const { payload } = await quoteWith('bitstamp', { 'bitstamp.test': bitstamp(0) });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bitstamp', reason: 'invalid_price' }]);
});

test('bitstamp rejects a stale timestamp', async () => {
  const { payload } = await quoteWith('bitstamp', {
    'bitstamp.test': bitstamp(1809.48, Math.floor((NOW - 120000) / 1000)),
  });

  assert.deepEqual(payload.dropped_sources, [{ name: 'bitstamp', reason: 'stale' }]);
});

test('bitstamp builds the ethusdc path because the body carries no symbol', async () => {
  const { fetchImpl } = await quoteWith('bitstamp', { 'bitstamp.test': bitstamp(1809.48) });

  assert.ok(fetchImpl.calls[0].endsWith('/api/v2/ticker/ethusdc/'), fetchImpl.calls[0]);
});

// --- coinbase-exchange -------------------------------------------------------

test('coinbase-exchange parses a valid ticker', async () => {
  const { payload } = await quoteWith('coinbase-exchange', { 'cbx.test': coinbaseExchange(1809.43) });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.providers[0].price_x1e6, 1809430000);
  assert.equal(payload.providers[0].timestamp, new Date(FRESH).toISOString());
});

test('coinbase-exchange sends a user-agent header', async () => {
  const providers = defaultProviders(ENV).filter((p) => p.name === 'coinbase-exchange');
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push(options.headers);
    return { ok: true, status: 200, json: async () => coinbaseExchange(1809.43).body };
  };

  await liveQuote({ pair: 'ETH/USDC', env: ENV, providers, fetchImpl, now: () => NOW });

  assert.equal(seen[0]['user-agent'], 'agent-judge-relayer/2.0');
});

test('coinbase-exchange rejects a malformed payload', async () => {
  const { payload } = await quoteWith('coinbase-exchange', {
    'cbx.test': { body: { price: '1809.43' } },
  });

  assert.deepEqual(payload.dropped_sources, [
    { name: 'coinbase-exchange', reason: 'malformed_response' },
  ]);
});

test('coinbase-exchange rejects an invalid product', async () => {
  const { payload } = await quoteWith('coinbase-exchange', {
    'cbx.test': { status: 400, body: { message: 'Not allowed for delisted products' } },
  });

  assert.deepEqual(payload.dropped_sources, [
    { name: 'coinbase-exchange', reason: 'http_400' },
  ]);
});

test('coinbase-exchange rejects a zero price', async () => {
  const { payload } = await quoteWith('coinbase-exchange', { 'cbx.test': coinbaseExchange(0) });

  assert.deepEqual(payload.dropped_sources, [
    { name: 'coinbase-exchange', reason: 'invalid_price' },
  ]);
});

test('coinbase-exchange rejects a stale timestamp', async () => {
  const { payload } = await quoteWith('coinbase-exchange', {
    'cbx.test': coinbaseExchange(1809.43, new Date(NOW - 120000).toISOString()),
  });

  assert.deepEqual(payload.dropped_sources, [
    { name: 'coinbase-exchange', reason: 'stale' },
  ]);
});

// --- aggregation -------------------------------------------------------------

test('agreeing sources produce the agreed median and zero spread', async () => {
  const fetchImpl = fakeFetch({
    'okx.test': okx(1809.47),
    'bybit.test': bybit(1809.47),
    'bitstamp.test': bitstamp(1809.47),
    'cbx.test': coinbaseExchange(1809.47),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 4);
  assert.equal(payload.sufficient, true);
  assert.equal(payload.median_price_x1e6, 1809470000);
  assert.equal(payload.spread_bps, 0);
  assert.deepEqual(payload.dropped_sources, []);
  assert.equal(fetchImpl.calls.length, 4);
});

test('a wide outlier widens the spread but not the median', async () => {
  const fetchImpl = fakeFetch({
    'okx.test': okx(1809.47),
    'bybit.test': bybit(2400),
    'bitstamp.test': bitstamp(1809.47),
    'cbx.test': coinbaseExchange(1809.47),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 4);
  assert.equal(payload.median_price_x1e6, 1809470000);
  assert.ok(payload.spread_bps > 2000, 'expected a wide spread, got ' + payload.spread_bps);
});

test('failing providers are dropped with their reasons', async () => {
  const fetchImpl = fakeFetch({
    'okx.test': okx(1809.47),
    'bybit.test': { throws: 'socket hang up' },
    'bitstamp.test': { status: 503, body: {} },
    'cbx.test': { status: 400, body: { message: 'Not allowed for delisted products' } },
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.sufficient, false);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'bybit', reason: 'request_failed' },
    { name: 'bitstamp', reason: 'http_503' },
    { name: 'coinbase-exchange', reason: 'http_400' },
  ]);
});

test('a timestamp far in the future is dropped', async () => {
  const fetchImpl = fakeFetch({
    'okx.test': okx(1809.47),
    'bybit.test': bybit(1809.47, NOW + 900000),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV).filter((p) => p.name === 'okx' || p.name === 'bybit'),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.deepEqual(payload.dropped_sources, [
    { name: 'bybit', reason: 'timestamp_in_future' },
  ]);
});

test('mock mode returns the provider set with a fixed price', () => {
  const payload = mockQuote({
    pair: 'ETH/USDC',
    reference: '3200',
    mockPriceX1E6: 3200000000,
    now: () => NOW,
  });

  assert.equal(payload.mode, 'mock');
  assert.equal(payload.sources_count, 4);
  assert.deepEqual(
    payload.providers.map((quote) => quote.name),
    ['okx', 'bybit', 'bitstamp', 'coinbase-exchange'],
  );
  assert.ok(payload.providers.every((quote) => quote.price_x1e6 === 3200000000));
  assert.ok(payload.providers.every((quote) => quote.mock === true));
});
