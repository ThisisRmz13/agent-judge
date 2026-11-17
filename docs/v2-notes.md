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

## Relayer

- Hosting: Cloudflare Worker `agent-judge-v2` (`relayer/worker.js` and
  `relayer/wrangler.toml`). The live v1 relayer stays deployed under the name
  `agent-judge` and is never overwritten. Netlify builds the frontend only.
- Shared module: `relayer/providers.js` is used by the Worker, the local Node
  server and the tests; it reads settings only from an `env` object, never from
  `process.env`, and it never needs the Cache API.
- Sources, all quoting ETH/USDC natively: OKX (`instId=ETH-USDC`), Bybit
  (`symbol=ETHUSDC`), Bitstamp (`/api/v2/ticker/ethusdc/`) and Coinbase Exchange
  (`/products/ETH-USDC/ticker`, needs a User-Agent). CoinGecko was removed
  (403 to Cloudflare egress), CoinCap has no DNS, and the Coinbase v2 spot API
  answers USD markets only, so it was removed as a limitation.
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
- `evaluate(task_id, pair)` - fetches one quote inside `gl.eq_principle.strict_eq`,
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
- provider timestamps and the relayer's `dropped_sources` list are not compared;
- a malformed leader result or a failed validator fetch counts as disagreement,
  never a crash.

- Step 6: frontend shows sources, median, spread and a bond input.
- Step 7: documentation and `verification.md`.
- Step 8: deploy v2 to Studio and record on-chain evidence.
- Step 9: merge to `main`, tag `v2.0.0`, GitHub Release.
- Step 10: submission material prepared, not submitted.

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

On-chain evidence is recorded in Step 8.

## Verification commands

```bash
python -m pytest -q
cd relayer && npm test      # added in Step 1
cd frontend && npm run build # checked in Step 6

# ProofCourt direct-mode tests need Python 3.12: gltest cannot load a
# contract on 3.14 (pre-existing, unrelated to this contract).
cd ../ProofCourt && .venv/Scripts/python -m pytest tests/direct -q
```
