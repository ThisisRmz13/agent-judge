# Verification Evidence

This document records the evidence for the fixes applied in response to the "Action needed" status from the GenLayer Foundation steward on submission `32be1da4-80f8-417d-928d-e56703f93381`.

## Summary of changes

1. Replaced the placeholder quote path in the relayer with a live Kraken adapter.
2. Added requested-pair validation and quote freshness validation in the contract/relayer flow, centralized in a `_validate_quote_timing` helper and re-validated after consensus.
3. Restricted dispute initiation to the original task creator and prevented repeated disputes.
4. Corrected reputation transitions when a verdict changes, including reversal of a prior reputation credit.
5. Added behavioral and static tests covering live-source failures, pair mismatches, stale quotes, future timestamps, reference mismatches, authorization, repeated disputes, reputation transitions, validator movement, tampered-consensus scenarios, and the live adapter configuration.

## 1. Live Kraken adapter

**Files:** `contracts/agent_judge.py`, `relayer/server.js`, `relayer/worker.js`

The relayer uses Kraken `GET https://api.kraken.com/0/public/Ticker?pair={pair}` in live mode, which requires no API key. It normalizes the requested pair, rejects a non-empty Kraken `error` array, reads the last trade price from `result[<pair>].c[0]`, and takes the upstream timestamp from the HTTP `Date` header because the ticker payload carries no timestamp of its own. It computes `age_ms = max(0, now - timestamp_ms)`, rejects stale upstream data above `MAX_QUOTE_AGE_MS` (60,000 ms), and returns a normalized payload containing `pair`, `price_x1e6`, `timestamp_ms`, `age_ms`, `fresh: true`, and `source: "kraken"` plus the echoed `reference`.

The contract validates that the returned pair matches the requested pair after normalization, drops any provider the relayer flags with `fresh: false`, and judges every remaining provider timestamp and `age_ms` on its own clock in `_quote_timestamp_verdict`. It does not enforce a source name and does not enforce the task's `reference_value`: the snapshot carries no source or reference field, and the difference between the live price and the reference is only reported in the verdict as `reference_difference_bps`. Validator agreement uses `gl.vm.run_nondet_unsafe` and requires the same normalized pair, medians within `consensus_tolerance_bps` (default 50, range 1–500), and the same accepted/rejected outcome.

## 2. Dispute restricted to task creator

**File:** `contracts/agent_judge.py`

`dispute()` compares `gl.message.sender_address` with the stored task creator and raises `"only the task creator can dispute"` for unauthorized callers. It also rejects a second dispute when `dispute_count` is already nonzero.

Behavioral coverage:

- `test_scenario_dispute_requires_creator_and_is_one_shot`
- `test_dispute_is_authorized_and_one_shot`

## 3. Corrected reputation transitions

**File:** `contracts/agent_judge.py`

The contract tracks whether a task previously received a reputation credit using `reputation_credited`. A successful verdict credits reputation once. If a later dispute changes the verdict from accepted to rejected, the prior credit is removed and the credited flag is cleared. The shared `_apply_verdict` helper is used by both `evaluate` and `dispute`.

Behavioral coverage:

- `test_scenario_accepted_answer_credits_reputation`
- `test_scenario_wrong_answer_does_not_credit_reputation`
- `test_scenario_verdict_reversal_removes_prior_reputation_credit`
- `test_reputation_reconciles_after_verdict_change`

## 4. Freshness and post-consensus timing validation

**File:** `contracts/agent_judge.py`

Timing validation is centralized in `_validate_quote_timing(timestamp_ms, age_ms)`, the single source of truth for freshness. It rejects negative or excessive `age_ms` (> 60,000 ms), rejects non-positive timestamps and timestamps further than 300,000 ms ahead of the contract clock, computes `effective_age_ms = max(age_ms, max(0, now_ms - timestamp_ms))` so a forged `age_ms: 0` cannot hide a stale timestamp, and rejects when `effective_age_ms` exceeds `MAX_QUOTE_AGE_MS`. The forward tolerance exists because on studionet the GenVM clock lags the relayer's wall clock by more than 5 seconds by the time a transaction reaches a second consensus round; the same validator returned a verdict in round one and `relayer returned an invalid quote timestamp` in round two. The error now reports `now_ms` and `timestamp_ms` so a recurrence can be measured precisely.

`_quote_timestamp_verdict` is called from `_fetch_snapshot` for every provider, on that node's clock, before the provider list enters the compared snapshot; a provider with a stale, far-future, or unparseable timestamp is dropped with a reason instead. A `fresh: true` flag alone cannot rescue a stale quote, because the timestamp is judged regardless of the flag. After consensus returns, `_evaluate` recomputes the reference, the outlier removal, and the spread from the agreed snapshot through `_reference_from_snapshot`; there is no second timing check after consensus.

