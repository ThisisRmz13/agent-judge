'use strict';

// Multi-provider spot quote collection for the AgentJudge relayer.
//
// Upstream shapes verified by probing the live endpoints on 2026-11-16:
//   CoinGecko { "ethereum": { "usd": 1845.98, "last_updated_at": 1794840800 } }
//   Kraken    { "error": [], "result": { "XETHZUSD": { "c": ["1852.67000", "0.016"] } } }
//   Coinbase  { "data": { "amount": "1847.155", "base": "ETH", "currency": "USD" } }
//   CoinCap   { "data": { "id": "ethereum", "priceUsd": "1847.61", "timestamp": 1794840800000 } }
//
// Provider order is CoinGecko, Kraken, Coinbase and then CoinCap as the fourth
// fallback. Binance is deliberately absent: it rejects requests from US-region
// cloud IPs such as Railway or AWS Lambda (where Netlify Functions run).
//
// CoinCap's api.coincap.io host did not resolve while this step was built, so
// that provider is expected to be dropped until COINCAP_API_URL points at a
// reachable host. A dropped provider never fails the request: the median and
// spread are computed from whatever agreeing sources remain.

const MAX_QUOTE_AGE_MS = Number(process.env.MAX_QUOTE_AGE_MS || 60000);
const MIN_SOURCES = Number(process.env.MIN_SOURCES || 2);
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 8000);
const MOCK_PRICE_X1E6 = Number(process.env.MOCK_PRICE_X1E6 || 3200000000);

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

function normalizePair(pair) {
  const source = pair === undefined || pair === null ? 'ETH/USDC' : String(pair);
  const raw = source.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!raw) throw new Error('pair is required');
  return raw;
}

function splitPair(pair) {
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

function usdEquivalent(quote) {
  // Kraken lists ETHUSD and Coinbase quotes ETH-USD, so a USDC quote is treated
  // as its USD peg equivalent to keep both sources usable for the demo pair.
  return quote === 'USDC' ? 'USD' : quote;
}

function krakenPair(parts) {
  return parts.base + usdEquivalent(parts.quote);
}

function coinbasePair(parts) {
  return parts.base + '-' + usdEquivalent(parts.quote);
}

function defaultProviders(env = process.env) {
  const coingeckoUrl = env.COINGECKO_API_URL || 'https://api.coingecko.com/api/v3/simple/price';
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
      url: (parts) => krakenUrl + '?pair=' + encodeURIComponent(krakenPair(parts)),
      parse: (body, _parts, receivedAt) => {
        const result = body && body.result;
        const failed = Array.isArray(body && body.error) && body.error.length > 0;
        if (!result || failed) return { price: NaN, timestampMs: receivedAt };
        // Kraken names the ticker per market (XETHZUSD for ETHUSD), so the only
        // stable access path is the single entry of the result object.
        const ticker = Object.values(result)[0];
        if (!ticker || !Array.isArray(ticker.c)) {
          return { price: NaN, timestampMs: receivedAt };
        }
        return { price: Number(ticker.c[0]), timestampMs: receivedAt };
      },
    },
    {
      name: 'coinbase',
      url: (parts) => coinbaseUrl + '/' + encodeURIComponent(coinbasePair(parts)) + '/spot',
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

async function collectProviderQuotes(options = {}) {
  const {
    pair,
    providers = defaultProviders(),
    fetchImpl = globalThis.fetch,
    now = Date.now,
    maxAgeMs = MAX_QUOTE_AGE_MS,
    timeoutMs = UPSTREAM_TIMEOUT_MS,
  } = options;

  const parts = splitPair(pair);

  const results = await Promise.all(
    providers.map(async (provider) => {
      let response;
      try {
        response = await fetchImpl(provider.url(parts), {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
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
      if (receivedAt - timestampMs > maxAgeMs) {
        return { name: provider.name, dropped: true, reason: 'stale' };
      }

      return {
        name: provider.name,
        dropped: false,
        quote: {
          name: provider.name,
          price_x1e6: Math.round(price * 1e6),
          timestamp: new Date(timestampMs).toISOString(),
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

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function roundTo2(value) {
  return Math.round(value * 100) / 100;
}

function buildQuotePayload(options = {}) {
  const {
    pair,
    reference = null,
    quotes = [],
    dropped = [],
    minSources = MIN_SOURCES,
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

async function liveQuote(options = {}) {
  const { pair, reference = null, minSources = MIN_SOURCES } = options;
  const collected = await collectProviderQuotes(options);
  return buildQuotePayload({
    pair: pair,
    reference: reference,
    quotes: collected.quotes,
    dropped: collected.dropped,
    minSources: minSources,
    mode: 'live',
  });
}

function mockQuote(options = {}) {
  const {
    pair = 'ETH/USDC',
    reference = null,
    mockPriceX1E6 = MOCK_PRICE_X1E6,
    minSources = MIN_SOURCES,
    now = Date.now,
  } = options;

  const timestamp = new Date(now()).toISOString();
  const quotes = ['coingecko', 'kraken', 'coinbase', 'coincap'].map((name) => ({
    name: name,
    price_x1e6: mockPriceX1E6,
    timestamp: timestamp,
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

module.exports = {
  MAX_QUOTE_AGE_MS,
  MIN_SOURCES,
  MOCK_PRICE_X1E6,
  UPSTREAM_TIMEOUT_MS,
  buildQuotePayload,
  collectProviderQuotes,
  defaultProviders,
  liveQuote,
  median,
  mockQuote,
  normalizePair,
  splitPair,
};
