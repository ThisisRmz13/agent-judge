# AgentJudge v2 - baseline notes

Baseline snapshot taken before any v2 feature work, so every later claim can be
compared against a recorded starting point.

## Branch and tag state

- `main` at `448b966` (tag `v1.0.0` on that commit). `main` is not touched in v2.
- v2 work happens on branch `v2`, created from that commit.

## Deployed v1 contract

- GenLayer Studio address: `0xd34467e67057235Fa8732c99bE4dA9FD194ef24c`
- SDK dependency: `py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6`
- Deploy target stays GenLayer Studio. Studio Next currently rejects this contract.

## Deployed v2 contract

Refund-fix chain, oldest to newest. Each instance only proves what its own bytecode
contains:

| Instance | Relayer | After | Address | Proves |
|----------|---------|-------|---------|--------|
| A | live | pre-`e562fef` | `0x67f541b26964f4c59c011bF1A582dd174015Cb00` | forfeit path and rejections |
| B | mock | pre-`e562fef` | `0x4E915d55b6380DF35a92433a2e46DB9E1C9F276e` | dispute flip reached the refund branch, then `AttributeError: gl.ContractAt` |
| C | live | `e562fef` | `0x7B5a6c6Ae35A856751541ed2883fE0431A71B4AD` | refund still stuck: the internal IC→IC call cannot pay an EVM account |
| D | mock | `2670daf` | `0xC457531D0b94768645B7D99c5c5DaBbF7ae1CaF3` | refund **delivered** as an external EVM message; forfeit ×3, cooldown, dispute cap, low bond, double evaluate |
| E | live | `2670daf` | `0xF09cB4747541eE06794EcADefa7de40f062e7C83` | **current instance**: create, submit, evaluate, read on live quotes |

- `e562fef` replaced the non-existent `gl.ContractAt` with `gl.get_contract_at`. That is
  the correct call for an IC→IC message, but a caller cannot receive value, so a refund
  sent that way stays in the contract (instance C).
- `2670daf` replaced the internal call with an external EVM message:
  `@gl.evm.contract_interface` on a minimal `_Recipient` wrapper, then
  `_Recipient(addr).emit_transfer(value=bond)`. Instance D proved delivery, instance E
  runs the same code against the live relayer.
- Forfeit path keeps the bond in the contract by design; v2 forwards it nowhere.
- Superseded 2026-11-24 instance: `0x621be84eB6B80BcDe099e2a9ddc9edF921bCF76E` (do not
  call; kept as the record of the attested cross-contract evidence below). Deploy tx
  `0xdc77270529ecf8edb00b041dc61120915e753c6f18319adb288b52b4fd2e588f` (FINALIZED,
  MAJORITY_AGREE).
- Deployer, and the task creator used for dispute tests:
  `0x7A6daabed49CCc4a3d7862B88fb8b8Eb40e66b0A`.
- All v2 instances use the same `Depends` hash as v1 (`py-genlayer:1jb45aa8...`) and
  constructor values `relayer_url, 200, 10^18, 60, 3, 50`.
- The first v2 instance, `0x89DCbB5c0EbD1997C0C7FEF33Fb0C2bA12217bA2`, is kept only as
  the record of the task-cycle evidence below. **Do not call it.** Its deployed bytecode
  predates the callback fix, so `attest_price_for` there still raises
  `TypeError: address expected` (tx
  `0x72f511f5cb33672b33423234fb633188e533352515f1e70e143e5a2388b40b65`). The fix converts
  the value to `Address` before the emit.
- No `Depends` change: a `kzybg95x1...` (v0.4 runner) experiment raised
  `NameError: name 'gl' is not defined` and was reverted.

On-chain cycle on instance E (2026-11-28, live relayer):

| Step | Result |
|------|--------|
| `create_task` | `task-4`, tx `0xfbe9b0951ca4c21e34ab337f9d7153732aeac44a47e77f6181c5525ed456d6cb`, `ACCEPTED`, `MAJORITY_AGREE` |
| `evaluate` | accepted, live price 1645, difference 30.4 bps, 3 sources, bybit `http_403` |
| `create_task` (from the Netlify build) | `task-5`, tx `0xf39e90a0a64de0d5e07dbb2eddbea4790043c252f67eef78b93907312e7c654d`, auto-filled price `1648.61` |

