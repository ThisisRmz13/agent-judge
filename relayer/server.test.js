import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  defaultProviders,
  liveQuote,
  mockQuote,
  settings,
  splitPair,
} from './providers.js';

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
  body: { error: [], result: { ETHUSDC: { c: [String(price), '0.016'] } } },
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

test('settings read only the env object they are given', () => {
  assert.equal(settings({}).minSources, 2);
  assert.equal(settings({ MIN_SOURCES: '3' }).minSources, 3);
  assert.equal(settings({ MAX_QUOTE_AGE_MS: 'abc' }).maxAgeMs, 60000);
});

test('four agreeing USD providers produce the agreed median and zero spread', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1847.61),
    'kraken.test': kraken('1847.61'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USD',
    reference: '1847.61',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.pair, 'ETH/USD');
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

test('kraken is queried with the direct ETHUSDC market', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1847.61),
    'kraken.test': kraken('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.ok(
    fetchImpl.calls.some((url) => url.includes('pair=ETHUSDC')),
    'expected a pair=ETHUSDC request, got ' + fetchImpl.calls.join(', '),
  );
});

test('a USDC quote drops coinbase as unsupported instead of faking a USD market', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1847.61),
    'kraken.test': kraken('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USDC',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 3);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'coinbase', reason: 'unsupported_quote' },
  ]);
  assert.equal(fetchImpl.calls.length, 3);
});

test('an outlier widens the spread but does not move the median', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1845.98),
    'kraken.test': kraken('2400'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USD',
    env: ENV,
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
    pair: 'ETH/USD',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 3);
  assert.equal(payload.sufficient, true);
  assert.deepEqual(payload.dropped_sources, [
    { name: 'coincap', reason: 'request_failed' },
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
    pair: 'ETH/USD',
    env: ENV,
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
    pair: 'ETH/USD',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.equal(payload.sources_count, 3);
  assert.ok(
    payload.dropped_sources.some(
      (item) => item.name === 'coingecko' && item.reason === 'stale',
    ),
  );
});

test('a timestamp beyond the age window in the future is dropped', async () => {
  const future = NOW + 900000;
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1845.98),
    'kraken.test': kraken('1847.61'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': coincap('1847.61', future),
  });

  const payload = await liveQuote({
    pair: 'ETH/USD',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  assert.ok(
    payload.dropped_sources.some(
      (item) => item.name === 'coincap' && item.reason === 'timestamp_in_future',
    ),
  );
});

test('a provider entry carries the timestamp it was observed at', async () => {
  const fetchImpl = fakeFetch({
    'coingecko.test': coingecko(1847.61),
    'kraken.test': kraken('1847.61'),
    'coinbase.test': coinbase('1847.61'),
    'coincap.test': coincap('1847.61'),
  });

  const payload = await liveQuote({
    pair: 'ETH/USD',
    env: ENV,
    providers: defaultProviders(ENV),
    fetchImpl: fetchImpl,
    now: () => NOW,
  });

  const coingeckoEntry = payload.providers.find((quote) => quote.name === 'coingecko');
  assert.equal(coingeckoEntry.timestamp, new Date(FRESH).toISOString());
  assert.ok(coingeckoEntry.age_ms >= 0);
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
