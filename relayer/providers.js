// Multi-provider spot quote collection for the AgentJudge relayer.
//
// Upstream shapes verified by probing the live endpoints on 2026-11-16:
//   CoinGecko { "ethereum": { "usd": 1845.98, "last_updated_at": 1794840800 } }
//   Kraken    { "error": [], "result": { "ETHUSDC": { "c": ["1852.67000", "0.016"] } } }
//   Coinbase  { "data": { "amount": "1847.155", "base": "ETH", "currency": "USD" } }
//   CoinCap   { "data": { "id": "ethereum", "priceUsd": "1847.61", "timestamp": 1794840800000 } }
//
// Provider order is CoinGecko, Kraken, Coinbase and then CoinCap as the fourth
// fallback. Binance is deliberately absent: it rejects requests from US-region
// cloud IPs, and Cloudflare Workers egress from many regions.
//
// Kraken is queried with the direct market symbol (ETHUSDC for ETH/USDC).
// Coinbase only lists USD markets, so a USDC (or any non-USD) quote drops that
// provider with reason "unsupported_quote": a known limitation of using
// Coinbase as the third source for the demo pair.
//
// CoinCap's api.coincap.io host did not resolve while this was built, so that
// provider is expected to be dropped until COINCAP_API_URL points at a
// reachable host. A dropped provider never fails the request: the median and
// spread are computed from whatever agreeing sources remain.
//
// This module is shared by the Cloudflare Worker, the local Node server and the
// tests, so it never reads process.env at import time. Every setting arrives
// through options.env, which the caller chooses (process.env in Node, the
// Worker's env binding in Cloudflare). The Cache API is not available on
// *.workers.dev, so response caching lives in worker.js as an in-isolate Map.

export const PROVIDER_ORDER = ['coingecko', 'kraken', 'coinbase', 'coincap'];

export const DEFAULTS = {
  maxAgeMs: 60000,
  minSources: 2,
  upstreamTimeoutMs: 8000,
  mockPriceX1E6: 3200000000,
};

const QUOTE_ASSETS = ['USDC', 'USDT', 'USD', 'EUR', 'BTC', 'ETH'];

const COINGECKO_IDS = {
  ETH: 'ethereum',
  BTC: 'bitcoin',
  SOL: 'solana',
  MATIC: 'matic-network',
  AVAX: 'avalanche-2',
  LINK: 'chainlink',
  DOGE: 'dogecoin',
  ADA: 'cardano',
};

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

function coingeckoId(base) {
  return COINGECKO_IDS[base] || base.toLowerCase();
}

export function providerDefinitions(env = {}) {
  const coingeckoUrl =
    env.COINGECKO_API_URL || 'https://api.coingecko.com/api/v3/simple/price';
  const krakenUrl = env.KRAKEN_API_URL || 'https://api.kraken.com/0/public/Ticker';
  const coinbaseUrl = env.COINBASE_API_URL || 'https://api.coinbase.com/v2/prices';
  const coincapUrl = env.COINCAP_API_URL || 'https://api.coincap.io/v2/assets';

  return [
    {
      name: 'coingecko',
      url: (parts) =>
        coingeckoUrl +
        '?ids=' +
        encodeURIComponent(coingeckoId(parts.base)) +
        '&vs_currencies=usd&include_last_updated_at=true',
      parse: (body, parts, receivedAt) => {
        const entry = body && body[coingeckoId(parts.base)];
        if (!entry) return { price: NaN, timestampMs: receivedAt };
        const updatedAt = Number(entry.last_updated_at) * 1000;
        return {
          price: Number(entry.usd),
          timestampMs: Number.isFinite(updatedAt) ? updatedAt : receivedAt,
        };
      },
    },
    {
      name: 'kraken',
      // Kraken's public ticker takes the direct market symbol, so ETH/USDC is
      // queried as ETHUSDC rather than the legacy XETHZUSD alias.
      url: (parts) =>
        krakenUrl + '?pair=' + encodeURIComponent(parts.base + parts.quote),
      parse: (body, _parts, receivedAt) => {
        const result = body && body.result;
        const failed = Array.isArray(body && body.error) && body.error.length > 0;
        if (!result || failed) return { price: NaN, timestampMs: receivedAt };
        const ticker = Object.values(result)[0];
        if (!ticker || !Array.isArray(ticker.c)) {
          return { price: NaN, timestampMs: receivedAt };
        }
        return { price: Number(ticker.c[0]), timestampMs: receivedAt };
      },
    },
    {
      name: 'coinbase',
      // Coinbase's spot endpoint only lists USD markets.
      supports: (parts) => parts.quote === 'USD',
      unsupportedReason: 'unsupported_quote',
      url: (parts) =>
        coinbaseUrl + '/' + encodeURIComponent(parts.base + '-' + parts.quote) + '/spot',
      parse: (body, _parts, receivedAt) => {
        const data = (body && body.data) || {};
        // Coinbase's spot price carries no timestamp; the fetch time stands in.
        return { price: Number(data.amount), timestampMs: receivedAt };
      },
    },
    {
      name: 'coincap',
      url: (parts) => coincapUrl + '/' + encodeURIComponent(coingeckoId(parts.base)),
      parse: (body, _parts, receivedAt) => {
        const asset = (body && body.data) || {};
        const stamp = Number(asset.timestamp);
        return {
          price: Number(asset.priceUsd),
          timestampMs: Number.isFinite(stamp) ? stamp : receivedAt,
        };
      },
    },
  ];
}

// Kept for callers and tests written before the Worker. env is explicit now so
// nothing is read from process.env by default.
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
          headers: { accept: 'application/json' },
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
        return { name: provider.name, dropped: true, reason: 'invalid_response' };
      }

      const price = Number(parsed.price);
      if (!Number.isFinite(price) || price <= 0) {
        return { name: provider.name, dropped: true, reason: 'invalid_price' };
      }

      const stamp = Number(parsed.timestampMs);
      const timestampMs = Number.isFinite(stamp) ? stamp : receivedAt;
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