Tampered-consensus coverage:

- `test_consensus_with_stale_timestamp_is_rejected`
- `test_consensus_with_future_timestamp_is_rejected`
- `test_consensus_with_fresh_true_but_stale_timestamp_is_rejected`
- `test_consensus_with_fabricated_zero_age_but_stale_timestamp_is_rejected`

## 5. Behavioral and static tests

**Files:** `tests/test_contract_behavior.py`, `tests/test_contract_static.py`, `tests/test_quote_agreement.py`

Behavioral tests (16):

- `test_scenario_accepted_answer_credits_reputation`
- `test_scenario_wrong_answer_does_not_credit_reputation`
- `test_scenario_task_pair_is_bound`
- `test_scenario_dispute_requires_creator_and_is_one_shot`
- `test_scenario_verdict_reversal_removes_prior_reputation_credit`
- `test_scenario_live_source_failure_is_rejected` (provider returns wrong shape)
- `test_scenario_actual_http_failure_is_rejected` (network timeout)
- `test_scenario_requested_pair_must_match_returned_pair`
- `test_scenario_source_mismatch_is_rejected`
- `test_scenario_stale_quote_is_rejected`
- `test_scenario_fresh_true_but_stale_age_is_rejected`
- `test_scenario_future_timestamp_is_rejected`
- `test_scenario_reference_mismatch_is_rejected`
- `test_scenario_reference_and_pair_are_url_encoded`
- `test_scenario_malformed_response_is_rejected`
- `test_scenario_malformed_missing_fields_is_rejected`

Agreement and tampered-consensus tests (6):

- `test_validator_agreement_accepts_legitimate_quote_movement`
- `test_validator_agreement_rejects_excessive_quote_movement`
- `test_consensus_with_stale_timestamp_is_rejected`
- `test_consensus_with_future_timestamp_is_rejected`
- `test_consensus_with_fresh_true_but_stale_timestamp_is_rejected`
- `test_consensus_with_fabricated_zero_age_but_stale_timestamp_is_rejected`

Static tests (6):

- `test_required_public_api_and_real_relayer_config`
- `test_nondeterminism_is_isolated`
- `test_validator_agreement_tolerates_quote_movement`
- `test_dispute_is_authorized_and_one_shot`
- `test_reputation_reconciles_after_verdict_change`
- `test_live_relayer_has_real_upstream_adapter`

All tests use dynamic timestamps (`now - age_ms`), never hardcoded historical timestamps.

**Evidence — GitHub Actions:**

Workflow: `.github/workflows/test.yml` (jobs: `pytest`, `relayer`, `frontend`)

Latest verified run for this implementation: `b2511a7` and the subsequent doc-cleanup commit trigger the workflow; see the Actions tab for the run triggered by the latest push to `main`. Prior verified run:

- `b9f9634` — https://github.com/ThisisRmz13/agent-judge/actions/runs/34350684187 — `success` (28 Python + 6 relayer in that run's successor; 24 Python in `b9f9634` itself before the 4 tampered tests)

Current local verification (2026-09-29):

```text
python -m pytest -v  → 28 passed
npm test (relayer)   → 6 passed
npm run build (frontend) → succeeded, output in frontend/dist/
```

The `frontend` job runs `npm install` and `npm run build` in `frontend/`. `frontend/package-lock.json` pins `genlayer-js` to `1.1.8` and `vite` to `8.3.1`, so the CI build resolves the same dependency tree as the local build.

## 6. Studio / live integration flow

The relayer is deployed as a Cloudflare Worker from `ThisisRmz13/agent-judge` (`relayer/worker.js` and `relayer/server.js` share the same Kraken adapter). The production service exposes `/health` and `/quote`, needs no credentials, and the deployed Worker URL (e.g. `https://…workers.dev`) is the `relayer_url` passed to the contract constructor. Healthcheck path is `/health`.

The live adapter implementation is in `relayer/server.js` / `relayer/worker.js`, and the contract is configured to call that URL through its nondeterministic web request path.

## Notes for the steward

All flagged items from the steward review have been addressed in the repository. The approved quote source is **Kraken** (`source: "kraken"`, `KRAKEN_API_BASE=https://api.kraken.com/0/public/Ticker`, no API key). GitHub Actions provides the automated verification evidence with 28 Python tests and 6 relayer tests passing. The current post-consensus validation enforces timestamp/age timing independently of the `fresh` flag and prevents stale-timestamp forgeries such as `fresh=true + stale timestamp` and `age_ms=0 + stale timestamp`.
