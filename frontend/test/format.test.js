import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  parseGenToWei,
  formatWeiToGen,
  parseTaskDataSafely,
  parseTaskInnerData,
  parseVerdictSafely,
  mapContractError,
  checkReceiptExecution,
  parseQuote,
  sparkPoints,
} from '../src/format.js';

test('parseGenToWei: converts valid integer and decimal strings', () => {
  assert.equal(parseGenToWei('1'), 1000000000000000000n);
  assert.equal(parseGenToWei('0.5'), 500000000000000000n);
  assert.equal(parseGenToWei('1.000000000000000001'), 1000000000000000001n);
  assert.equal(parseGenToWei('0'), 0n);
  assert.equal(parseGenToWei('100.123'), 100123000000000000000n);
});

test('parseGenToWei: rejects invalid inputs', () => {
  assert.throws(() => parseGenToWei(''), /empty/);
  assert.throws(() => parseGenToWei('abc'), /Invalid decimal/);
  assert.throws(() => parseGenToWei('-1'), /Invalid decimal/);
  assert.throws(() => parseGenToWei('1.2.3'), /Invalid decimal/);
  assert.throws(() => parseGenToWei('1.0000000000000000001'), /Too many decimal places/);
});

test('formatWeiToGen: converts BigInt and string wei values', () => {
  assert.equal(formatWeiToGen(1000000000000000000n), '1');
  assert.equal(formatWeiToGen('500000000000000000'), '0.5');
  assert.equal(formatWeiToGen(1000000000000000001n), '1.000000000000000001');
  assert.equal(formatWeiToGen(0n), '0');
  assert.equal(formatWeiToGen(100123000000000000000n), '100.123');
});

test('parseTaskDataSafely: preserves bond value above 2^53 (JS safe int limit)', () => {
  // Real task_data fixture where pair was bound at create_task
  const taskDataInner = JSON.stringify({
    pair: 'ETHUSDC',
    prompt: 'ETH price',
    reference_value: '1906.94',
    tolerance_bps: 100,
  });
  const rawJson = `{"task_id":"task-1","data":${JSON.stringify(taskDataInner)},"status":3,"creator":"0x123","agent":"a","answer":"1","verdict":"PENDING","disputes":1,"bond":1234567890123456789,"last_dispute_time":1700000000}`;

  const parsed = parseTaskDataSafely(rawJson);
  assert.ok(parsed !== null);
  assert.equal(parsed.bondStr, '1234567890123456789');
  assert.equal(parsed.bondWei, 1234567890123456789n);
  const inner = parseTaskInnerData(parsed.data);
  assert.equal(inner.pair, 'ETHUSDC');
});

test('parseTaskInnerData: safely parses task_data string or returns null', () => {
  assert.equal(parseTaskInnerData(null), null);
  assert.equal(parseTaskInnerData(''), null);
  assert.equal(parseTaskInnerData('not json'), null);

  // Fixture stores pair bound at create_task
  const innerStr = JSON.stringify({
    pair: 'ETHUSDC',
    prompt: 'ETH price',
    reference_value: '2478',
    tolerance_bps: 100,
  });
  const parsed = parseTaskInnerData(innerStr);
  assert.ok(parsed !== null);
  assert.equal(parsed.pair, 'ETHUSDC');
  assert.equal(parsed.reference_value, '2478');
});

test('parseVerdictSafely: handles PENDING, invalid JSON and valid verdict object or string', () => {
  assert.equal(parseVerdictSafely('PENDING'), null);
  assert.equal(parseVerdictSafely('not json'), null);
  assert.equal(parseVerdictSafely(null), null);
  assert.equal(parseVerdictSafely(undefined), null);

  const verdictObj = {
    accepted: true,
    answer: 1815.0,
    live_price: 1814.8,
    median_price: 1814.8,
    sources_count: 3,
    agreeing_count: 3,
    spread_bps: 1.76,
    max_spread_bps: 200,
    dropped_sources: [{ name: 'okx', reason: 'http_429' }],
  };
  // Must accept BOTH an already parsed object and a JSON string
  const parsedFromString = parseVerdictSafely(JSON.stringify(verdictObj));
  assert.deepEqual(parsedFromString, verdictObj);

  const parsedFromObject = parseVerdictSafely(verdictObj);
  assert.deepEqual(parsedFromObject, verdictObj);
});

