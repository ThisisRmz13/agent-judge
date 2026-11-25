// Multi-provider spot quote collection for the AgentJudge relayer.
//
// Active providers (all quote ETH/USDC natively; two must agree before the
// contract accepts a quote):
//
//   kraken  GET /0/public/Ticker?pair=ETHUSDC
//           -> { error: [], result: { XETHZUSDC: { c: ["price", "lotvol"], ... } } }
//              Kraken returns the internal pair key (XETHZUSDC) which may differ
//              from the query string (ETHUSDC). The parser reads the first key in
//              result[]. Price: result[key].c[0] (string). No per-tick timestamp;
//              fetch time is used. (Kraken REST API docs: Get Ticker Information)
//
//   bybit   GET /v5/market/tickers?category=spot&symbol=ETHUSDC
//           -> { retCode: 0, result: { list: [{ symbol, lastPrice }] }, time: ms }
//              Per-item time is undocumented for spot, so the response-level
//              `time` (ms) is used as the exchange clock.
//
//   okx     GET /api/v5/market/ticker?instId=ETH-USDC
//           -> { code: "0", data: [{ instId, last, ts, ... }] }
//              last = last-trade price (string), ts = ms epoch (OKX docs: Ticker).
//              OKX may return 429 from shared Cloudflare egress IPs.  One retry
//              is made after a short random delay (150-300 ms); if it still fails
//              the source is dropped with reason `http_429`.
//
// Disabled by default (parsers kept; enable with env flags):
//
//   bitstamp (ENABLE_BITSTAMP=1):
//              `last` is the last-trade price. The adapter converts the exchange's
//              JSON `timestamp` field (unix seconds) to ms, so the age gate judges
//              whatever that field reports; whether it is trade time or response
//              time is not verified here. `last` can be stale on a thin book.
//              Enabled as an additional source.
//
//   coinbase-exchange (ENABLE_COINBASE_EXCHANGE=1):
//              ETH-USDC was delisted. Endpoint returns HTTP 400 "Not allowed for
//              delisted products". Removed: delisted pair.
//
// Removed entirely (no env flag):
//   CoinGecko - 403 from Cloudflare Worker egress.
//   CoinCap   - api.coincap.io no longer resolves (DNS NXDOMAIN).
//   Coinbase v2 spot - USD markets only; cannot answer ETH/USDC.
//
// Limitations (documented honestly):
//   - The quote timestamp is the response/fetch time, not the last-trade time.
//     An illiquid market can return a stale price with a fresh timestamp.
//   - Bybit may block requests from some colos (geo-dependent); with kraken
//     and okx still active the min-sources gate of 2 remains reachable.
//   - OKX rate-limits shared Cloudflare IPs; one retry is built in.
//   - The in-isolate cache is not visible across Worker requests on *.workers.dev.
//
// This module is shared by the Cloudflare Worker, the local Node server and the
// tests. It never reads process.env at import time; settings arrive via options.env.