Both `create_task` calldata were `["ETH price", …, 100, "ETHUSDC"]`, with the price filled
automatically by the frontend from the live quote. The production frontend is
`https://agent-judge-v2.netlify.app`, built from `frontend/` by Netlify on every push to
`main`.


On-chain run on 2026-11-23 on the first instance (all FINALIZED):

| Step | Transaction |
|------|-------------|
| `create_task` | `0xc55c84c05724285849d289b8b6bc5cb5cd48ceb4772ce6a6cf650a5d9c71dfac` |
| `submit_answer` | `0x9c95827d3e66562bc1a575493eccaf2aa18c6b49e599c39f929fa264e14fa9f3` |
| `evaluate` | `0xaabfc3db28ded005d481ee4e9ebaa3e704f32b8b187978d99dad21c48ac5bcb9` |
| `dispute` | `0xb5ce82cae4ce1a654eaf766c05e92703aff5ce04ba5d7cc4a2248dcf5154b7e4` |

`evaluate` accepted the answer (`live_price` 1786.65, `difference_bps` 28.82, 3 sources, bybit dropped `http_403`). The 1 GEN dispute left the verdict unchanged and the bond was forfeited; the re-evaluation ran at exactly 2 sources (bybit `http_403`, okx `http_429`) and still accepted. `get_reputation("demo-agent")` returned 1.

Cross-contract attestation on the current instance (2026-11-24, all FINALIZED):

| Step | Transaction |
|------|-------------|
| `attest_price` | `0xcac0cdebd5cbe0504a3dd0fa5f4217f797e6dab6377eb225172e27abbd116ad8` (on the first instance) |
| `attest_price_for` | `0xe125db01b55319ae6283dd7aaed76e500370518ad50c705f4e8b48b487d53a0b` |

`attest_price` returned `accepted` true (claimed 1786.7 against a reference of 1770.52, 3 sources, bybit `http_403`). `attest_price_for` returned SUCCESS and emitted one internal message to the callback contract `AttestationSink` at `0xcEE6DBAef43a63B75C5c669eec70DEfeF0F790EF` with `on: finalized`; `get_last` on the sink then returned `escrow_id` `escrow-1` and the attestation payload (`accepted` false, `reference_price` 1701.23, `sources_count` 3, bybit `http_403`).

## Relayer

- Hosting: Cloudflare Worker `agent-judge-v2` (`relayer/worker.js` and
  `relayer/wrangler.toml`). The live v1 relayer stays deployed under the name
  `agent-judge` and is never overwritten. Netlify builds the frontend only.
- Live URL: `https://agent-judge-v2.mr-aliramezani2.workers.dev`. Version ID at
  the 2026-11-23 check: `4fc69287-fb93-4f1e-9102-fdacebaa2e48`.
- Shared module: `relayer/providers.js` is used by the Worker, the local Node
  server and the tests; it reads settings only from an `env` object, never from
  `process.env`, and it never needs the Cache API.
- Sources, all quoting ETH/USDC natively: Kraken (`/0/public/Ticker`), Bybit
  (`/v5/market/tickers`), OKX (`/api/v5/market/ticker`), and Bitstamp
  (`/api/v2/ticker/ethusdc/`, enabled by `ENABLE_BITSTAMP="1"` in `wrangler.toml`).
  CoinGecko was removed (403 to Cloudflare egress), CoinCap has no DNS, and the
  Coinbase Exchange delisted ETH-USDC (HTTP 400).
- Caching is best effort: an in-isolate Map is not visible on `*.workers.dev`,
  so repeated calls can each hit the exchanges; timestamps and `age_ms` are
  always the ones the exchange reported, never refreshed by the Worker.
- `QUOTE_MODE=mock` returns a fixed `MOCK_PRICE_X1E6`; the deployed Worker runs
  `QUOTE_MODE=live`.
