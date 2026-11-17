// Multi-provider spot quote collection for the AgentJudge relayer.
//
// Every provider below quotes ETH/USDC natively, because two sources must agree
// before the contract accepts a quote:
//   okx               GET /api/v5/market/ticker?instId=ETH-USDC
//                     -> { code: "0", data: [{ instId, last, ts, ... }] }
//                        last = last traded price, ts = ms (OKX docs: Ticker)
//   bybit             GET /v5/market/tickers?category=spot&symbol=ETHUSDC
//                     -> { retCode: 0, result: { list: [{ symbol, lastPrice }] }, time: ms }
//                        the spot list entries do not document a per-item time,
//                        so the response-level `time` (ms) is the exchange clock
//   bitstamp          GET /api/v2/ticker/ethusdc/
//                     -> { last, timestamp: unix seconds, market_type: "SPOT" }
//                        the payload carries no symbol, so the pair is fixed by
//                        the request path and cannot be cross-checked
//   coinbase-exchange GET /products/ETH-USDC/ticker (needs a User-Agent)
//                     -> { price, time: ISO-8601, ... }
//
// The four shapes were checked against the official docs and against live
// responses on 2026-11-17. Coinbase Exchange answered "Not allowed for delisted
// products" for ETH-USDC from a normal client, so that provider is expected to
// be dropped; the drop reason is reported instead of hidden.
//
// Removed on purpose:
//   CoinGecko - returns 403 to Cloudflare Worker egress.
//   CoinCap   - api.coincap.io no longer resolves (DNS).
//   Coinbase v2 spot prices - USD markets only, so it cannot answer ETH/USDC.
//     That limitation stands; use the Coinbase Exchange endpoint instead.
//
// A dropped provider never fails the request: the median and spread are computed
// from the remaining sources and every drop keeps its reason.
//
// This module is shared by the Cloudflare Worker, the local Node server and the
// tests, so it never reads process.env at import time. Settings arrive through
// options.env. The Cache API does not work on *.workers.dev, so caching is a
// best-effort in-isolate Map in worker.js, not a guarantee.

export const PROVIDER_ORDER = ['okx', 'bybit', 'bitstamp', 'coinbase-exchange'];

export const DEFAULTS = {
  maxAgeMs: 60000,
  minSources: 2,
  upstreamTimeoutMs: 8000,
  mockPriceX1E6: 3200000000,
};

const QUOTE_ASSETS = ['USDC', 'USDT', 'USD', 'EUR', 'BTC', 'ETH'];

function providerError(reason) {
  const error = new Error(reason);
  error.providerReason = reason;
  return error;
}

function positivePrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) throw providerError('invalid_price');
  return price;
}

function positiveTimestamp(value) {
  const timestampMs = Number(value);
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    throw providerError('malformed_response');
  }
  return timestampMs;
}

function readPositive(source, key, fallback) {
  const raw = source ? source[key] : undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function settings(env = {}) {
  return {
    maxAgeMs: readPositive(env, 'MAX_QUOTE_AGE_MS', DEFAULTS.maxAgeMs),
    minSources: readPositive(env, 'MIN_SOURCES', DEFAULTS.minSources),
    timeoutMs: readPositive(env, 'UPSTREAM_TIMEOUT_MS', DEFAULTS.upstreamTimeoutMs),
    mockPriceX1E6: readPositive(env, 'MOCK_PRICE_X1E6', DEFAULTS.mockPriceX1E6),
  };
}

export function normalizePair(pair) {
  const source = pair === undefined || pair === null ? 'ETH/USDC' : String(pair);
  const raw = source.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!raw) throw new Error('pair is required');
  return raw;
}

export function splitPair(pair) {
  const symbol = normalizePair(pair);
  const quote = QUOTE_ASSETS.find(
    (asset) => symbol.length > asset.length && symbol.endsWith(asset),
  );
  if (!quote) {
    throw new Error('pair ' + symbol + ' must quote one of ' + QUOTE_ASSETS.join(', '));
  }
  const base = symbol.slice(0, -quote.length);
  return { symbol: symbol, base: base, quote: quote, display: base + '/' + quote };
}

