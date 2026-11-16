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

- Hosting: Netlify Function of `https://agentjudge.netlify.app` (`/quote` and
  `/health` via `netlify.toml`). The v1 relayer was deployed at
  `https://agent-judge-relayer-production.up.railway.app`.
- `QUOTE_MODE=mock` returns a fixed `MOCK_PRICE_X1E6`.
- `QUOTE_MODE=live` queries Binance `api.binance.com/api/v3/ticker/price` only.
- Response shape: `{ pair, reference, price_x1e6, source }`.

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
- Step 6: frontend shows sources, median, spread and a bond input.
- Step 7: documentation and `verification.md`.
- Step 8: deploy v2 to Studio and record on-chain evidence.
- Step 9: merge to `main`, tag `v2.0.0`, GitHub Release.
- Step 10: submission material prepared, not submitted.

## Verification commands

```bash
python -m pytest -q
cd relayer && npm test      # added in Step 1
cd frontend && npm run build # checked in Step 6
```