- Response shape: `{ pair, reference, mode, providers, median_price_x1e6,
  spread_bps, sources_count, min_sources, sufficient, dropped_sources }`, with a
  per-provider `timestamp` and `age_ms`.

## Test baseline

Before Step 0: **5 passed, 4 failed** (`python -m pytest -q`).

- `tests/test_contract_static.py` - 5 static checks, all passing.
- `tests/test_contract_behavior.py` - 4 behavioral tests, all failing with
  `AttributeError: 'AgentJudge' object has no attribute 'task_data'`.

Cause: the contract declares its mappings as class-level `TreeMap[...]`
annotations and never initializes them in `__init__`, because the GenLayer
runtime creates them automatically. The fake runtime used by the tests is a
plain `dict` subclass and did not replicate that behavior, so the first write
into a mapping raised `AttributeError`. The failures were a test-harness gap,
not a contract bug.

Fix (Step 0): `load_contract()` now wraps the loaded class so that every
`TreeMap[...]`-annotated attribute is created as a `_TreeMap()` before the real
`__init__` runs, which matches the runtime contract. After Step 0: **9 passed,
0 failed**.

## v1 feature set

- `create_task(prompt, reference_value, tolerance_bps)` - stores the task,
  owner and tolerance, status `OPEN`.
- `submit_answer(task_id, answer_value, agent_label)` - status `ANSWERED`.
- [v1] `evaluate(task_id, pair)` - fetches one quote inside `gl.eq_principle.strict_eq`,
  compares the answer within `tolerance_bps`, stores a JSON verdict, sets status
  `ACCEPTED` (3) or `REJECTED` (4), credits or removes reputation.
- `dispute(task_id, pair)` - creator-only, one-shot, re-runs the evaluation.
- `get_task(task_id)` / `get_reputation(agent_label)` - read-only views.
- Frontend: Vite + genlayer-js single page in `frontend/`.

## Known issues carried into v2

1. Single data source: one provider behind the relayer; provider failure or a
   stale quote fails or skews the evaluation (`docs/architecture.md`).
2. No dispute staking: `dispute()` is free, so there is no cost to spam it.
3. No dispute rate limiting: only a one-shot flag exists, no cooldown window
   and no bounded number of attempts.
4. Provider trust is honestly disclosed: the relayer is a transport adapter and
   the contract cannot verify the provider's own honesty.

## Files referenced by the plan that do not exist yet

`relayer/worker.js`, `relayer/server.test.js`, `tests/test_quote_agreement.py`,
`.github/workflows/test.yml`, `netlify.toml`, `verification.md`,
`docs/v2-notes.md` (this file), `docs/v2-evidence.md`.

## Planned v2 delta (filled in as steps land)

- Step 0: branch `v2`, behavioral test runtime fix, this baseline note.
- Step 1: multi-provider relayer (no API keys) with median and spread.
- Step 2: multi-source acceptance in the contract (min 2 sources, spread cap,
  outlier drop, median reference).
- Step 3: payable dispute with bond, cooldown and max attempts per task.
- Step 4: `attest_price` for cross-contract verification.
- Step 5: ProofCourt escrow integration (evidence for this milestone).

## Quote consensus (Step 2 follow-up)

`strict_eq` required every validator to fetch byte-identical provider prices,
which live quotes never guarantee. `_quote_snapshot` now uses
`gl.vm.run_nondet_unsafe(leader_fn, validator_fn)`:

- the leader fetches the normalized snapshot (providers sorted, no clocks);
- the validator fetches its own snapshot and accepts only if the pair matches,
  both sides can compute a reference, the medians differ by at most
  `consensus_tolerance_bps` (state field, default 50, range 1..500), and both
  sides land on the same accepted/rejected answer;
- provider timestamps and the relayer's `dropped_sources` list are not compared
  on either path; on the both-unusable path only the stable error kind from
  `UNUSABLE_ERROR_KINDS` is compared, while `now_ms`/`timestamp_ms`/`age_ms`
  remain in the reported message and never decide agreement;
