// Cloudflare Worker entry for the AgentJudge relayer.
//
// Deployed as `agent-judge-v2` on purpose: the `agent-judge` Worker name belongs
// to the live v1 relayer whose on-chain evidence depends on it, so this
// deployment must never take that name (see relayer/wrangler.toml).
//
// Routes:
//   GET /health                  -> ok, mode, min_sources, provider order
//   GET /quote?pair=&reference=  -> the multi-source quote payload
//
// Caching is best effort. The Cache API does not work on *.workers.dev, so this
// keeps a short-lived in-isolate Map plus in-flight promise sharing. A cached
// payload is returned exactly as it was built, so provider timestamps and
// age_ms never get refreshed by a cache hit: the contract's freshness check sees
// the quote's real age.

import {
  PROVIDER_ORDER,
  liveQuote,
  mockQuote,
  settings,
  splitPair,
} from './providers.js';

const DEFAULT_CACHE_TTL_MS = 2000;
const CACHE_LIMIT = 64;

const cache = new Map();
const inflight = new Map();

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function quoteMode(env) {
  return (env && env.QUOTE_MODE) || 'live';
}

function cacheTtlMs(env) {
  const configured = Number(env && env.QUOTE_CACHE_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_CACHE_TTL_MS;
}

function cacheKey(pair, reference) {
  return pair + '|' + reference;
}

function readCache(key, ttl, now) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (ttl <= 0 || now - entry.storedAt >= ttl) {
    cache.delete(key);
    return null;
  }
  return entry.payload;
}

function writeCache(key, payload, now) {
  cache.set(key, { payload: payload, storedAt: now });
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
}

async function buildLiveQuote(pair, reference, env) {
  const payload = await liveQuote({ pair: pair, reference: reference, env: env });
  if (payload.sources_count === 0) {
    return {
      status: 502,
      body: {
        error: 'no quote provider returned a usable price',
        pair: payload.pair,
        dropped_sources: payload.dropped_sources,
      },
    };
  }
  return { status: 200, body: payload };
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);

    if (request.method !== 'GET') {
      return json({ error: 'method not allowed' }, 405);
    }

    if (url.pathname === '/health') {
      const config = settings(env);
      return json({
        ok: true,
        worker: 'agent-judge-v2',
        mode: quoteMode(env),
        min_sources: config.minSources,
        max_quote_age_ms: config.maxAgeMs,
        providers: PROVIDER_ORDER,
        cache_ttl_ms: cacheTtlMs(env),
      });
    }

    if (url.pathname !== '/quote') {
      return json({ error: 'not found' }, 404);
    }

    const requestedPair = String(url.searchParams.get('pair') || 'ETH/USDC');
    const reference = String(url.searchParams.get('reference') || '0');

    let parts;
    try {
      parts = splitPair(requestedPair);
    } catch (error) {
      return json({ error: 'invalid pair', detail: String(error.message || error) }, 400);
    }

    if (quoteMode(env) === 'mock') {
      return json(
        mockQuote({
          pair: parts.display,
          reference: reference,
          env: env,
        }),
        200,
        { 'x-agentjudge-cache': 'bypass' },
      );
    }

    const key = cacheKey(parts.display, reference);
    const ttl = cacheTtlMs(env);
    const cached = readCache(key, ttl, Date.now());
    if (cached) {
      return json(cached, 200, { 'x-agentjudge-cache': 'hit' });
    }

    const pending = inflight.get(key);
    if (pending) {
      const shared = await pending;
      return json(shared.body, shared.status, { 'x-agentjudge-cache': 'shared' });
    }

    const work = (async () => {
      try {
        return await buildLiveQuote(parts.display, reference, env);
      } catch (error) {
        return {
          status: 502,
          body: {
            error: 'live quote request failed',
            detail: String((error && error.message) || error),
          },
        };
      }
    })();

    inflight.set(key, work);
    try {
      const result = await work;
      if (result.status === 200) {
        writeCache(key, result.body, Date.now());
      }
      return json(result.body, result.status, { 'x-agentjudge-cache': 'miss' });
    } finally {
      inflight.delete(key);
    }
  },
};
