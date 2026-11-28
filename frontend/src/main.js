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
} from './format.js';

const state = {
  client: null,
  account: null,
  contract: '',
  lastDisputeHash: null,
  preDisputeAccepted: null,
};

const app = document.querySelector('#app');
app.innerHTML = `
  <div class="wrap">
    <header><h1>Agent Judge</h1><p>On-chain task evaluation with GenLayer consensus.</p></header>
    <section class="card">
      <h2>Connection</h2>
      <input id="contract" value="0xF09cB4747541eE06794EcADefa7de40f062e7C83" placeholder="Deployed contract address" />
      <button id="connect">Connect wallet</button>
      <div id="account" class="muted">Disconnected</div>
    </section>
    <section class="grid">
      <div class="card">
        <h2>Create task</h2>
        <input id="prompt" value="ETH price" placeholder="prompt" />
        <input id="reference" value="2478" placeholder="reference value" />
        <input id="tolerance" value="100" type="number" min="1" max="1000" placeholder="tolerance bps" />
        <input id="pair" value="ETHUSDC" placeholder="market pair (e.g. ETHUSDC)" />
        <button id="create">Create task</button>
      </div>
      <div class="card">
        <h2>Submit answer</h2>
        <input id="task" value="task-0" placeholder="task id" />
        <input id="agent" value="demo-agent" placeholder="agent label" />
        <input id="answer" value="2478" placeholder="answer value" />
        <button id="submit">Submit answer</button>
      </div>
    </section>
    <section class="card">
      <h2>Dispute verdict</h2>
      <p class="muted">Dispute an evaluated task by staking the required GEN bond. If the dispute flips the verdict, the bond is refunded to you. If the verdict does not flip, the bond is forfeited to the contract and is not returned.</p>
      <input id="dispute_task" value="task-0" placeholder="task id to dispute" />
      <input id="dispute_bond" value="1" placeholder="Dispute bond (GEN)" />
      <div id="min_bond_hint" class="muted">Minimum bond: loading...</div>
      <div id="forfeited_hint" class="muted">Forfeited bonds in contract: loading...</div>
      <button id="dispute_btn">Submit dispute</button>
      <button id="check_dispute_btn" style="display:none;background:#2c3b4d;">Check dispute status</button>
      <div id="dispute_status" class="muted"></div>
    </section>
    <section class="card">
      <h2>Evaluate and inspect</h2>
      <button id="evaluate">Evaluate</button>
      <button id="read">Read task</button>
      <button id="reputation">Read reputation</button>
      <div id="verdict_card" style="display:none;margin-top:14px;padding:12px;background:#0d1117;border:1px solid #30363d;border-radius:8px;">
        <h3 style="margin-top:0;font-size:15px;">Verdict inspection</h3>
        <div id="verdict_details" style="font-size:14px;line-height:1.6;"></div>
      </div>
      <pre id="output">Ready.</pre>
    </section>
  </div>
`;

const style = document.createElement('style');
style.textContent = `
  :root{font-family:Inter,system-ui,sans-serif;background:#0a0c0f;color:#eef2f7}
  body{margin:0;background:#0a0c0f}.wrap{max-width:980px;margin:0 auto;padding:34px 18px}
  header{margin-bottom:18px}.muted{color:#9aa5b1;margin-top:8px;font-size:14px}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:750px){.grid{grid-template-columns:1fr}}
  .card{background:#12161b;border:1px solid #29313a;border-radius:14px;padding:18px;margin:16px 0}
  h1{margin-bottom:4px}h2{font-size:16px}
  input,button{width:100%;box-sizing:border-box;padding:11px 12px;margin:6px 0;border-radius:8px;border:1px solid #38414c;background:#0d1014;color:#eef2f7}
  button{cursor:pointer;background:#1c242d}.ok{color:#9dd6a9}.err{color:#f0a7a7}
  pre{background:#0c0f13;border-radius:8px;padding:14px;min-height:90px;white-space:pre-wrap;overflow:auto}
  .tag{display:inline-block;padding:2px 8px;border-radius:4px;font-size:12px;font-weight:600;margin-right:6px}
  .tag-ok{background:#1b4728;color:#85e89d}
  .tag-fail{background:#541c1c;color:#f97583}
  .tag-info{background:#1f334a;color:#79c0ff}
`;
document.head.appendChild(style);

const $ = (id) => document.getElementById(id);

