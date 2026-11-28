import { createClient } from 'genlayer-js';
import { studionet } from 'genlayer-js/chains';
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
} from './format.js';
import './styles.css';

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  client: null,          // authenticated write client (null until Connect)
  readClient: null,      // anonymous read client (created on boot)
  account: null,
  contract: '',
  lastDisputeHash: null,
  preDisputeAccepted: null,
  lastAutoPrice: null,   // last price written automatically; track to avoid overwriting manual input
  priceHistory: [],      // last few live prices for the header sparkline
  priceTimer: null,
  activity: [],          // { id, type:'ok'|'err'|'info'|'pending', label, hash, time }
};
let _activitySeq = 0;

// ── HTML skeleton ──────────────────────────────────────────────────────────
document.querySelector('#app').innerHTML = `
<div class="wrap">

  <!-- Ticker header -->
  <header class="ticker-bar">
    <div class="ticker-left">
      <span class="brand">⚖ Agent Judge</span>
      <span class="ticker-divider"></span>
      <div class="price-strip" id="price_strip" aria-live="polite" aria-atomic="true">
        <span class="price-dot" id="price_dot"></span>
        <span class="pair-label" id="price_pair">ETHUSDC</span>
        <span class="price-val mono" id="price_val">—</span>
        <svg id="sparkline" class="sparkline" width="46" height="16" viewBox="0 0 46 16" aria-hidden="true">
          <polyline id="sparkline_poly" fill="none" stroke="currentColor" stroke-width="1.5"
                    stroke-linecap="round" stroke-linejoin="round" points="" />
        </svg>
        <span class="price-muted" id="price_meta"></span>
      </div>
    </div>
    <div class="header-right">
      <span class="conn-badge" id="conn_badge">
        <span class="dot"></span>
        <span id="conn_text">Read-only</span>
      </span>
      <button id="connect" aria-label="Connect wallet">Connect</button>
    </div>
  </header>

  <!-- Contract address bar -->
  <div class="addr-bar">
    <label for="contract">Contract</label>
    <input id="contract" type="text" value="0xF09cB4747541eE06794EcADefa7de40f062e7C83"
           placeholder="0x… deployed contract address"
           aria-label="Contract address" />
    <span class="net-pill">E · live</span>
  </div>

  <div class="terminal-grid">
  <section class="terminal-main">

  <!-- Stepper tabs -->
  <nav class="stepper" role="tablist" aria-label="Steps">
    <button class="step-btn active" id="tab0" role="tab" aria-selected="true"  aria-controls="panel0" data-panel="0">
      <span class="step-num">1</span>Create
    </button>
    <button class="step-btn"        id="tab1" role="tab" aria-selected="false" aria-controls="panel1" data-panel="1">
      <span class="step-num">2</span>Submit
    </button>
    <button class="step-btn"        id="tab2" role="tab" aria-selected="false" aria-controls="panel2" data-panel="2">
      <span class="step-num">3</span>Evaluate
    </button>
    <button class="step-btn"        id="tab3" role="tab" aria-selected="false" aria-controls="panel3" data-panel="3">
      <span class="step-num">4</span>Dispute
    </button>
  </nav>

  <!-- Panels container -->
  <div class="panels">

    <!-- ── Panel 0: Create task ── -->
    <div class="panel active" id="panel0" role="tabpanel" aria-labelledby="tab0">

      <div class="tx-banner" id="create_banner" role="status" aria-live="assertive">
        <span class="spinner"></span>
        <span id="create_banner_text"></span>
      </div>

      <div class="grid2">
        <div class="field">
          <label for="prompt">Prompt</label>
          <input id="prompt" type="text" value="ETH price" placeholder="e.g. ETH price" />
        </div>
        <div class="field">
          <label for="pair">Market pair</label>
          <input id="pair" type="text" value="ETHUSDC" placeholder="e.g. ETHUSDC" />
          <div class="hint" id="pair_hint"></div>
        </div>
        <div class="field">
          <label for="reference">Reference value</label>
          <input id="reference" type="text" class="mono" value="" placeholder="auto-filled from live price" />
          <div class="hint" id="ref_hint"></div>
        </div>
        <div class="field">
          <label for="tolerance">Tolerance (bps)</label>
          <input id="tolerance" type="number" class="mono" value="100" min="1" max="1000" placeholder="1–1000" />
          <div class="hint" id="tol_hint"></div>
        </div>
      </div>
      <button class="btn btn-primary" id="create">Create task →</button>
    </div>

    <!-- ── Panel 1: Submit answer ── -->
    <div class="panel" id="panel1" role="tabpanel" aria-labelledby="tab1">
      <div class="tx-banner" id="submit_banner" role="status" aria-live="assertive">
        <span class="spinner"></span>
        <span id="submit_banner_text"></span>
      </div>
      <div class="grid2">
        <div class="field">
          <label for="task">Task ID</label>
          <input id="task" type="text" class="mono" value="task-0" placeholder="task-0" />
        </div>
        <div class="field">
          <label for="agent">Agent label</label>
          <input id="agent" type="text" value="demo-agent" placeholder="demo-agent" />
        </div>
        <div class="field col-span-2">
          <label for="answer">Answer value</label>
          <input id="answer" type="text" class="mono" value="" placeholder="auto-filled from live price" />
        </div>
      </div>
      <button class="btn btn-primary" id="submit">Submit answer →</button>
    </div>

    <!-- ── Panel 2: Evaluate & Inspect ── -->
    <div class="panel" id="panel2" role="tabpanel" aria-labelledby="tab2">
      <div class="tx-banner" id="eval_banner" role="status" aria-live="assertive">
        <span class="spinner"></span>
        <span id="eval_banner_text"></span>
      </div>
      <div class="field">
        <label for="task2">Task ID</label>
        <input id="task2" type="text" class="mono" value="task-0" placeholder="task-0" />
      </div>
      <div class="btn-row" style="margin-bottom:10px;">
        <button class="btn btn-primary"   id="evaluate">Evaluate</button>
        <button class="btn btn-secondary" id="read">Read task</button>
        <button class="btn btn-secondary" id="reputation">Reputation</button>
      </div>

      <!-- Verdict card -->
      <div class="verdict-card" id="verdict_card" aria-live="polite">
        <h3>Verdict</h3>
        <div id="verdict_details"></div>
      </div>

      <pre id="output" role="log" aria-label="Output">Ready.</pre>
    </div>

    <!-- ── Panel 3: Dispute ── -->
    <div class="panel" id="panel3" role="tabpanel" aria-labelledby="tab3">
      <p style="font-size:13px;color:var(--muted);margin:0 0 12px;">
        Stake a GEN bond to dispute the verdict. If the dispute flips the verdict, the bond is
        refunded (EVM transfer). If it does not flip, the bond is forfeited to the contract.
      </p>
      <div class="tx-banner" id="dispute_banner" role="status" aria-live="assertive">
        <span class="spinner"></span>
        <span id="dispute_banner_text"></span>
      </div>
      <div class="grid2">
        <div class="field">
          <label for="dispute_task">Task ID</label>
          <input id="dispute_task" type="text" class="mono" value="task-0" placeholder="task-0" />
        </div>
        <div class="field">
          <label for="dispute_bond">Bond (GEN)</label>
          <input id="dispute_bond" type="text" class="mono" value="1" placeholder="GEN amount" />
        </div>
      </div>
      <div class="hints-row" id="hints_row">
        <span>Min bond: <strong id="min_bond_val">—</strong></span>
        <span>Forfeited in contract: <strong id="forfeited_val">—</strong></span>
      </div>
      <div class="btn-row" style="margin-bottom:8px;">
        <button class="btn btn-danger"    id="dispute_btn">Submit dispute →</button>
        <button class="btn btn-secondary" id="check_dispute_btn" style="display:none;">Check status</button>
      </div>
      <div id="dispute_status" role="status" aria-live="polite"></div>
    </div>

  </div><!-- /panels -->
  </section>

  <aside class="activity-panel" aria-label="Live Activity">
    <div class="activity-header">
      <span>Live Activity</span>
      <span class="price-muted">Click a row to inspect</span>
    </div>
    <ul class="activity-list" id="activity_list" aria-label="Transaction activity">
      <li class="empty-state">
        <div class="empty-icon">📋</div>
        No activity yet. Create a task to get started.
      </li>
    </ul>
  </aside>
  </div><!-- /terminal-grid -->
</div><!-- /wrap -->
`;

