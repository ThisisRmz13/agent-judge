# Verification

## Steward feedback fixes (timestamped pair validation)

- The quote path binds the requested pair: the contract normalizes the requested pair, URL-encodes it into the relayer request, and rejects any response whose returned pair does not match after normalization.
- Quote freshness is validated independently of relayer self-reporting: the contract compares `timestamp_ms` against its own clock (allowing 300s of clock skew), rejects non-positive or far-future timestamps, and takes `effective_age_ms = max(age_ms, timestamp_age_ms)` so a relayer cannot hide a stale timestamp behind a small reported age. Quotes older than 60 seconds are rejected. The 300s tolerance comes from `af5adcb`; the actual GenVM lag has not been measured and the value has not been validated on-chain. 5s was only the previous value of `CLOCK_SKEW_MS`, and no dropped quote has been captured yet, so the real lag is unknown; the error already reports `now_ms` and `timestamp_ms` for when that happens.
- Post-consensus recomputation: after consensus returns, `_evaluate` recomputes the reference, outlier removal and spread from the agreed snapshot through `_reference_from_snapshot`. There is no second pair/source/reference/timing check after consensus, and the v2 snapshot carries no source or reference field. A forged `fresh=true` flag or a fabricated `age_ms` is caught before the snapshot is compared, in `_quote_timestamp_verdict`.
- Validator agreement tolerates legitimate quote movement: two independent fetches may differ by up to `consensus_tolerance_bps` (default 50 bps) in their medians; provider timestamps and dropped-source lists are not compared. Only the normalized pair must match exactly, plus the same accepted/rejected outcome.

## Dispute and reputation fixes

- Only the original task creator can dispute; completed tasks only.
- In v2, disputes require a GEN bond (`min_dispute_bond`), respect a cooldown window between attempts (`dispute_cooldown_seconds`), and enforce a per-task attempt limit (`max_disputes_per_task`).
- Reputation reconciles when a verdict is reversed: an accepted-then-rejected verdict removes the previously credited reputation point, and a rejected-then-accepted one credits it.

## Verification status (v2)

### Test suites

- **Contract test suite (Python)**: **68 passed** (`python -m pytest -q`, local run 2026-11-26)
  - Includes the 3 proof tests added in Step 5d:
    1. `test_public_method_signatures_are_exact`: asserts bound and unbound method signatures (`evaluate(self, task_id)`, `dispute(self, task_id)`, `create_task(self, prompt, reference_value, tolerance_bps, pair)`, and `attest_price(self, pair, claimed_value, tolerance_bps)`).
    2. `test_get_task_returns_parsed_verdict_with_bond_fields`: asserts that after evaluation, `get_task` returns `verdict` parsed as a dict object (not double JSON string), and both `bond` (int) and `last_dispute_time` (int) are present.
    3. `test_relayer_pair_mismatch_is_rejected`: asserts that when the relayer returns a mismatched trading pair, `evaluate` raises `UserError("relayer returned a different trading pair")`.
- **Relayer test suite (Node)**: **51 passed** (`npm test` in `relayer/`, local run 2026-11-26)
  - Tests multi-provider ordering, native ETH/USDC pairs on Kraken, Bybit, OKX and Bitstamp, 429 backoff retries, and error handling.
- **Frontend test suite (Node)**: **14 passed** (`node --test test/format.test.js` in `frontend/`)
  - Tests formatting, quote parsing, unit conversions, big integer safety, and status parsing.
- **Frontend production build**: **green** (`npm run build` in `frontend/`, output in `frontend/dist/`)
- **GitHub Actions**: **green** on the pushed `main` (pytest, relayer tests, frontend build) — latest run for `8213455`
- **GenVM static linter**: **passed (3 checks)** via `python -m genvm_linter.cli check contracts/agent_judge.py`
  - Validates 12 public methods (6 view, 6 write) and contract schema.

### On-chain verification note

> [!IMPORTANT]
> **A full task cycle, the cross-contract attestation and the refund are verified on-chain** (Studionet: deploy, create_task, submit_answer, evaluate, dispute; `attest_price` / `attest_price_for` delivering into a callback contract; and a flipped dispute paying the bond as an external EVM message on instance D). The current instance is **E `0xF09cB4747541eE06794EcADefa7de40f062e7C83`** (live relayer, after the refund fix `2670daf`); instance D `0xC457531D0b94768645B7D99c5c5DaBbF7ae1CaF3` (mock relayer, same code) is the refund evidence. The Python tests above still ran locally against fake/mock runtimes, unit tests and Node test runners.
>
> **Instances A and B are pre-fix evidence (2026-11-25), and C is pre-fix for the refund.** A and B were deployed before `e562fef`, whose refund leg used `gl.ContractAt` (B failed with `AttributeError: module 'genlayer.gl' has no attribute 'ContractAt'`, tx `0x41a8ee43b7923ba8c62bc61cb4b0dc40538e790e10bc84ab4fe59c1cd6d39b84`). C (`0x7B5a6c6Ae35A856751541ed2883fE0431A71B4AD`) had `gl.get_contract_at`, but an IC→IC message cannot pay an EVM account, so its refund stayed in the contract. Only D and E (commit `2670daf`) carry the fixed refund path.