const out = (value, error = false) => {
  $('output').textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  $('output').className = error ? 'err' : 'ok';
};

function setDisputeStatus(text, error = false) {
  const el = $('dispute_status');
  el.textContent = text;
  el.className = error ? 'muted err' : 'muted ok';
}

function requireClient() {
  if (!state.client) throw new Error('Connect the wallet first.');
  return state.client;
}

// Studio requires the fee distribution with every write (genlayer-js >= 2).
async function feesFor(client, address, functionName, args, value) {
  const estimate = await client.estimateTransactionFeesForWrite({ address, functionName, args, value });
  return { distribution: estimate.distribution, feeValue: estimate.feeValue };
}

// SDK writeContract requires value: bigint. Non-payable methods pass 0n.
async function write(functionName, args, value = 0n) {
  const client = requireClient();
  const address = $('contract').value.trim();
  if (!address) throw new Error('Contract address is required.');
  const fees = await feesFor(client, address, functionName, args, value);
  const hash = await client.writeContract({ address, functionName, args, value, fees });
  return client.waitForTransactionReceipt({ hash, status: 'ACCEPTED' });
}

async function fetchForfeitedBonds() {
  if (!state.client) return;
  try {
    const raw = await state.client.readContract({
      address: $('contract').value.trim(),
      functionName: 'get_forfeited_bonds',
      args: [],
    });
    const wei = BigInt(raw);
    const genStr = formatWeiToGen(wei);
    $('forfeited_hint').textContent = `Forfeited bonds in contract: ${genStr} GEN (${wei.toString()} wei)`;
  } catch (_e) {
    $('forfeited_hint').textContent = 'Forfeited bonds in contract: unknown';
  }
}

async function fetchMinDisputeBond() {
  if (!state.client) return;
  try {
    const raw = await state.client.readContract({
      address: $('contract').value.trim(),
      functionName: 'get_min_dispute_bond',
      args: [],
    });
    // raw can be bigint or string representation
    const minBondWei = BigInt(raw);
    const genStr = formatWeiToGen(minBondWei);
    $('min_bond_hint').textContent = `Minimum bond: ${genStr} GEN (${minBondWei.toString()} wei)`;
    if ($('dispute_bond').value === '1') {
      $('dispute_bond').value = genStr;
    }
  } catch (_e) {
    $('min_bond_hint').textContent = 'Minimum bond: unknown';
  }
}

async function connect() {
  if (!window.ethereum) throw new Error('MetaMask or another EIP-1193 wallet is required.');
  const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
  state.account = accounts[0];
  state.contract = $('contract').value.trim();
  if (!state.contract) throw new Error('Enter the deployed contract address first.');
  state.client = createClient({ chain: studionet, account: state.account, provider: window.ethereum });
  await state.client.connect('studionet');
  $('account').textContent = `Connected: ${state.account}`;
  out('Connected to Studionet.');
  await fetchMinDisputeBond();
  await fetchForfeitedBonds();
}

/**
 * Safely renders the verdict card using textContent only (no innerHTML for user/relayer data).
 */