// The four configured providers; Bitstamp is added to the active set only
// when ENABLE_BITSTAMP === '1'. mockQuote and /health read this list.
export const PROVIDER_ORDER = ['kraken', 'bybit', 'okx', 'bitstamp'];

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
  const krakenUrl = env.KRAKEN_API_URL || 'https://api.kraken.com/0/public/Ticker';
  const bybitUrl = env.BYBIT_API_URL || 'https://api.bybit.com/v5/market/tickers';
  const okxUrl = env.OKX_API_URL || 'https://www.okx.com/api/v5/market/ticker';
  const bitstampUrl = env.BITSTAMP_API_URL || 'https://www.bitstamp.net/api/v2/ticker';
  const coinbaseExchangeUrl =
    env.COINBASE_EXCHANGE_API_URL || 'https://api.exchange.coinbase.com';

  // Active providers: kraken, bybit, okx. bitstamp is appended only when
  // ENABLE_BITSTAMP === '1' (see the disabled-provider spread below).
  const active = [
    {
      name: 'kraken',
      // Kraken uses internal asset names; query with ETHUSDC and accept any result
      // key (e.g. XETHZUSDC). Official docs: GET /0/public/Ticker?pair=<symbol>.
      // Response: { error: [], result: { <key>: { c: ["price", "lotvol"], ... } } }
      // No per-tick timestamp: fetch time is used instead.
      url: (parts) =>
        krakenUrl + '?pair=' + encodeURIComponent(parts.base + parts.quote),
      parse: (body, _parts, receivedAt) => {
        if (
          !body ||
          !Array.isArray(body.error) ||
          body.error.length !== 0 ||
          !body.result ||
          typeof body.result !== 'object'
        ) {
          throw providerError('malformed_response');
        }
        const keys = Object.keys(body.result);
        const matchKey = keys.find((key) => key.toUpperCase().includes('ETH'));
        if (!matchKey) throw providerError('malformed_response');
        const ticker = body.result[matchKey];
        if (!ticker || !Array.isArray(ticker.c) || ticker.c.length < 1) {
          throw providerError('malformed_response');
        }
        // Kraken carries no trade timestamp; use fetch time so age = ~0.
        return { price: positivePrice(ticker.c[0]), timestampMs: receivedAt };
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
      name: 'okx',
      // May 429 on shared Cloudflare egress IPs. collectProviderQuotes handles
      // one retry (injectable sleep) then drops with reason http_429.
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
  ];

  // Disabled providers. Parsers are kept here for reference but excluded from
  // the active list unless the caller enables them via env flags.
  const disabled = [
    // ENABLE_BITSTAMP=1 to include. Disabled because `last` is the last-trade
    // price (can be stale) while `timestamp` is the HTTP response time (always
    // fresh), so a stale price silently passes the age gate.
    ...(env.ENABLE_BITSTAMP === '1'
      ? [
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
        ]
      : []),
    // ENABLE_COINBASE_EXCHANGE=1 to include. Disabled because ETH-USDC was
    // delisted; the endpoint returns HTTP 400 "Not allowed for delisted products".
    ...(env.ENABLE_COINBASE_EXCHANGE === '1'
      ? [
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
        ]
      : []),
  ];

  return [...active, ...disabled];
}

// Kept for callers written before the Worker. env is explicit now so nothing is
// read from process.env by default.
export const defaultProviders = providerDefinitions;

// sleep is injectable so tests can avoid real timers.
const DEFAULT_SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function collectProviderQuotes(options = {}) {
  const {
    pair,
    env = {},
    providers = providerDefinitions(env),
    fetchImpl = globalThis.fetch,
    now = Date.now,
    maxAgeMs = settings(env).maxAgeMs,
    timeoutMs = settings(env).timeoutMs,
    // Injectable sleep + random for tests (default: real timer, real random).
    sleep = DEFAULT_SLEEP,
    random = Math.random,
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

      // Fetch with optional single retry on HTTP 429 (rate-limiting from shared egress).
      // Any other failure is dropped immediately without a retry.
      async function doFetch() {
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
        } catch (_err) {
          return { name: provider.name, dropped: true, reason: 'request_failed' };
        }

        if (!response || !response.ok) {
          const status = response ? response.status : 0;
          if (status === 429) {
            // One retry after a random 150-300 ms delay (injectable for tests).
            const delay = Math.floor(random() * 151) + 150; // [150, 300]
            await sleep(delay);
            let retryResponse;
            try {
              retryResponse = await fetchImpl(provider.url(parts), {
                method: 'GET',
                headers: { accept: 'application/json', ...(provider.headers || {}) },
                signal:
                  typeof AbortSignal !== 'undefined' && AbortSignal.timeout
                    ? AbortSignal.timeout(timeoutMs)
                    : undefined,
              });
            } catch (_err) {
              return { name: provider.name, dropped: true, reason: 'request_failed' };
            }
            if (!retryResponse || !retryResponse.ok) {
              const retryStatus = retryResponse ? retryResponse.status : 0;
              return { name: provider.name, dropped: true, reason: 'http_' + retryStatus };
            }
            return { ok: true, response: retryResponse };
          }
          return { name: provider.name, dropped: true, reason: 'http_' + status };
        }

        return { ok: true, response };
      }

      const fetchResult = await doFetch();
      if (fetchResult.dropped) return fetchResult;

      const response = fetchResult.response;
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

// MOCK_TIMESTAMP_OFFSET_MS shifts the mock quote timestamp only; age_ms stays 0,
// so the contract's own clock check is what gets exercised. Default 0.
function mockTimestampOffsetMs(env) {
  const value = Number(env ? env.MOCK_TIMESTAMP_OFFSET_MS : 0);
  return Number.isFinite(value) ? value : 0;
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

  const timestamp = new Date(now() + mockTimestampOffsetMs(env)).toISOString();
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