- provider names are deduplicated after `strip().lower()`; the first occurrence
  is kept and later ones are dropped as `duplicate_source` whatever their
  freshness, so a stale first entry plus a fresh duplicate loses both;
- a malformed leader result or a failed validator fetch counts as disagreement,
  never a crash.

The original v2 plan said to keep `gl.eq_principle.strict_eq` around the web fetch; that was deliberately changed in `b580f8b`.

- Step 6: frontend shows sources, median, spread and a bond input. **DONE** — later
  rebuilt as the Paper wizard (one card per step) with an automatic live price,
  read-only reads, fee estimation and expandable activity history.
- Step 7: documentation and `verification.md`. **DONE** — README rewritten around the
  current v2 behaviour; instances C/D/E recorded.
- Step 8: deploy v2 to Studio and record on-chain evidence. **DONE 2026-11-23** — see "Deployed v2 contract" above.
- Step 9: merge to `main`, tag `v2.0.0`, GitHub Release. **Local only** — `main` carries
  the v2 work, nothing is pushed, and tag `v2-rc1` points at `2670daf`.
- Step 10: submission material prepared, not submitted. **In progress** for the Builder
  milestone.

## Cross-contract price escrow (Step 5)

ProofCourt settles an escrow on a price condition instead of LLM arbitration:

1. `ProofCourt.create_escrow(condition, beneficiary, deadline)` funds the escrow.
2. `ProofCourt.set_attestation_judge(escrow_id, judge)` stores this AgentJudge
   deployment for that escrow; only the payer may set it.
3. `ProofCourt.request_price_attestation(escrow_id, pair, claimed_value, tolerance_bps)`
   (payer or beneficiary only) emits
   `judge.attest_price_for(pair, claimed_value, tolerance_bps, callback, escrow_id)`.
4. `AgentJudge.attest_price_for` runs the multi-source consensus and emits the
   attestation to `callback.receive_attestation(escrow_id, attestation_json)`.
5. `ProofCourt.receive_attestation` accepts messages only from the stored
   judge, then releases the funds to the beneficiary when `accepted` is true
   and refunds the payer otherwise. The raw attestation is kept in the escrow
   and in the verdict log with stage `attestation`.

`attest_price_for` cannot be read synchronously: a price attestation needs a
consensus round of its own, so the answer can only arrive as an internal
message on `finalized`.

The payload AgentJudge emits:

```json
{
  "pair": "ETH/USDC",
  "claimed_value": "1906.94",
  "tolerance_bps": 100,
  "reference_price": "1906.94",
  "deviation_bps": 0.0,
  "spread_bps": 6.84,
  "sources_count": 3,
  "dropped_sources": [],
  "accepted": true
}
```

Local evidence:

- `agent-judge`: `attest_price_for` is covered by the behavioral tests that
  assert the emitted callback message (pair, escrow id, payload).
- `ProofCourt`: `tests/direct/test_price_attestation.py` covers the escrow
  flow, the payload, the release and refund paths, and the rejections for an
  unauthorized caller, a missing judge and an out-of-range tolerance.

The cross-contract escrow flow has no on-chain evidence yet: `attest_price_for` needs a callback contract and none is deployed on Studionet, so only the behavioral tests above cover it. The task-cycle evidence is under "Deployed v2 contract".

## v2 Delta vs v1.0.0

### Method Signatures & Interface Changes

1. **`create_task`**:
   - v1: `create_task(self, prompt: str, reference_value: str, tolerance_bps: int) -> str`
   - v2: `create_task(self, prompt: str, reference_value: str, tolerance_bps: int, pair: str) -> str`
   - The trading pair is now provided up front and stored in `task_data`.
2. **`evaluate`**:
   - v1: `evaluate(self, task_id: str, pair: str) -> str`
   - v2: `evaluate(self, task_id: str) -> str`
   - The `pair` parameter was removed; `evaluate` reads the bound pair from `task_data`.
