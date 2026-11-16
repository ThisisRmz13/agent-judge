'use strict';

const { MIN_SOURCES } = require('../../relayer/providers');

exports.handler = async () => ({
  statusCode: 200,
  headers: {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  },
  body: JSON.stringify({
    ok: true,
    mode: process.env.QUOTE_MODE || 'live',
    min_sources: MIN_SOURCES,
    providers: ['coingecko', 'kraken', 'coinbase', 'coincap'],
  }),
});