function renderVerdict(verdict, taskData) {
  const card = $('verdict_card');
  const details = $('verdict_details');
  while (details.firstChild) details.removeChild(details.firstChild);

  let pair = '';
  if (taskData && taskData.data) {
    const inner = parseTaskInnerData(taskData.data);
    if (inner && inner.pair) {
      pair = inner.pair;
    }
  }

  if (!verdict) {
    card.style.display = 'block';
    const p = document.createElement('p');
    const pairPrefix = pair ? `[${pair}] ` : '';
    p.textContent = taskData && taskData.status === 2 ? `${pairPrefix}Answer submitted, no verdict yet (evaluate pending).` : `${pairPrefix}No verdict yet (task PENDING).`;
    details.appendChild(p);
    return;
  }

  card.style.display = 'block';

  // Row 1: Pair badge, Acceptance & live price
  const row1 = document.createElement('div');
  if (pair) {
    const pairBadge = document.createElement('span');
    pairBadge.className = 'tag tag-info';
    pairBadge.textContent = pair;
    row1.appendChild(pairBadge);
  }
  const badge = document.createElement('span');
  badge.className = 'tag ' + (verdict.accepted ? 'tag-ok' : 'tag-fail');
  badge.textContent = verdict.accepted ? 'ACCEPTED' : 'REJECTED';
  row1.appendChild(badge);

  const priceSpan = document.createElement('span');
  priceSpan.textContent = `Live Price: ${verdict.live_price} | Median: ${verdict.median_price} | Spread: ${verdict.spread_bps} bps (max: ${verdict.max_spread_bps} bps)`;
  row1.appendChild(priceSpan);
  details.appendChild(row1);

  // Row 2: Sources
  const row2 = document.createElement('div');
  row2.style.marginTop = '6px';
  row2.textContent = `Sources: ${verdict.sources_count} (agreeing: ${verdict.agreeing_count})`;
  details.appendChild(row2);

  // Row 3: Dropped sources
  if (Array.isArray(verdict.dropped_sources) && verdict.dropped_sources.length > 0) {
    const rowDrop = document.createElement('div');
    rowDrop.style.marginTop = '6px';
    const dropLabel = document.createElement('span');
    dropLabel.className = 'tag tag-fail';
    dropLabel.textContent = 'Dropped:';
    rowDrop.appendChild(dropLabel);

    verdict.dropped_sources.forEach((item, idx) => {
      const dropItem = document.createElement('span');
      dropItem.textContent = `${idx > 0 ? ', ' : ''}${item.name || 'unknown'} (${item.reason || 'unspecified'})`;
      rowDrop.appendChild(dropItem);
    });
    details.appendChild(rowDrop);
  }

  // Row 4: Task bond & dispute history if available from taskData
  if (taskData) {
    const rowTask = document.createElement('div');
    rowTask.style.marginTop = '8px';
    rowTask.style.color = '#8b949e';
    const bondRaw = taskData.bondWei !== undefined ? taskData.bondWei : taskData.bond;
    const bondWei = BigInt(bondRaw ?? 0);
    const bondPart = bondWei > 0n ? ` | Bond forfeited on this task: ${formatWeiToGen(bondWei)} GEN` : '';
    rowTask.textContent = `Total disputes: ${taskData.disputes || 0}${bondPart} | Last dispute: ${taskData.last_dispute_time ? new Date(taskData.last_dispute_time * 1000).toLocaleString() : 'none'}`;
    details.appendChild(rowTask);
  }
}

// Contract: def create_task(self, prompt: str, reference_value: str, tolerance_bps: u32, pair: str) -> str
$('create').onclick = async () => {
  try {
    const prompt = $('prompt').value;
    const reference = $('reference').value;
    const tolerance = Number($('tolerance').value);
    const pair = $('pair').value.trim();
    if (!pair) throw new Error('Market pair is required.');
    const receipt = await write('create_task', [
      prompt,
      reference,
      tolerance,
      pair,
    ]);
    out(receipt);
  } catch (e) {
    out(mapContractError(e), true);
  }
};

// Contract: def submit_answer(self, task_id: str, answer_value: str, agent_label: str) -> None
$('submit').onclick = async () => {
  try {
    const receipt = await write('submit_answer', [
      $('task').value.trim(),
      $('answer').value,
      $('agent').value,
    ]);
    out(receipt);
  } catch (e) {
    out(mapContractError(e), true);
  }
};

// Contract: def evaluate(self, task_id: str) -> str
$('evaluate').onclick = async () => {
  try {
    const taskId = $('task').value.trim();
    if (!taskId) throw new Error('Task ID is required for evaluate.');
    const receipt = await write('evaluate', [taskId]);
    out(receipt);
    $('read').click();
  } catch (e) {
    out(mapContractError(e), true);
  }
};

// Contract: def get_task(self, task_id: str) -> str
$('read').onclick = async () => {
  try {
    const client = requireClient();
    const taskId = $('task').value.trim();
    const rawResult = await client.readContract({
      address: $('contract').value.trim(),
      functionName: 'get_task',
      args: [taskId],
    });
    out(rawResult);

    const taskData = parseTaskDataSafely(rawResult);
    if (taskData) {
      $('dispute_task').value = taskData.task_id || taskId;
      const verdictObj = parseVerdictSafely(taskData.verdict);
      renderVerdict(verdictObj, taskData);
    }
  } catch (e) {
    out(mapContractError(e), true);
  }
};

// Contract: def get_reputation(self, agent_label: str) -> u32
$('reputation').onclick = async () => {
  try {
    const client = requireClient();
    const result = await client.readContract({
      address: $('contract').value.trim(),
      functionName: 'get_reputation',
      args: [$('agent').value],
    });
    out(result);
  } catch (e) {
    out(mapContractError(e), true);
  }
};