// ── Helpers ────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

function out(value, error = false) {
  $('output').textContent = typeof value === 'string' ? value : stringify(value);
  $('output').className = error ? 'err' : 'ok';
}

/** JSON.stringify that survives BigInt values in SDK receipts */
function stringify(value) {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
}

/** Sync task2 (evaluate panel) with task (submit panel) and vice versa */
function syncTaskId(src, dst) {
  $(dst).value = $(src).value;
}

// ── Tab navigation ─────────────────────────────────────────────────────────
function switchTab(idx) {
  for (let i = 0; i < 4; i++) {
    const btn = $(`tab${i}`);
    const panel = $(`panel${i}`);
    const active = i === idx;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active);
    panel.classList.toggle('active', active);
  }
}
document.querySelectorAll('.step-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(Number(btn.dataset.panel)));
});
// Sync task id fields when switching panels
$('tab1').addEventListener('click', () => { $('task').value = $('task2').value || $('task').value; });
$('tab2').addEventListener('click', () => { $('task2').value = $('task').value; });
$('tab3').addEventListener('click', () => { $('dispute_task').value = $('task').value; });

// ── TX banners ─────────────────────────────────────────────────────────────
function setBanner(id, textId, type, text) {
  const el = $(id);
  el.className = `tx-banner ${type} visible`;
  $(textId).textContent = text;
}
function clearBanner(id) {
  const el = $(id);
  el.className = 'tx-banner';
}

