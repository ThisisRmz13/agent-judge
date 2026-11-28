// Pure formatting, parsing, and contract error mapping module.
// No floating point operations for wei/GEN conversions.

/**
 * Parses a /quote JSON response from the relayer.
 * Returns { price: string } where price is the median formatted to 2 dp,
 * or null if the quote is not usable (sufficient !== true, median_price_x1e6
 * missing/zero, or JSON is malformed).
 *
 * @param {unknown} json - Already-parsed JSON object (not a string).
 */
export function parseQuote(json) {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return null;
  if (json.sufficient !== true) return null;
  const raw = json.median_price_x1e6;
  if (raw === undefined || raw === null) return null;
  // Accept number or numeric string; reject non-numeric
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Round to cents first so 1645.999999 becomes 1646.00, not 1645.100
  const cents = Math.round(num / 1e4);
  return { price: `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}` };
}

/**
 * Map a short price history to an SVG polyline `points` string.
 * Returns '' with fewer than two samples (nothing to draw).
 */
export function sparkPoints(history, width = 46, height = 16) {
  if (!Array.isArray(history) || history.length < 2) return '';
  const min = Math.min(...history);
  const max = Math.max(...history);
  const span = max - min || 1;
  const stepX = width / (history.length - 1);
  const pad = 1;
  return history
    .map((v, i) => {
      const x = i * stepX;
      const y = height - pad - ((v - min) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

const WEI_PER_GEN = 1000000000000000000n; // 10^18

/**
 * Converts a decimal string of GEN (e.g. "1.5", "0.0001", "10") to wei as BigInt.
 * Supports up to 18 decimal places without precision loss.
 * Rejects invalid format or negative numbers.
 */
export function parseGenToWei(genStr) {
  if (typeof genStr !== 'string') {
    throw new Error('Invalid input: must be a string');
  }
  const trimmed = genStr.trim();
  if (!trimmed) {
    throw new Error('Input is empty');
  }
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error('Invalid decimal number format: ' + trimmed);
  }

  const [wholePart, fracPart = ''] = trimmed.split('.');
  if (fracPart.length > 18) {
    throw new Error('Too many decimal places (maximum 18 supported)');
  }

  const wholeWei = BigInt(wholePart) * WEI_PER_GEN;
  const paddedFrac = fracPart.padEnd(18, '0');
  const fracWei = BigInt(paddedFrac);

  return wholeWei + fracWei;
}

/**
 * Converts a wei value (bigint, string, or number) to a human-readable GEN decimal string.
 */
export function formatWeiToGen(weiVal) {
  if (weiVal === null || weiVal === undefined) return '0';
  let weiBigInt;
  try {
    weiBigInt = BigInt(weiVal);
  } catch (_e) {
    throw new Error('Invalid wei value');
  }
  if (weiBigInt < 0n) throw new Error('Wei cannot be negative');

  const whole = weiBigInt / WEI_PER_GEN;
  const rem = weiBigInt % WEI_PER_GEN;
  if (rem === 0n) {
    return whole.toString();
  }

  let remStr = rem.toString().padStart(18, '0');
  // Strip trailing zeros
  remStr = remStr.replace(/0+$/, '');
  return `${whole.toString()}.${remStr}`;
}

/**
 * Safely parses the get_task JSON string while preserving the large integer "bond"
 * (which in wei exceeds JavaScript's 2^53 - 1 safe integer limit).
 */
export function parseTaskDataSafely(taskJsonStr) {
  if (typeof taskJsonStr !== 'string') return null;
  const trimmed = taskJsonStr.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  // Extract bond as string with regex before JSON.parse to prevent precision truncation
  let bondStr = '0';
  const bondMatch = trimmed.match(/"bond":\s*(\d+)/);
  if (bondMatch) {
    bondStr = bondMatch[1];
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (_e) {
    return null;
  }

  // Overwrite the potentially truncated bond number with the exact string representation
  parsed.bondStr = bondStr;
  try {
    parsed.bondWei = BigInt(bondStr);
  } catch (_e) {
    parsed.bondWei = 0n;
  }
  return parsed;
}

/**
 * Parses the task.data JSON string (e.g. '{"prompt":"...","reference_value":"...","pair":"ETHUSDC"}')
 * to extract the pair or other task parameters.
 */
export function parseTaskInnerData(dataStr) {
  if (typeof dataStr !== 'string') return null;
  const trimmed = dataStr.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch (_e) {
    return null;
  }
}

/**
 * Safely parses the verdict field from get_task.
 * Accepts both an already-parsed verdict object and a JSON string.
 * Returns null if PENDING, null, or unparseable, otherwise returns the verdict object.
 */
export function parseVerdictSafely(verdict) {
  if (verdict === null || verdict === undefined) return null;
  if (typeof verdict === 'object') {
    return verdict;
  }
  if (typeof verdict !== 'string') return null;
  const trimmed = verdict.trim();
  if (trimmed === 'PENDING' || !trimmed.startsWith('{')) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch (_e) {
    return null;
  }
}

/**
 * Exact UserError strings from contracts/agent_judge.py mapped to user-friendly messages.
 * Only strings actually present in agent_judge.py are kept.
 */
const KNOWN_ERROR_MAP = [
  { match: 'a real relayer_url is required', userMessage: 'A real relayer URL is required.' },
  { match: 'answer_value and agent_label are required', userMessage: 'Answer value and agent label are required.' },
  { match: 'claimed_value must be positive', userMessage: 'Claimed value must be positive.' },
  { match: 'consensus_tolerance_bps must be between 1 and 500', userMessage: 'Consensus tolerance must be between 1 and 500 bps.' },
  { match: 'dispute bond is below the minimum', userMessage: 'Dispute bond is below the minimum required bond.' },
  { match: 'dispute cooldown has not elapsed', userMessage: 'Dispute cooldown period has not elapsed yet. Please wait.' },
  { match: 'dispute limit reached', userMessage: 'Maximum dispute attempts reached for this task.' },
  { match: 'insufficient agreeing sources', userMessage: 'Evaluation failed: insufficient agreeing sources within tolerance.' },
  { match: 'insufficient sources', userMessage: 'Evaluation failed: relayer returned insufficient sources.' },
  { match: 'max_disputes_per_task must be at least 1', userMessage: 'Max disputes per task must be at least 1.' },
  { match: 'max_spread_bps must be between 1 and 10000', userMessage: 'Max spread must be between 1 and 10000 bps.' },
  { match: 'only completed tasks can be disputed', userMessage: 'Only completed tasks (evaluated) can be disputed.' },
  { match: 'only the task creator can dispute', userMessage: 'Unauthorized: only the task creator can dispute this task.' },
  { match: 'pair is required', userMessage: 'Trading pair is required (e.g. ETHUSDC).' },
  { match: 'relayer returned a different trading pair', userMessage: 'Evaluation failed: relayer returned a different trading pair.' },
  { match: 'relayer returned an invalid price', userMessage: 'Evaluation failed: relayer returned an invalid price.' },
  { match: 'spread too wide', userMessage: 'Evaluation failed: quote spread among sources is too wide.' },
  { match: 'task is not open', userMessage: 'Task is not open for submission.' },
  { match: 'task must have a submitted answer', userMessage: 'Task must have a submitted answer before evaluation.' },
  { match: 'tolerance_bps must be between 1 and 1000', userMessage: 'Tolerance must be between 1 and 1000 bps (0.01% - 10%).' },
];

/**
 * Maps contract errors (bare string or nested in SDK error objects/messages) to readable text.
 */
export function mapContractError(error) {
  if (!error) return 'Unknown error';
  const fullText = typeof error === 'string' ? error : (error.message || String(error));

  for (const entry of KNOWN_ERROR_MAP) {
    if (fullText.includes(entry.match)) {
      return entry.userMessage;
    }
  }

  return fullText;
}

/**
 * Checks a GenLayerTransaction receipt for execution errors.
 * Inspects resultName, txExecutionResultName, and leader receipt error fields.
 * Returns { ok: true } or { ok: false, error: string }.
 */
export function checkReceiptExecution(receipt) {
  if (!receipt) return { ok: false, error: 'Empty transaction receipt' };

  if (receipt.txExecutionResultName === 'FINISHED_WITH_ERROR') {
    // Attempt to extract error detail from leader receipt or data
    let detail = 'Transaction execution failed';
    if (receipt.consensus_data && Array.isArray(receipt.consensus_data.leader_receipt)) {
      const lr = receipt.consensus_data.leader_receipt[0];
      if (lr && lr.error) {
        detail = lr.error;
      }
    }
    return { ok: false, error: mapContractError(detail) };
  }

  if (receipt.resultName === 'FAILURE' || receipt.resultName === 'DISAGREE') {
    return { ok: false, error: `Consensus failure: ${receipt.resultName}` };
  }

  return { ok: true };
}
