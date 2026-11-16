'use strict';

// Netlify Function exposing the same /quote contract as relayer/server.js, so
// the frontend and the relayer ship as one Netlify deploy at
// https://agentjudge.netlify.app/quote.

const {
  MIN_SOURCES,
  MOCK_PRICE_X1E6,
  liveQuote,
  mockQuote,
  splitPair,
} = require('../../relayer/providers');

// Hosted deployments must serve live quotes; mock mode is opt-in through env.
const MODE = process.env.QUOTE_MODE || 'live';

function respond(statusCode, body) {
  return {
    statusCode: statusCode,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
    body: JSON.stringify(body),
  };
}

exports.handler = async (event) => {
  const query = (event && event.queryStringParameters) || {};
  const requestedPair = String(query.pair || 'ETH/USDC');
  const reference = String(query.reference || '0');

  let parts;
  try {
    parts = splitPair(requestedPair);
  } catch (error) {
    return respond(400, {
      error: 'invalid pair',
      detail: String(error.message || error),
    });
  }

  if (MODE === 'mock') {
    return respond(
      200,
      mockQuote({
        pair: parts.display,
        reference: reference,
        mockPriceX1E6: MOCK_PRICE_X1E6,
        minSources: MIN_SOURCES,
      }),
    );
  }

  try {
    const payload = await liveQuote({ pair: parts.display, reference: reference });
    if (payload.sources_count === 0) {
      return respond(502, {
        error: 'no quote provider returned a usable price',
        pair: payload.pair,
        dropped_sources: payload.dropped_sources,
      });
    }
    return respond(200, payload);
  } catch (error) {
    return respond(502, {
      error: 'live quote request failed',
      detail: String(error.message || error),
    });
  }
};
