// Local development server for the AgentJudge relayer.
//
// The Cloudflare Worker (worker.js) is the deployed relayer; this Express
// server exists so the frontend and the tests can run against the same
// providers.js module locally. It is the only entry point that hands
// process.env to providers.js, which keeps that module Worker-safe.

import express from 'express';

import { liveQuote, mockQuote, settings, splitPair } from './providers.js';

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT || 8787);
const MODE = process.env.QUOTE_MODE || 'mock';

function json(res, status, body) {
  res.status(status).type('application/json').send(JSON.stringify(body));
}

app.get('/health', (_req, res) => {
  const config = settings(process.env);
  json(res, 200, {
    ok: true,
    mode: MODE,
    min_sources: config.minSources,
    providers: ['coingecko', 'kraken', 'coinbase', 'coincap'],
  });
});

app.get('/quote', async (req, res) => {
  const requestedPair = String(req.query.pair || 'ETH/USDC');
  const reference = String(req.query.reference || '0');

  let parts;
  try {
    parts = splitPair(requestedPair);
  } catch (error) {
    return json(res, 400, {
      error: 'invalid pair',
      detail: String(error.message || error),
    });
  }

  if (MODE === 'mock') {
    return json(res, 200, mockQuote({ pair: parts.display, reference: reference, env: process.env }));
  }

  try {
    const payload = await liveQuote({
      pair: parts.display,
      reference: reference,
      env: process.env,
    });
    if (payload.sources_count === 0) {
      return json(res, 502, {
        error: 'no quote provider returned a usable price',
        pair: payload.pair,
        dropped_sources: payload.dropped_sources,
      });
    }
    return json(res, 200, payload);
  } catch (error) {
    return json(res, 502, {
      error: 'live quote request failed',
      detail: String(error.message || error),
    });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Agent Judge relayer listening on :${PORT} (${MODE})`);
});