// ── Activity ───────────────────────────────────────────────────────────────
function addActivity(type, label, hash = null, detail = null) {
  const id = ++_activitySeq;
  const time = new Date().toLocaleTimeString();
  state.activity.unshift({ id, type, label, hash, detail, time });
  if (state.activity.length > 50) state.activity.pop();
  renderActivity();
  return id;
}
function updateActivity(id, type, label, hash = null, detail = null) {
  const item = state.activity.find((a) => a.id === id);
  if (item) {
    item.type = type;
    item.label = label;
    if (hash) item.hash = hash;
    if (detail) item.detail = detail;
  }
  renderActivity();
}
function renderActivity() {
  const list = $('activity_list');
  if (state.activity.length === 0) {
    list.innerHTML = `<li class="empty-state"><div class="empty-icon">📋</div>No activity yet.</li>`;
    return;
  }
  list.innerHTML = '';
  state.activity.forEach(({ type, label, hash, detail, time }) => {
    const li = document.createElement('li');
    li.className = 'activity-item';

    // <details> gives click/keyboard expand for free; no open-state to track
    const box = document.createElement('details');
    const summary = document.createElement('summary');
    summary.className = 'activity-summary';

    const dot = document.createElement('span');
    dot.className = `activity-dot ${type}`;

    const body = document.createElement('div');
    body.className = 'activity-body';

    const lbl = document.createElement('div');
    lbl.className = 'activity-label';
    lbl.textContent = label;
    body.appendChild(lbl);

    if (hash) {
      const meta = document.createElement('div');
      meta.className = 'activity-meta';
      const link = document.createElement('a');
      link.className = 'activity-link';
      link.href = `https://studio.genlayer.com/transactions/${hash}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `${hash.slice(0, 10)}…`;
      link.addEventListener('click', (e) => e.stopPropagation()); // open explorer, not the row
      meta.appendChild(link);
      body.appendChild(meta);
    }

    const timeEl = document.createElement('span');
    timeEl.className = 'activity-time';
    timeEl.textContent = time;

    summary.appendChild(dot);
    summary.appendChild(body);
    summary.appendChild(timeEl);
    box.appendChild(summary);

    if (detail || hash) {
      const pane = document.createElement('div');
      pane.className = 'activity-detail';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'activity-copy';
      copyBtn.textContent = 'Copy details';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(detail || hash);
          copyBtn.textContent = 'Copied';
        } catch {
          copyBtn.textContent = 'Copy failed';
        }
        setTimeout(() => { copyBtn.textContent = 'Copy details'; }, 1200);
      });
      pane.appendChild(copyBtn);

      if (detail) {
        const pre = document.createElement('pre');
        pre.className = 'activity-pre';
        pre.textContent = detail;
        pane.appendChild(pre);
      }
      box.appendChild(pane);
    }

    li.appendChild(box);
    list.appendChild(li);
  });
}

// ── Read client (no wallet needed) ─────────────────────────────────────────
function ensureReadClient() {
  if (state.client) return state.client;      // prefer authenticated client
  if (!state.readClient) {
    state.readClient = createClient({ chain: studionet });
  }
  return state.readClient;
}

function getContractAddress() {
  return $('contract').value.trim();
}

// ── Wallet connection ──────────────────────────────────────────────────────
function updateConnectionBadge() {
  const badge = $('conn_badge');
  const text  = $('conn_text');
  if (state.account) {
    badge.className = 'conn-badge connected';
    text.textContent = `${state.account.slice(0, 6)}…${state.account.slice(-4)}`;
  } else {
    badge.className = 'conn-badge readonly';
    text.textContent = 'Read-only';
  }
}

async function connect() {
  if (!window.ethereum) throw new Error('MetaMask or another EIP-1193 wallet is required.');
  const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
  state.account = accounts[0];
  const addr = getContractAddress();
  if (!addr) throw new Error('Enter the deployed contract address first.');
  state.contract = addr;
  state.client = createClient({ chain: studionet, account: state.account, provider: window.ethereum });
  await state.client.connect('studionet');
  updateConnectionBadge();
  out('Connected to Studionet.');
  await Promise.all([fetchMinDisputeBond(), fetchForfeitedBonds()]);
}

$('connect').addEventListener('click', async () => {
  try {
    await connect();
    addActivity('ok', `Wallet connected: ${state.account}`);
  } catch (e) {
    const msg = mapContractError(e);
    out(msg, true);
    addActivity('err', msg, null, msg);
  }
});

// ── Write helper (requires wallet) ────────────────────────────────────────
function requireWallet() {
  if (!state.client) throw new Error('Connect a wallet to send transactions.');
  return state.client;
}

async function write(functionName, args, value = 0n) {
  const client = requireWallet();
  const address = getContractAddress();
  if (!address) throw new Error('Contract address is required.');
  const estimate = await client.estimateTransactionFeesForWrite({ address, functionName, args, value });
  const fees = { distribution: estimate.distribution, feeValue: estimate.feeValue };
  const hash = await client.writeContract({ address, functionName, args, value, fees });
  return client.waitForTransactionReceipt({ hash, status: 'ACCEPTED' });
}

// ── Live price ─────────────────────────────────────────────────────────────
function setPriceDisplay(price, pair) {
  if (price === null) {
    $('price_val').textContent = '—';
    $('price_val').className = 'price-err mono';
    $('price_meta').textContent = 'Live price unavailable';
    $('price_dot').className = 'price-dot err';
    return;
  }
  $('price_val').textContent = price;
  $('price_val').className = 'price-val mono';
  $('price_pair').textContent = pair || 'ETHUSDC';
  $('price_meta').textContent = `updated ${new Date().toLocaleTimeString()}`;
  $('price_dot').className = 'price-dot';
}

/** Draw the last few prices as a header sparkline */
function renderSparkline() {
  const poly = $('sparkline_poly');
  if (poly) poly.setAttribute('points', sparkPoints(state.priceHistory, 46, 16));
}

/** Fill reference & answer only if field is empty OR still shows last auto value */
function autofillIfUntouched(fieldId, newPrice) {
  const el = $(fieldId);
  if (!el) return;
  const current = el.value.trim();
  if (current === '' || current === state.lastAutoPrice) {
    el.value = newPrice;
  }
}

async function refreshPrice() {
  const pair = $('pair').value.trim() || 'ETHUSDC';
  try {
    const res = await fetch(`/quote?pair=${encodeURIComponent(pair)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const parsed = parseQuote(json);
    if (!parsed) {
      setPriceDisplay(null, pair);
      clearAutoPrice();
      return;
    }
    const { price } = parsed;
    setPriceDisplay(price, pair);
    state.priceHistory.push(Number(price));
    if (state.priceHistory.length > 7) state.priceHistory.shift();
    renderSparkline();
    autofillIfUntouched('reference', price);
    autofillIfUntouched('answer', price);
    state.lastAutoPrice = price;
  } catch (_e) {
    setPriceDisplay(null, pair);
    // Never touch manual input; only drop a value we auto-filled ourselves
    clearAutoPrice();
  }
}

/** Clear fields still holding the last auto price; keep lastAutoPrice so a later refresh can refill */
function clearAutoPrice() {
  if (state.lastAutoPrice === null) return;
  autofillIfUntouched('reference', '');
  autofillIfUntouched('answer', '');
}

function startPriceTimer() {
  if (state.priceTimer) clearInterval(state.priceTimer);
  refreshPrice();
  state.priceTimer = setInterval(refreshPrice, 15000);
}

// Start immediately on load
startPriceTimer();
// Restart timer when pair changes
$('pair').addEventListener('change', () => {
  state.lastAutoPrice = null;
  state.priceHistory = [];
  renderSparkline();
  startPriceTimer();
});

// ── Inline validation ──────────────────────────────────────────────────────
function validateField(inputId, hintId, check) {
  const el = $(inputId);
  if (!el) return true;
  const msg = check(el.value.trim());
  el.classList.toggle('invalid', !!msg);
  if (hintId) {
    const hint = $(hintId);
    if (hint) {
      hint.textContent = msg || '';
      hint.className = msg ? 'hint err-hint' : 'hint';
    }
  }
  return !msg;
}

$('pair').addEventListener('input', () =>
  validateField('pair', 'pair_hint', (v) => v ? '' : 'Market pair is required (e.g. ETHUSDC)')
);
$('tolerance').addEventListener('input', () =>
  validateField('tolerance', 'tol_hint', (v) => {
    const n = Number(v);
    return (Number.isInteger(n) && n >= 1 && n <= 1000) ? '' : 'Must be 1–1000 bps';
  })
);
$('reference').addEventListener('input', () =>
  validateField('reference', 'ref_hint', (v) => {
    if (!v) return '';   // empty is ok (auto-fill pending)
    return isNaN(Number(v)) ? 'Must be a number' : '';
  })
);

// ── Read helpers (no wallet) ───────────────────────────────────────────────
async function fetchMinDisputeBond() {
  try {
    const client = ensureReadClient();
    const raw = await client.readContract({
      address: getContractAddress(),
      functionName: 'get_min_dispute_bond',
      args: [],
    });
    const minBondWei = BigInt(raw);
    const genStr = formatWeiToGen(minBondWei);
    $('min_bond_val').textContent = `${genStr} GEN`;
    // Autofill bond input if still at placeholder '1'
    if ($('dispute_bond').value === '1') $('dispute_bond').value = genStr;
  } catch (_e) {
    $('min_bond_val').textContent = 'unknown';
  }
}

async function fetchForfeitedBonds() {
  try {
    const client = ensureReadClient();
    const raw = await client.readContract({
      address: getContractAddress(),
      functionName: 'get_forfeited_bonds',
      args: [],
    });
    const wei = BigInt(raw);
    $('forfeited_val').textContent = `${formatWeiToGen(wei)} GEN`;
  } catch (_e) {
    $('forfeited_val').textContent = 'unknown';
  }
}

// Load read-only hints on boot
fetchMinDisputeBond();
fetchForfeitedBonds();

// ── Verdict card ───────────────────────────────────────────────────────────
function renderVerdict(verdict, taskData) {
  const card = $('verdict_card');
  const details = $('verdict_details');
  while (details.firstChild) details.removeChild(details.firstChild);
  card.classList.add('visible');

  let pair = '';
  if (taskData && taskData.data) {
    const inner = parseTaskInnerData(taskData.data);
    if (inner && inner.pair) pair = inner.pair;
  }

  if (!verdict) {
    const p = document.createElement('p');
    p.style.color = 'var(--muted)';
    const pairPrefix = pair ? `[${pair}] ` : '';
    p.textContent = taskData && taskData.status === 2
      ? `${pairPrefix}Answer submitted — evaluate pending.`
      : `${pairPrefix}No verdict yet (task PENDING).`;
    details.appendChild(p);
    return;
  }

  // Row 1: badges + price
  const row1 = document.createElement('div');
  row1.className = 'verdict-row';
  if (pair) {
    const pairBadge = document.createElement('span');
    pairBadge.className = 'tag tag-info';
    pairBadge.textContent = pair;
    row1.appendChild(pairBadge);
  }
  const badge = document.createElement('span');
  badge.className = `tag ${verdict.accepted ? 'tag-ok' : 'tag-fail'}`;
  badge.textContent = verdict.accepted ? 'ACCEPTED' : 'REJECTED';
  row1.appendChild(badge);

  const priceSpan = document.createElement('span');
  priceSpan.style.fontFamily = 'var(--mono)';
  priceSpan.style.fontVariantNumeric = 'tabular-nums';
  priceSpan.style.fontSize = '12px';
  priceSpan.style.color = 'var(--muted)';
  priceSpan.textContent =
    `Price: ${verdict.live_price} · Median: ${verdict.median_price} · Spread: ${verdict.spread_bps} bps (max ${verdict.max_spread_bps})`;
  row1.appendChild(priceSpan);
  details.appendChild(row1);

  // Row 2: sources
  const row2 = document.createElement('div');
  row2.className = 'verdict-row';
  row2.style.color = 'var(--muted)';
  row2.style.fontSize = '12px';
  row2.textContent = `Sources: ${verdict.sources_count} agreeing: ${verdict.agreeing_count}`;
  details.appendChild(row2);

  // Row 3: dropped sources
  if (Array.isArray(verdict.dropped_sources) && verdict.dropped_sources.length > 0) {
    const rowDrop = document.createElement('div');
    rowDrop.className = 'verdict-row';
    rowDrop.style.fontSize = '12px';
    const dropLabel = document.createElement('span');
    dropLabel.className = 'tag tag-fail';
    dropLabel.textContent = 'Dropped:';
    rowDrop.appendChild(dropLabel);
    verdict.dropped_sources.forEach((item, idx) => {
      const s = document.createElement('span');
      s.style.color = 'var(--muted)';
      s.style.fontSize = '12px';
      s.textContent = `${idx > 0 ? ', ' : ''}${item.name || 'unknown'} (${item.reason || 'unspecified'})`;
      rowDrop.appendChild(s);
    });
    details.appendChild(rowDrop);
  }

  // Row 4: bond & disputes (only if bond > 0)
  if (taskData) {
    const rowTask = document.createElement('div');
    rowTask.className = 'verdict-row';
    rowTask.style.color = 'var(--muted)';
    rowTask.style.fontSize = '12px';
    const bondRaw = taskData.bondWei !== undefined ? taskData.bondWei : taskData.bond;
    const bondWei = BigInt(bondRaw ?? 0);
    const bondPart = bondWei > 0n ? ` · Bond forfeited on this task: ${formatWeiToGen(bondWei)} GEN` : '';
    rowTask.textContent =
      `Disputes: ${taskData.disputes || 0}${bondPart} · Last: ${taskData.last_dispute_time ? new Date(taskData.last_dispute_time * 1000).toLocaleString() : 'none'}`;
    details.appendChild(rowTask);
  }
}

// ── Create task ────────────────────────────────────────────────────────────
$('create').addEventListener('click', async () => {
  const pair = $('pair').value.trim();
  const refV = $('reference').value.trim();
  const tolV = $('tolerance').value.trim();
  if (!validateField('pair', 'pair_hint', (v) => v ? '' : 'Market pair is required')) return;
  if (!validateField('tolerance', 'tol_hint', (v) => {
    const n = Number(v); return (Number.isInteger(n) && n >= 1 && n <= 1000) ? '' : 'Must be 1–1000 bps';
  })) return;

  const actId = addActivity('pending', 'Creating task…');
  setBanner('create_banner', 'create_banner_text', 'pending', 'Submitting create_task transaction…');
  try {
    const receipt = await write('create_task', [
      $('prompt').value,
      refV || '0',
      Number(tolV),
      pair,
    ]);
    clearBanner('create_banner');
    out(receipt);
    updateActivity(actId, 'ok', `Task created · pair ${pair}`, receipt.transactionHash, stringify(receipt));
    // mark step 1 done
    $('tab0').classList.add('done');
  } catch (e) {
    clearBanner('create_banner');
    const msg = mapContractError(e);
    setBanner('create_banner', 'create_banner_text', 'error', msg);
    out(msg, true);
    updateActivity(actId, 'err', `Create failed: ${msg}`, null, msg);
  }
});

// ── Submit answer ──────────────────────────────────────────────────────────
$('submit').addEventListener('click', async () => {
  const actId = addActivity('pending', 'Submitting answer…');
  setBanner('submit_banner', 'submit_banner_text', 'pending', 'Submitting submit_answer transaction…');
  try {
    const receipt = await write('submit_answer', [
      $('task').value.trim(),
      $('answer').value,
      $('agent').value,
    ]);
    clearBanner('submit_banner');
    out(receipt);
    updateActivity(actId, 'ok', `Answer submitted for ${$('task').value.trim()}`, receipt.transactionHash, stringify(receipt));
    $('tab1').classList.add('done');
  } catch (e) {
    clearBanner('submit_banner');
    const msg = mapContractError(e);
    setBanner('submit_banner', 'submit_banner_text', 'error', msg);
    out(msg, true);
    updateActivity(actId, 'err', `Submit failed: ${msg}`, null, msg);
  }
});

// ── Evaluate ───────────────────────────────────────────────────────────────
$('evaluate').addEventListener('click', async () => {
  const taskId = $('task2').value.trim();
  if (!taskId) { out('Task ID is required.', true); return; }
  const actId = addActivity('pending', `Evaluating ${taskId}…`);
  setBanner('eval_banner', 'eval_banner_text', 'pending', 'Evaluating — waiting for consensus…');
  try {
    const receipt = await write('evaluate', [taskId]);
    clearBanner('eval_banner');
    out(receipt);
    updateActivity(actId, 'ok', `Evaluated ${taskId}`, receipt.transactionHash, stringify(receipt));
    $('tab2').classList.add('done');
    $('read').click();
  } catch (e) {
    clearBanner('eval_banner');
    const msg = mapContractError(e);
    setBanner('eval_banner', 'eval_banner_text', 'error', msg);
    out(msg, true);
    updateActivity(actId, 'err', `Evaluate failed: ${msg}`, null, msg);
  }
});

// ── Read task (no wallet) ──────────────────────────────────────────────────
$('read').addEventListener('click', async () => {
  try {
    const client = ensureReadClient();
    const taskId = $('task2').value.trim();
    const rawResult = await client.readContract({
      address: getContractAddress(),
      functionName: 'get_task',
      args: [taskId],
    });
    out(rawResult);
    const taskData = parseTaskDataSafely(rawResult);
    if (taskData) {
      $('dispute_task').value = taskData.task_id || taskId;
      $('task').value = taskData.task_id || taskId;
      renderVerdict(parseVerdictSafely(taskData.verdict), taskData);
    }
  } catch (e) {
    out(mapContractError(e), true);
  }
});

// ── Read reputation (no wallet) ────────────────────────────────────────────
$('reputation').addEventListener('click', async () => {
  try {
    const client = ensureReadClient();
    const result = await client.readContract({
      address: getContractAddress(),
      functionName: 'get_reputation',
      args: [$('agent').value],
    });
    out(result);
  } catch (e) {
    out(mapContractError(e), true);
  }
});

// ── Dispute finality ───────────────────────────────────────────────────────
async function checkDisputeFinality(hash, actId) {
  const client = requireWallet();
  setDisputeStatus(`Checking finality for tx ${hash}…`);
  let receipt;
  try {
    receipt = await client.waitForTransactionReceipt({
      hash,
      status: 'FINALIZED',
      interval: 4000,
      retries: 30,
    });
  } catch (_e) {
    setDisputeStatus(`Transaction submitted (${hash}), not finalized yet. Click below to check again.`, true);
    $('check_dispute_btn').style.display = 'block';
    if (actId) updateActivity(actId, 'pending', `Dispute tx pending: ${hash.slice(0, 10)}…`);
    return;
  }

  const execCheck = checkReceiptExecution(receipt);
  if (!execCheck.ok) {
    setDisputeStatus(`Dispute execution failed: ${execCheck.error}`, true);
    $('check_dispute_btn').style.display = 'none';
    out(receipt, true);
    if (actId) updateActivity(actId, 'err', `Dispute failed: ${execCheck.error}`, hash, execCheck.error);
    clearBanner('dispute_banner');
    return;
  }

  $('check_dispute_btn').style.display = 'none';

  try {
    const taskId = $('dispute_task').value.trim();
    const rawTask = await client.readContract({
      address: getContractAddress(),
      functionName: 'get_task',
      args: [taskId],
    });
    const taskData = parseTaskDataSafely(rawTask);
    const newVerdict = taskData ? parseVerdictSafely(taskData.verdict) : null;
    let flipMsg = '';
    if (newVerdict && state.preDisputeAccepted !== null) {
      const flipped = newVerdict.accepted !== state.preDisputeAccepted;
      flipMsg = flipped
        ? ` Verdict FLIPPED. Refund sent to your address; check your balance in Studio or your wallet.`
        : ` Verdict did NOT flip (remains ${newVerdict.accepted ? 'ACCEPTED' : 'REJECTED'}). Bond forfeited to the contract — it is not returned.`;
    }

    clearBanner('dispute_banner');
    setDisputeStatus(`Dispute finalized!${flipMsg}`);
    out(receipt);
    await fetchForfeitedBonds();
    if (actId) updateActivity(actId, 'ok', `Dispute finalized${flipMsg}`, hash);

    $('task2').value = taskId;
    $('task').value = taskId;
    if (taskData) renderVerdict(newVerdict, taskData);
    $('tab3').classList.add('done');
  } catch (renderErr) {
    clearBanner('dispute_banner');
    setDisputeStatus(`Dispute finalized, but failed refreshing task: ${renderErr.message || renderErr}`);
    out(receipt);
  }
}

function setDisputeStatus(text, error = false) {
  const el = $('dispute_status');
  el.textContent = text;
  el.className = error ? 'err' : 'ok';
}

$('dispute_btn').addEventListener('click', async () => {
  const address = getContractAddress();
  if (!address) { setDisputeStatus('Contract address is required.', true); return; }
  const taskId = $('dispute_task').value.trim();
  if (!taskId) { setDisputeStatus('Task ID is required.', true); return; }

  let bondWei;
  try {
    bondWei = parseGenToWei($('dispute_bond').value);
  } catch (e) {
    setDisputeStatus(`Invalid bond amount: ${e.message}`, true); return;
  }

  // Record pre-dispute verdict
  try {
    const rc = ensureReadClient();
    const rawPre = await rc.readContract({ address, functionName: 'get_task', args: [taskId] });
    const taskPre = parseTaskDataSafely(rawPre);
    const verdictPre = taskPre ? parseVerdictSafely(taskPre.verdict) : null;
    state.preDisputeAccepted = verdictPre ? verdictPre.accepted : null;
  } catch (_e) {
    state.preDisputeAccepted = null;
  }

  const actId = addActivity('pending', `Disputing ${taskId}…`);
  setBanner('dispute_banner', 'dispute_banner_text', 'pending', 'Submitting dispute transaction…');
  setDisputeStatus('Submitting dispute transaction…');

  try {
    const client = requireWallet();
    const estimate = await client.estimateTransactionFeesForWrite({
      address, functionName: 'dispute', args: [taskId], value: bondWei,
    });
    const fees = { distribution: estimate.distribution, feeValue: estimate.feeValue };
    const hash = await client.writeContract({
      address, functionName: 'dispute', args: [taskId], value: bondWei, fees,
    });
    state.lastDisputeHash = hash;
    setBanner('dispute_banner', 'dispute_banner_text', 'pending', `Tx ${hash.slice(0, 10)}… — waiting for consensus…`);
    setDisputeStatus(`Dispute tx: ${hash}. Waiting for finalization…`);
    out({ transactionHash: hash, status: 'WAITING_FINALIZED' });
    await checkDisputeFinality(hash, actId);
  } catch (e) {
    clearBanner('dispute_banner');
    const friendly = mapContractError(e);
    setDisputeStatus(`Dispute failed: ${friendly}`, true);
    out(e.message || e, true);
    updateActivity(actId, 'err', `Dispute failed: ${friendly}`, null, friendly);
  }
});

$('check_dispute_btn').addEventListener('click', async () => {
  if (state.lastDisputeHash) await checkDisputeFinality(state.lastDisputeHash, null);
});

// ── Init read-only badge ───────────────────────────────────────────────────
updateConnectionBadge();