export function providerDefinitions(env = {}) {
  const okxUrl = env.OKX_API_URL || 'https://www.okx.com/api/v5/market/ticker';
  const bybitUrl = env.BYBIT_API_URL || 'https://api.bybit.com/v5/market/tickers';
  const bitstampUrl = env.BITSTAMP_API_URL || 'https://www.bitstamp.net/api/v2/ticker';
  const coinbaseExchangeUrl =
    env.COINBASE_EXCHANGE_API_URL || 'https://api.exchange.coinbase.com';

  return [
    {
      name: 'okx',
      url: (parts) =>
        okxUrl + '?instId=' + encodeURIComponent(parts.base + '-' + parts.quote),
      parse: (body, parts) => {
        if (!body || body.code !== '0' || !Array.isArray(body.data) || body.data.length === 0) {
          throw providerError('malformed_response');
        }
        const entry = body.data[0];
        if (String(entry.instId || '').toUpperCase() !== (parts.base + '-' + parts.quote)) {
          throw providerError('wrong_pair');
        }
        return {
          price: positivePrice(entry.last),
          timestampMs: positiveTimestamp(entry.ts),
        };
      },
    },
    {
      name: 'bybit',
      url: (parts) =>
        bybitUrl +
        '?category=spot&symbol=' +
        encodeURIComponent(parts.base + parts.quote),
      parse: (body, parts) => {
        const list = body && body.result && body.result.list;
        if (!body || body.retCode !== 0 || !Array.isArray(list) || list.length === 0) {
          throw providerError('malformed_response');
        }
        const entry = list[0];
        if (String(entry.symbol || '').toUpperCase() !== (parts.base + parts.quote)) {
          throw providerError('wrong_pair');
        }
        return {
          price: positivePrice(entry.lastPrice),
          // Per-item time is undocumented for spot, so the response clock is used.
          timestampMs: positiveTimestamp(
            entry.time === undefined ? body.time : entry.time,
          ),
        };
      },
    },
    {
      name: 'bitstamp',
      url: (parts) =>
        bitstampUrl +
        '/' +
        encodeURIComponent((parts.base + parts.quote).toLowerCase()) +
        '/',
      parse: (body) => {
        if (!body || (body.market_type && body.market_type !== 'SPOT')) {
          throw providerError('malformed_response');
        }
        const seconds = Number(body.timestamp);
        if (!Number.isFinite(seconds) || seconds <= 0) {
          throw providerError('malformed_response');
        }
        return { price: positivePrice(body.last), timestampMs: seconds * 1000 };
      },
    },
    {
      name: 'coinbase-exchange',
      headers: { 'user-agent': 'agent-judge-relayer/2.0' },
      url: (parts) =>
        coinbaseExchangeUrl +
        '/products/' +
        encodeURIComponent(parts.base + '-' + parts.quote) +
        '/ticker',
      parse: (body) => {
        if (!body || body.price === undefined || body.time === undefined) {
          throw providerError('malformed_response');
        }
        const timestampMs = Date.parse(String(body.time));
        if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
          throw providerError('malformed_response');
        }
        return { price: positivePrice(body.price), timestampMs: timestampMs };
      },
    },
  ];
}

// Kept for callers written before the Worker. env is explicit now so nothing is
// read from process.env by default.
export const defaultProviders = providerDefinitions;

