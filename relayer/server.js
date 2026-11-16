const express = require('express');

const {
  MIN_SOURCES,
  MOCK_PRICE_X1E6,
  liveQuote,
  mockQuote,
  splitPair,
} = require('./providers');

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT || 8787);
const MODE = process.env.QUOTE_MODE || 'mock';

function json(res, status, body) {
  res.status(status).type('application/json').send(JSON.stringify(body));
}

app.get('/health', (_req, res) =>
  json(res, 200, {
    ok: true,
    mode: MODE,
    min_sources: MIN_SOURCES,
    providers: ['coingecko', 'kraken', 'coinbase', 'coincap'],
  }),
);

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
    return json(
      res,
      200,
      mockQuote({
        pair: parts.display,
        reference,
        mockPriceX1E6: MOCK_PRICE_X1E6,
      }),
    );
  }

  try {
    const payload = await liveQuote({ pair: parts.display, reference });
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