async function checkDisputeFinality(hash) {
  const client = requireClient();
  setDisputeStatus(`Checking finality for tx ${hash}...`);
  let receipt;
  try {
    receipt = await client.waitForTransactionReceipt({
      hash,
      status: 'FINALIZED',
      interval: 4000,
      retries: 30, // ~120s
    });
  } catch (_e) {
    setDisputeStatus(`Transaction submitted (${hash}), but not finalized yet. Click below to check again.`, true);
    $('check_dispute_btn').style.display = 'block';
    return;
  }

  // Inspect receipt for execution failure
  const execCheck = checkReceiptExecution(receipt);
  if (!execCheck.ok) {
    setDisputeStatus(`Dispute execution failed: ${execCheck.error}`, true);
    $('check_dispute_btn').style.display = 'none';
    out(receipt, true);
    return;
  }

  $('check_dispute_btn').style.display = 'none';

  // Task refresh and verdict comparison isolated in separate try/catch
  try {
    const taskId = $('dispute_task').value.trim();
    const rawTask = await client.readContract({
      address: $('contract').value.trim(),
      functionName: 'get_task',
      args: [taskId],
    });
    const taskData = parseTaskDataSafely(rawTask);
    const newVerdict = taskData ? parseVerdictSafely(taskData.verdict) : null;
    let flipMsg = '';
    if (newVerdict && state.preDisputeAccepted !== null) {
      const flipped = newVerdict.accepted !== state.preDisputeAccepted;
      flipMsg = flipped
        ? ` Verdict FLIPPED (was ${state.preDisputeAccepted ? 'ACCEPTED' : 'REJECTED'}, now ${newVerdict.accepted ? 'ACCEPTED' : 'REJECTED'}). Refund sent to your address; check your balance in Studio or your wallet.`
        : ` Verdict did NOT flip (remains ${newVerdict.accepted ? 'ACCEPTED' : 'REJECTED'}). Bond forfeited to the contract — it is not returned.`;
    }

    setDisputeStatus(`Dispute finalized successfully!${flipMsg}`);
    out(receipt);
    await fetchForfeitedBonds();

    // Update views
    $('task').value = taskId;
    if (taskData) {
      renderVerdict(newVerdict, taskData);
    }
  } catch (renderErr) {
    setDisputeStatus(`Dispute finalized successfully, but failed refreshing task view: ${renderErr.message || renderErr}`);
    out(receipt);
  }
}

// Contract: def dispute(self, task_id: str) -> str [payable]
$('dispute_btn').onclick = async () => {
  try {
    const client = requireClient();
    const address = $('contract').value.trim();
    if (!address) throw new Error('Contract address is required.');

    const taskId = $('dispute_task').value.trim();
    if (!taskId) throw new Error('Task ID is required for dispute.');

    // Record pre-dispute verdict status to check for flip later
    try {
      const rawPre = await client.readContract({ address, functionName: 'get_task', args: [taskId] });
      const taskPre = parseTaskDataSafely(rawPre);
      const verdictPre = taskPre ? parseVerdictSafely(taskPre.verdict) : null;
      state.preDisputeAccepted = verdictPre ? verdictPre.accepted : null;
    } catch (_e) {
      state.preDisputeAccepted = null;
    }

    const bondWei = parseGenToWei($('dispute_bond').value);

    setDisputeStatus('Submitting dispute transaction...');
    const fees = await feesFor(client, address, 'dispute', [taskId], bondWei);
    const hash = await client.writeContract({
      address,
      functionName: 'dispute',
      args: [taskId],
      value: bondWei,
      fees,
    });

    state.lastDisputeHash = hash;
    setDisputeStatus(`Dispute tx broadcasted: ${hash}. Waiting for consensus finalization...`);
    out({ transactionHash: hash, status: 'WAITING_FINALIZED' });

    await checkDisputeFinality(hash);
  } catch (e) {
    const friendly = mapContractError(e);
    setDisputeStatus(`Dispute failed: ${friendly}`, true);
    out(e.message || e, true);
  }
};

$('check_dispute_btn').onclick = async () => {
  if (state.lastDisputeHash) {
    await checkDisputeFinality(state.lastDisputeHash);
  }
};

$('connect').onclick = async () => {
  try {
    await connect();
  } catch (e) {
    out(mapContractError(e), true);
  }
};