export async function collectProviderQuotes(options = {}) {
  const {
    pair,
    env = {},
    providers = providerDefinitions(env),
    fetchImpl = globalThis.fetch,
    now = Date.now,
    maxAgeMs = settings(env).maxAgeMs,
    timeoutMs = settings(env).timeoutMs,
  } = options;

  const parts = splitPair(pair);

  const results = await Promise.all(
    providers.map(async (provider) => {
      if (provider.supports && !provider.supports(parts)) {
        return {
          name: provider.name,
          dropped: true,
          reason: provider.unsupportedReason || 'unsupported_pair',
        };
      }

      let response;
      try {
        response = await fetchImpl(provider.url(parts), {
          method: 'GET',
          headers: { accept: 'application/json', ...(provider.headers || {}) },
          signal:
            typeof AbortSignal !== 'undefined' && AbortSignal.timeout
              ? AbortSignal.timeout(timeoutMs)
              : undefined,
        });
      } catch (error) {
        return { name: provider.name, dropped: true, reason: 'request_failed' };
      }

      if (!response || !response.ok) {
        const status = response ? response.status : 0;
        return { name: provider.name, dropped: true, reason: 'http_' + status };
      }

      const receivedAt = now();
      let parsed;
      try {
        parsed = provider.parse(await response.json(), parts, receivedAt);
      } catch (error) {
        const reason =
          error && error.providerReason ? error.providerReason : 'invalid_response';
        return { name: provider.name, dropped: true, reason: reason };
      }

      const price = Number(parsed.price);
      if (!Number.isFinite(price) || price <= 0) {
        return { name: provider.name, dropped: true, reason: 'invalid_price' };
      }

      const stamp = Number(parsed.timestampMs);
      const timestampMs = Number.isFinite(stamp) && stamp > 0 ? stamp : receivedAt;
      const ageMs = receivedAt - timestampMs;
      if (ageMs > maxAgeMs) {
        return { name: provider.name, dropped: true, reason: 'stale' };
      }
      if (ageMs < -maxAgeMs) {
        return { name: provider.name, dropped: true, reason: 'timestamp_in_future' };
      }

      return {
        name: provider.name,
        dropped: false,
        quote: {
          name: provider.name,
          price_x1e6: Math.round(price * 1e6),
          timestamp: new Date(timestampMs).toISOString(),
          age_ms: Math.max(0, ageMs),
        },
      };
    }),
  );

  return {
    pair: parts.display,
    quotes: results.filter((item) => !item.dropped).map((item) => item.quote),
    dropped: results
      .filter((item) => item.dropped)
      .map(({ name, reason }) => ({ name: name, reason: reason })),
  };
}

export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function roundTo2(value) {
  return Math.round(value * 100) / 100;
}

export function buildQuotePayload(options = {}) {
  const {
    pair,
    reference = null,
    quotes = [],
    dropped = [],
    minSources = DEFAULTS.minSources,
    mode = 'live',
  } = options;

  const prices = quotes.map((quote) => quote.price_x1e6);
  const medianPrice = median(prices);
  const spreadBps =
    prices.length < 2 || medianPrice <= 0
      ? 0
      : roundTo2(((Math.max(...prices) - Math.min(...prices)) / medianPrice) * 10000);

  return {
    pair: splitPair(pair).display,
    reference: reference,
    mode: mode,
    providers: quotes,
    median_price_x1e6: medianPrice,
    spread_bps: spreadBps,
    sources_count: quotes.length,
    min_sources: minSources,
    sufficient: quotes.length >= minSources,
    dropped_sources: dropped,
  };
}

export async function liveQuote(options = {}) {
  const { pair, reference = null, env = {} } = options;
  const minSources = options.minSources || settings(env).minSources;
  const collected = await collectProviderQuotes({ ...options, env });
  return buildQuotePayload({
    pair: pair,
    reference: reference,
    quotes: collected.quotes,
    dropped: collected.dropped,
    minSources: minSources,
    mode: 'live',
  });
}

export function mockQuote(options = {}) {
  const {
    pair = 'ETH/USDC',
    reference = null,
    env = {},
    minSources = settings(env).minSources,
    now = Date.now,
  } = options;
  const mockPriceX1E6 = options.mockPriceX1E6 || settings(env).mockPriceX1E6;

  const timestamp = new Date(now()).toISOString();
  const quotes = PROVIDER_ORDER.map((name) => ({
    name: name,
    price_x1e6: mockPriceX1E6,
    timestamp: timestamp,
    age_ms: 0,
    mock: true,
  }));

  return buildQuotePayload({
    pair: pair,
    reference: reference,
    quotes: quotes,
    dropped: [],
    minSources: minSources,
    mode: 'mock',
  });
}