test('mapContractError: handles bare error string and nested SDK error', () => {
  // 1. Bare strings (exact contract strings)
  assert.equal(
    mapContractError('pair is required'),
    'Trading pair is required (e.g. ETHUSDC).'
  );
  assert.equal(
    mapContractError('relayer returned a different trading pair'),
    'Evaluation failed: relayer returned a different trading pair.'
  );
  assert.equal(
    mapContractError('only the task creator can dispute'),
    'Unauthorized: only the task creator can dispute this task.'
  );
  assert.equal(
    mapContractError('dispute bond is below the minimum'),
    'Dispute bond is below the minimum required bond.'
  );
  assert.equal(
    mapContractError('dispute cooldown has not elapsed'),
    'Dispute cooldown period has not elapsed yet. Please wait.'
  );
  assert.equal(
    mapContractError('dispute limit reached'),
    'Maximum dispute attempts reached for this task.'
  );
  assert.equal(
    mapContractError('only completed tasks can be disputed'),
    'Only completed tasks (evaluated) can be disputed.'
  );

  // 2. Nested in complex SDK error message or Error instance
  const nestedError = new Error(
    'RPC execution error: VM execution failed with UserError("dispute cooldown has not elapsed") at pc 123'
  );
  assert.equal(
    mapContractError(nestedError),
    'Dispute cooldown period has not elapsed yet. Please wait.'
  );

  // 3. Unknown fallback
  assert.equal(mapContractError('some random network failure'), 'some random network failure');
});

test('checkReceiptExecution: detects execution failure and consensus failure', () => {
  // 1. Success
  const successReceipt = {
    statusName: 'FINALIZED',
    resultName: 'SUCCESS',
    txExecutionResultName: 'FINISHED_WITH_RETURN',
  };
  assert.deepEqual(checkReceiptExecution(successReceipt), { ok: true });

  // 2. Execution failure with leader error
  const failReceipt = {
    statusName: 'FINALIZED',
    resultName: 'SUCCESS',
    txExecutionResultName: 'FINISHED_WITH_ERROR',
    consensus_data: {
      leader_receipt: [{ error: 'UserError: dispute cooldown has not elapsed' }],
    },
  };
  assert.deepEqual(checkReceiptExecution(failReceipt), {
    ok: false,
    error: 'Dispute cooldown period has not elapsed yet. Please wait.',
  });

  // 3. Consensus failure
  const disagreeReceipt = {
    statusName: 'FINALIZED',
    resultName: 'DISAGREE',
  };
  assert.deepEqual(checkReceiptExecution(disagreeReceipt), {
    ok: false,
    error: 'Consensus failure: DISAGREE',
  });
});

// ── parseQuote ────────────────────────────────────────────────────────────────

test('parseQuote: healthy quote returns price string', () => {
  const json = {
    sufficient: true,
    median_price_x1e6: 1722855000, // 1722.855000
    sources_count: 2,
    agreeing_count: 2,
  };
  const result = parseQuote(json);
  assert.ok(result !== null);
  assert.ok(typeof result.price === 'string');
  // Should be 1722.86 (centesimal rounding of 1722.855)
  assert.equal(result.price, '1722.86');
});

test('parseQuote: sufficient:false returns null', () => {
  const json = { sufficient: false, median_price_x1e6: 1722855000 };
  assert.equal(parseQuote(json), null);
});

test('parseQuote: malformed JSON (non-object) returns null', () => {
  assert.equal(parseQuote(null), null);
  assert.equal(parseQuote('not an object'), null);
  assert.equal(parseQuote(42), null);
  assert.equal(parseQuote([]), null);
});

test('parseQuote: price zero returns null', () => {
  const json = { sufficient: true, median_price_x1e6: 0 };
  assert.equal(parseQuote(json), null);
});

test('parseQuote: missing median_price_x1e6 returns null', () => {
  const json = { sufficient: true };
  assert.equal(parseQuote(json), null);
});

test('parseQuote: rounding carries into the whole part', () => {
  const json = { sufficient: true, median_price_x1e6: 1645999999 };
  assert.equal(parseQuote(json).price, '1646.00');
});

test('sparkPoints: draws a flat line, and nothing with <2 samples', () => {
  assert.equal(sparkPoints([]), '');
  assert.equal(sparkPoints([1645]), '');
  assert.equal(sparkPoints([1645, 1645], 46, 16), '0.0,15.0 46.0,15.0');
  assert.equal(sparkPoints([1, 2], 46, 16), '0.0,15.0 46.0,1.0');
});
