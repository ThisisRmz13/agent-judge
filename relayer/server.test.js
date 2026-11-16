'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  defaultProviders,
  liveQuote,
  mockQuote,
  splitPair,
} = require('./providers');

const NOW = 1794840900000;
const FRESH = NOW - 5000;

const ENV = {
  COINGECKO_API_URL: 'https://coingecko.test/api/v3/simple/price',
  KRAKEN_API_URL: 'https://kraken.test/0/public/Ticker',
  COINBASE_API_URL: 'https://coinbase.test/v2/prices',
  COINCAP_API_URL: 'https://coincap.test/v2/assets',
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

const coingecko = (price, updatedAtSecond = Math.floor(FRESH / 1000)) => ({
  body: { ethereum: { usd: price, last_updated_at: updatedAtSecond } },
});

const kraken = (price) => ({
  body: { error: [], result: { XETHZUSD: { c: [String(price), '0.016'] } } },
});

const coinbase = (price) => ({
  body: { data: { amount: String(price), base: 'ETH', currency: 'USD' } },
});

const coincap = (price, timestamp = FRESH) => ({
  body: { data: { id: 'ethereum', priceUsd: String(price), timestamp: timestamp } },
});

test('pair parsing separates base from quote', () => {
  assert.deepEqual(splitPair('eth/usdc'), {
    symbol: 'ETHUSDC',
    base: 'ETH',
    quote: 'USDC',
    display: 'ETH/USDC',
  });
  assert.deepEqual(splitPair('BTC/USD'), {
    symbol: 'BTCUSD',
    base: 'BTC',
    quote: 'USD',
    display: 'BTC/USD',
  });
  assert.throws(() => splitPair(''), /pair is required/);
});

test('four agreeing providers produce the agreed median and zero spread', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1847.61),
    'kraken.test': kraken('1847.61'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    reference: '1847.61',
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.pair, 'ETH/USDC');
  assert.equal(payload.mode, 'live');
  assert.equal(payload.sources_count, 4);
  assert.equal(payload.sufficient, true);
  assert.deepEqual(
    payload.providers.map((quote) => quote.name),
    ['coingecko', 'kraken', 'coinbase', 'coincap'],
  );
  assert.equal(payload.median_price_x1e6, 1847610000);
  assert.equal(payload.spread_bps, 0);
  assert.deepEqual(payload.dropped_sources, []);
  assert.equal(fetchImpl.calls.length, 4);
  assert.ok(fetchImpl.calls.some((url) => url.endsWith('/ETH-USD/spot')));
});

test('an outlier widens the spread but does not move the median', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1845.98),
    'kraken.test': kraken('2400'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 4);
  assert.equal(payload.median_price_x1e6, 1847610000);
  assert.ok(
    payload.spread_bps > 2000 && payload.spread_bps < 3200,
    'expected a wide spread, got ' + payload.spread_bps,
  );
});

test('a failing fallback provider is dropped and the quote still succeeds', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1845.98),
    'kraken.test': kraken('1847.61'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': { throws: 'getaddrinfo ENOTFOUND coincap.test' },
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 3);
  assert.equal(payload.sufficient, true);
  assert.equal(payload.median_price_x1e6, 1847610000);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'coincap', reason: 'request_failed' },
  ]);
});

test('a coinbase outage still leaves three sources', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1845.98),
    'kraken.test': kraken('1847.61'),
    'coinbase.test': { status: 503, body: {} },
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 3);
  assert.equal(payload.sufficient, true);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'coinbase', reason: 'http_503' },
  ]);
});

test('a single surviving provider answers but flags insufficient sources', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1845.98),
    'kraken.test': { status: 500, body: { error: 'upstream down' } },
    'coinbase.test': { status: 503, body: {} },
    'coincap.test': { throws: 'socket hang up' },
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 1);
  assert.equal(payload.sufficient, false);
  assert.equal(payload.min_sources, 2);
  assert.equal(payload.spread_bps, 0);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'kraken', reason: 'http_500' },
    { name: 'coinbase', reason: 'http_503' },
    { name: 'coincap', reason: 'request_failed' },
  ]);
});

test('a stale provider is dropped', async () => {
  const staleSecond = Math.floor((NOW - 120000) / 1000);
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1845.98, staleSecond),
    'kraken.test': kraken('1847.61'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 3);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'coingecko', reason: 'stale' },
  ]);
});

test('mock mode returns four identical fake providers', () => {
  const payload = mockQuote({
    pair: 'ETH/USDC',
    reference: '3200',
    mockPriceX1E6: 3200000000,
    now: () => NOW,
  });

  assert.equal(payload.mode, 'mock');
  assert.equal(payload.sources_count, 4);
  assert.equal(payload.sufficient, true);
  assert.equal(payload.median_price_x1e6, 3200000000);
  assert.equal(payload.spread_bps, 0);
  assert.ok(payload.providers.every((quote) => quote.price_x1e6 === 3200000000));
  assert.ok(payload.providers.every((quote) => quote.mock === true));
});
