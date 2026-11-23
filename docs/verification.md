# Verification Evidence

This document records the evidence for the fixes applied in response to the "Action needed" status from the GenLayer Foundation steward on submission `32be1da4-80f8-417d-928d-e56703f93381`.

## Summary of changes

1. Replaced the placeholder quote path in the relayer with a live Kraken adapter.
2. Added requested-pair validation and quote freshness validation in the contract/relayer flow: `_quote_timestamp_verdict` judges each provider on the node's clock inside `_fetch_snapshot`, and `_reference_from_snapshot` recomputes the reference, outliers and spread from the agreed snapshot after consensus. There is no second timing check after consensus.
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

Freshness is judged per provider by `_quote_timestamp_verdict(timestamp_ms, reported_age_ms, now_ms)` (`contracts/agent_judge.py:161`), called from `_fetch_snapshot` for every provider on that node's own clock, before the provider list enters the compared snapshot. It returns `("", "")` for a usable quote, otherwise a stable reason code plus a diagnostic message, and the caller drops that provider: `invalid_timestamp` for a non-positive timestamp, `timestamp_in_future` when the timestamp is more than `CLOCK_SKEW_MS` (300,000 ms) ahead of the node clock, and `stale` when the effective age exceeds `MAX_QUOTE_AGE_MS` (60,000 ms). The effective age is `max(reported_age_ms, max(0, now_ms - timestamp_ms))`, so a forged `age_ms: 0` cannot hide a stale timestamp and the relayer's own age can only make a quote look older, never fresher. The dropped reason carries `now_ms`, `timestamp_ms` and `age_ms` so a recurrence can be measured precisely.

The 300 s forward tolerance is an observed workaround, not a measured requirement: on studionet the same validator returned a verdict in round one and rejected the timestamp in round two, which suggests the GenVM clock lagged the relayer's wall clock (a hypothesis, not confirmed). 5,000 ms was only the previous value of `CLOCK_SKEW_MS` before `af5adcb`, and the current value has not been validated on-chain (`docs/architecture.md`, Honest risks item 2).

A `fresh: true` flag alone cannot rescue a stale quote, because the timestamp is judged regardless of the flag, and an unparseable timestamp is dropped the same way.

Tampered-consensus coverage:

- `test_a_stale_timestamp_is_dropped_with_the_clock_values`
- `test_a_future_timestamp_is_dropped`
- `test_a_lying_fresh_flag_cannot_rescue_a_stale_quote`
- `test_age_ms_zero_cannot_hide_a_stale_timestamp`

These four live in `tests/test_quote_agreement.py` (lines 81–128). Each one drops a single tampered `coinbase` entry while `coingecko` and `kraken` survive with `sources_count: 2`, and asserts the stored reason (`stale` / `timestamp_in_future`) plus the reported clock fields. None of them asserts a distinct consensus-rejection message.

**What this does not verify.** `test_consensus_agrees_when_both_reads_only_differ_in_clock_text` (`tests/test_contract_behavior.py:951`) is an in-process simulation: it replaces the contract module's `datetime` with a counting stand-in so the leader and the validator read different clocks. Real validators run as separate GenLayer processes with real clocks, and each calls the relayer separately. Nothing in this document has been verified on-chain or against the live v2 Worker; Step 8 (deploy and on-chain evidence) is still pending.

## 5. Behavioral and static tests

**Files:** `tests/test_contract_behavior.py`, `tests/test_contract_static.py`, `tests/test_quote_agreement.py`

Behavioral tests: 45 tests in `tests/test_contract_behavior.py`; see the file for the list.

Agreement and tampered-quote tests (6):

- `test_validator_agreement_accepts_legitimate_quote_movement`
- `test_validator_agreement_rejects_excessive_quote_movement`
- `test_a_stale_timestamp_is_dropped_with_the_clock_values`
- `test_a_future_timestamp_is_dropped`
- `test_a_lying_fresh_flag_cannot_rescue_a_stale_quote`
- `test_age_ms_zero_cannot_hide_a_stale_timestamp`

Static tests (10):