3. **`dispute`**:
   - v1: `dispute(self, task_id: str, pair: str) -> str` (free, non-payable)
   - v2: `dispute(self, task_id: str) -> str` (`@gl.public.write.payable`)
   - The `pair` parameter was removed; `dispute` requires a minimum GEN bond (`min_dispute_bond`), respects cooldown, and is bounded by `max_disputes_per_task`.
4. **`get_task`**:
   - Output JSON now includes `bond` (int: amount of active dispute bond) and `last_dispute_time` (int: timestamp of last dispute).
   - In addition, `verdict` in `get_task` returns as a structured JSON object (parsed dict) rather than a nested stringified JSON string when evaluated.
5. **New Methods**:
   - `attest_price(pair, claimed_value, tolerance_bps)`: pure price attestation helper.
   - `attest_price_for(pair, claimed_value, tolerance_bps, callback, escrow_id)`: emits attestation to callback contract (e.g. ProofCourt).
   - View methods: `get_forfeited_bonds()`, `get_max_spread_bps()`, `get_min_dispute_bond()`, `get_consensus_tolerance_bps()`.

### Known Risks & Discrepancies

1. **Clock skew discrepancy (5 s vs 300 s)**:
   - `docs/fix_status_report.md` documents `CLOCK_SKEW_MS = 5_000` (5 s).
   - The contract code and `origin/main` set `CLOCK_SKEW_MS = 300_000` (5 minutes).
   - This discrepancy is unresolved, and 300 s has **not** been validated on-chain. Quotes up to 300 s in the future relative to the evaluating node's local clock are currently accepted.
2. **Runner version & GenVM v0.4 migration**:
   - The Depends header pins runner `# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }`.
   - `genvm-linter` reports a newer runner hash (`1zr6nqk597d97kg0dyxg0shhrykx5v02zjgnyrajapy4wlqvfvwh`).
   - GenLayer announced that GenVM v0.3 is deprecated/removed in studio-next in favor of v0.4.
   - The contract uses no special methods (`__receive__`) or `salt_nonce`, so migration is anticipated to be minimal, but it is unmigrated and untested on v0.4.
3. **The refund is an asynchronous message, not an atomic transfer**:
   - `dispute` first updates the state (`dispute_bonds -= bond`) and then calls `gl.get_contract_at(...).emit_transfer(value=bond, on="finalized")`.
   - If that message fails, the main transaction does not roll back: the tracked bond is already zeroed, but the wei stays in the contract's balance and is no longer tracked. It is stuck, not double-spent.
   - This ordering predates `e562fef`; that commit only replaced the non-existent `gl.ContractAt` with the real `gl.get_contract_at`.
4. **Forfeited bonds stay in the contract**: a failed dispute adds the bond to `forfeited_bonds` and v2 never forwards it anywhere. The contract balance is not reduced by a forfeit.
5. **The same wei appears in two fields after a forfeit**: `get_task(task_id).bond` keeps the bond recorded for that task and `get_forfeited_bonds()` counts it globally. They are different views (per-task record vs cumulative forfeited total), not two separate balances.
6. **The live Worker's version-to-commit mapping is inferred, not proven**: wrangler stores no git SHA. Version `4fc69287` (2026-11-23T13:32:30Z) matches the relayer tree of `01c6711` (four sources, no `MOCK_TIMESTAMP_OFFSET_MS`); `/health` confirms `mode: live` and the four provider names only.

### Suggested Future Hardening (No Logic Change in v2)

- **`_normalize_pair` input handling**: Currently `_normalize_pair(pair: str)` assumes a string and does `pair.replace("/", "").replace("-", "").replace("_", "").strip().upper()`. If passed `None` or non-string, it would raise `AttributeError`. Adding `str(pair or "")` defensively is recommended for a future release, but is deliberately omitted in v2 to avoid introducing contract logic changes after verification.

## Verification commands

```bash
python -m pytest -q
cd relayer && npm test      # added in Step 1
cd frontend && npm run build # checked in Step 6

# ProofCourt direct-mode tests need Python 3.12: gltest cannot load a
# contract on 3.14 (pre-existing, unrelated to this contract).
cd ../ProofCourt && .venv/Scripts/python -m pytest tests/direct -q
```