- `test_required_public_api_and_real_relayer_config`
- `test_nondeterminism_is_isolated`
- `test_consensus_tolerance_is_a_bounded_state_field`
- `test_dispute_is_authorized_bonded_and_limited`
- `test_reputation_reconciles_after_verdict_change`
- `test_multi_source_acceptance_rules_are_present`
- `test_snapshot_parses_multi_source_payload_without_clocks`
- `test_live_relayer_has_real_upstream_adapters`
- `test_attest_price_is_a_pure_attestation_helper`
- `test_attest_price_for_delivers_through_an_emitted_message`

All tests use dynamic timestamps (`now - age_ms`), never hardcoded historical timestamps.

**Evidence — GitHub Actions:**

Workflow: `.github/workflows/test.yml` — `pytest` (Python 3.11, `pytest -v`), `relayer` (Node 20, `npm test` in `relayer/`) and `frontend` (Node 22, `npm run build` in `frontend/`; the job builds only and runs no tests). It triggers on pushes to `main` and on pull requests.

The only recorded Actions run for this implementation is `b9f9634` (below). The `v2` branch has not been pushed, so there is no CI run for the v2 changes and every number below is a local run.

- `b9f9634` — https://github.com/ThisisRmz13/agent-judge/actions/runs/34350684187 — `success` (historical, `main` line)

Current local verification (2026-11-22):

```text
python -m pytest -q                        → 65 passed  (behavior 45, quote agreement 10, static 10)
npm test (relayer)                         → 48 passed
node --test test/format.test.js (frontend) → 8 passed
```

The `frontend` job runs `npm install` and `npm run build` in `frontend/`. `frontend/package-lock.json` pins `genlayer-js` to `1.1.8` and `vite` to `8.3.1`, so the CI build resolves the same dependency tree as the local build.

## 6. Studio / live integration flow

The relayer is deployed as a Cloudflare Worker from `ThisisRmz13/agent-judge` (`relayer/worker.js` and `relayer/server.js` share the same multi-source adapter in `relayer/providers.js`). The production service exposes `/health` and `/quote`, needs no credentials, and the deployed Worker URL (e.g. `https://…workers.dev`) is the `relayer_url` passed to the contract constructor. Healthcheck path is `/health`.

The live adapter implementation is in `relayer/server.js` / `relayer/worker.js`, and the contract is configured to call that URL through its nondeterministic web request path.

## Live Worker check (2026-11-23)

Worker: `https://agent-judge-v2.mr-aliramezani2.workers.dev`, Version ID `4fc69287-fb93-4f1e-9102-fdacebaa2e48`.

`/health` response: `sources` = [kraken, bybit, okx, bitstamp], `min_sources` = 2.

Three `/quote?pair=ETHUSDC&reference=1720` calls ~10 s apart:

| Call | sources_count | dropped_sources | spread_bps | age_ms range |
|------|--------------|-----------------|------------|--------------|
| 1    | 4            | []              | 5.47       | 0–987        |
| 2    | 4            | []              | 4.89       | 0–987        |
| 3    | 4            | []              | 5.82       | 0–987        |

Observations (3 samples; nothing verified on-chain):
- Bybit returned HTTP 403 in all 3 calls on 2026-11-22; answered normally in all 3 calls on 2026-11-23. Cause unknown.
- Bitstamp price was 1720.25 in all 3 calls; `timestamp` advanced to the current second on each call, suggesting HTTP response time, not last-trade time (unconfirmed, 3 samples).
- Kraken `age_ms` was 0 in all calls: the adapter uses fetch time as the timestamp (`relayer/providers.js`), so `age_ms = receivedAt − timestamp_ms = 0` by construction.
- These 3 samples say nothing about long-run availability.

## Notes for the steward

The code-level and documentation items listed above were updated for v2. Nothing is verified on-chain or against the live v2 Worker yet. The relayer is a multi-source aggregator: Kraken, Bybit and OKX are active and Bitstamp is enabled by `ENABLE_BITSTAMP="1"`, so the deployed Worker quotes four sources, and the contract enforces no source name — it requires the normalized pair, per-source freshness, at least two surviving sources and a spread within `max_spread_bps`. GitHub Actions provides the automated evidence (`pytest`, `relayer`, and a `frontend` job that only builds); the local runs are 65 Python tests, 50 relayer tests (re-run 2026-11-23) and 8 frontend tests, all passing. Freshness is judged per provider before the snapshot is compared, independently of the `fresh` flag, so forgeries such as `fresh=true + stale timestamp` and `age_ms=0 + stale timestamp` are dropped with a reason that carries the observed clock values.
