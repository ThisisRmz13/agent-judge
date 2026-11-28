# Verification Evidence

This document records the evidence for the fixes applied in response to the "Action needed" status from the GenLayer Foundation steward on submission `32be1da4-80f8-417d-928d-e56703f93381`.

## Summary of changes

1. Replaced the placeholder quote path in the relayer with a live multi-source adapter (Kraken, Bybit, OKX, Bitstamp).
2. Added requested-pair validation and quote freshness validation in the contract/relayer flow: `_quote_timestamp_verdict` judges each provider on the node's clock inside `_fetch_snapshot`, and `_reference_from_snapshot` recomputes the reference, outliers and spread from the agreed snapshot after consensus. There is no second timing check after consensus.
3. Restricted dispute initiation to the original task creator and prevented repeated disputes.
4. Corrected reputation transitions when a verdict changes, including reversal of a prior reputation credit.
5. Added behavioral and static tests covering live-source failures, pair mismatches, stale quotes, future timestamps, reference mismatches, authorization, repeated disputes, reputation transitions, validator movement, tampered-consensus scenarios, and the live adapter configuration.

## 1. Live multi-source adapter (Kraken, Bybit, OKX, Bitstamp)

**Files:** `contracts/agent_judge.py`, `relayer/server.js`, `relayer/worker.js`

The relayer queries the public Kraken, Bybit, OKX and Bitstamp ticker endpoints in live mode; none of them requires an API key or a secret binding. The Kraken leg normalizes the requested pair, rejects a non-empty Kraken `error` array, reads the last trade price from `result[<pair>].c[0]`, and takes the upstream timestamp from the HTTP `Date` header because the ticker payload carries no timestamp of its own. Every provider is normalized to `pair`, `price_x1e6`, `timestamp_ms` (ISO), `age_ms` and the source name plus the echoed `reference`; the relayer computes `age_ms = max(0, now - timestamp_ms)` and rejects stale upstream data above `MAX_QUOTE_AGE_MS` (60,000 ms). Bitstamp joins the live fetch list only when `ENABLE_BITSTAMP === "1"` (`relayer/wrangler.toml` sets it); without the flag the active set is Kraken, Bybit and OKX.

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

The 300 s forward tolerance comes from `af5adcb`; the actual GenVM lag has not been measured and the value has not been validated on-chain. `docs/fix_status_report.md` records 5,000 ms (5 s), which was only the previous value of `CLOCK_SKEW_MS`; that discrepancy is unresolved, and no quote has been dropped for clock skew yet (`docs/architecture.md`, Honest risks item 2).

A `fresh: true` flag alone cannot rescue a stale quote, because the timestamp is judged regardless of the flag, and an unparseable timestamp is dropped the same way.

Tampered-consensus coverage:

- `test_a_stale_timestamp_is_dropped_with_the_clock_values`
- `test_a_future_timestamp_is_dropped`
- `test_a_lying_fresh_flag_cannot_rescue_a_stale_quote`
- `test_age_ms_zero_cannot_hide_a_stale_timestamp`

These four live in `tests/test_quote_agreement.py` (lines 81–128). Each one drops a single tampered `coinbase` entry while `coingecko` and `kraken` survive with `sources_count: 2`, and asserts the stored reason (`stale` / `timestamp_in_future`) plus the reported clock fields. None of them asserts a distinct consensus-rejection message.

**What this does not verify.** `test_consensus_agrees_when_both_reads_only_differ_in_clock_text` (`tests/test_contract_behavior.py:951`) is an in-process simulation: it replaces the contract module's `datetime` with a counting stand-in so the leader and the validator read different clocks. Real validators run as separate GenLayer processes with real clocks, and each calls the relayer separately. On 2026-11-23 one task was run end to end against the deployed v2 contract on Studionet (see "On-chain evidence" below); that is a single task on one day, not a statistical validation of this simulation's claim.

## 5. Behavioral and static tests

**Files:** `tests/test_contract_behavior.py`, `tests/test_contract_static.py`, `tests/test_quote_agreement.py`

Behavioral tests: 48 tests in `tests/test_contract_behavior.py`; see the file for the list.

Agreement and tampered-quote tests (10, six named here):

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

The v2 work is pushed to `main`, so CI now runs on it. Green runs on 2026-11-28:

- `8213455` — https://github.com/ThisisRmz13/agent-judge/actions/runs/46161679586 — `success`
- `7cbbe24` — https://github.com/ThisisRmz13/agent-judge/actions/runs/46159066826 — `success`
- `4d2438f` — https://github.com/ThisisRmz13/agent-judge/actions/runs/46158480442 — `success`

Historical run on the pre-v2 line: `b9f9634` — https://github.com/ThisisRmz13/agent-judge/actions/runs/34350684187 — `success`.

Current local verification (2026-11-28; relayer re-run 2026-11-26):

```text
python -m pytest -q                        → 68 passed  (behavior 48, quote agreement 10, static 10)
npm test (relayer)                         → 51 passed
node --test test/format.test.js (frontend) → 14 passed
npm run build (frontend)                   → green
```

The `frontend` job runs `npm install` and `npm run build` in `frontend/`.
`frontend/package-lock.json` pins `genlayer-js` to `2.2.0` and `vite` to `8.3.1`.
The 2.x pin is required: `write` calls `estimateTransactionFeesForWrite()`, which 1.x
does not expose, and 1.x transactions fail with `FeesDistributionMissing`.

## 6. Studio / live integration flow

The relayer is deployed as a Cloudflare Worker from `ThisisRmz13/agent-judge` (`relayer/worker.js` and `relayer/server.js` share the same multi-source adapter in `relayer/providers.js`). The production service exposes `/health` and `/quote`, needs no credentials, and the deployed Worker URL (e.g. `https://…workers.dev`) is the `relayer_url` passed to the contract constructor. Healthcheck path is `/health`.

The live adapter implementation is in `relayer/server.js` / `relayer/worker.js`, and the contract is configured to call that URL through its nondeterministic web request path.

## Live Worker check (2026-11-23)

Worker: `https://agent-judge-v2.mr-aliramezani2.workers.dev`, Version ID `4fc69287-fb93-4f1e-9102-fdacebaa2e48`.

`/health` response: `sources` = [kraken, bybit, okx, bitstamp], `min_sources` = 2.

Three `/quote?pair=ETHUSDC&reference=1720` calls ~10 s apart:

| Call | sources_count | dropped_sources | spread_bps |
|------|--------------|-----------------|------------|
| 1    | 4            | []              | 5.47       |
| 2    | 4            | []              | 4.89       |
| 3    | 4            | []              | 5.82       |

age_ms across the 3 calls ranged 0–987.

Observations (3 local samples; the on-chain reads and their results are recorded below):
- Bybit returned HTTP 403 in all 3 calls on 2026-11-22; answered normally in all 3 calls on 2026-11-23. Cause unknown.
- Bitstamp price was 1720.25 in all 3 calls; `timestamp` advanced to the current second on each call, suggesting HTTP response time, not last-trade time (unconfirmed, 3 samples).
- Kraken `age_ms` was 0 in all calls: the adapter uses fetch time as the timestamp (`relayer/providers.js`), so `age_ms = receivedAt − timestamp_ms = 0` by construction.
- These 3 samples say nothing about long-run availability.

## 7. Refund is an external EVM message (fix `2670daf`)

**File:** `contracts/agent_judge.py` (`_Recipient`, `dispute`)

A refund pays an EVM account, so it cannot be an IC→IC message. `e562fef` had replaced
the non-existent `gl.ContractAt` with `gl.get_contract_at`, which is the right call for
another Intelligent Contract but cannot carry value. Instance C
(`0x7B5a6c6Ae35A856751541ed2883fE0431A71B4AD`, live relayer) demonstrated exactly that:
the dispute flipped the verdict, state zeroed the bond, and the refund never arrived.

`2670daf` replaced the call with a minimal external interface:

```python
@gl.evm.contract_interface
class _Recipient:
    class Emitter:
        def emit_transfer(self, value: u256) -> None: ...

_Recipient(gl.message.sender_address).emit_transfer(value=bond)
```

Evidence:

- **Instance D** `0xC457531D0b94768645B7D99c5c5DaBbF7ae1CaF3` (mock relayer, deployed
  after `2670daf`): the flipped dispute produced an **External message** and the creator
  received the bond. The same instance also exercised forfeit three times, the cooldown,
  the per-task dispute cap, a below-minimum bond, a second `evaluate`, an empty pair and a
  wrong argument type.
- **Instance E** `0xF09cB4747541eE06794EcADefa7de40f062e7C83` (live relayer, deployed
  after `2670daf`): create, submit, evaluate and read against live quotes; verdict
  `ACCEPTED` with 1645, difference 30.4 bps, 3 sources, bybit `http_403`. The refund
  branch is not re-run on E; D is the refund evidence.

Forfeited bonds stay in the contract by design and are never forwarded in v2.

## 8. Frontend deployment (Netlify, 2026-11-28)

`https://agent-judge-v2.netlify.app` is built from `frontend/` on every push to `main`
(`netlify.toml`) and serves the production bundle. Two checks from outside the machine:

- `GET https://agent-judge-v2.netlify.app/quote?pair=ETHUSDC` returns live JSON through
  the `/quote` redirect: 4 sources, `median_price_x1e6` 1648265000, spread 2.91 bps,
  `sufficient: true`. Without that redirect the SPA fallback would return HTML and the
  price would silently fail, so this is the regression check for the proxy.
- A task was created from the deployed page with the price filled automatically:
  `create_task(["ETH price","1648.61",100,"ETHUSDC"])` → `"task-5"`, tx
  `0xf39e90a0a64de0d5e07dbb2eddbea4790043c252f67eef78b93907312e7c654d`,
  `ACCEPTED`, `MAJORITY_AGREE`, `FINISHED_WITH_RETURN`.

## On-chain evidence (Studionet, 2026-11-23 to 2026-11-28)

Contract: `0x89DCbB5c0EbD1997C0C7FEF33Fb0C2bA12217bA2` (first v2 instance), deployer `0x7A6daabed49CCc4a3d7862B88fb8b8Eb40e66b0A`. Every transaction below is FINALIZED on Studionet, contract via `MAJORITY_AGREE` with 5 of 5 validators agreeing.

**Current instance is E, `0xF09cB4747541eE06794EcADefa7de40f062e7C83`** (live relayer,
deployed after the refund fix `2670daf`). Instance D
`0xC457531D0b94768645B7D99c5c5DaBbF7ae1CaF3` (mock relayer, same code) carries the refund
evidence; C `0x7B5a6c6Ae35A856751541ed2883fE0431A71B4AD` is the pre-fix instance whose
refund stayed stuck. The earlier instances are kept as historical records only:
`0x621be84eB6B80BcDe099e2a9ddc9edF921bCF76E` (2026-11-24) and
`0x89DCbB5c0EbD1997C0C7FEF33Fb0C2bA12217bA2` (2026-11-23, whose deployed bytecode
predates the callback fix, so `attest_price_for` there still fails with `TypeError:
address expected`).

| Step | Transaction |
|------|-------------|
| deploy | `0xe53668c2d9b0aaccd9f6a58d9acfe9a18112a811a391820b0a9c28c5dbaaaef2` |
| `create_task` | `0xc55c84c05724285849d289b8b6bc5cb5cd48ceb4772ce6a6cf650a5d9c71dfac` |
| `submit_answer` | `0x9c95827d3e66562bc1a575493eccaf2aa18c6b49e599c39f929fa264e14fa9f3` |
| `evaluate` | `0xaabfc3db28ded005d481ee4e9ebaa3e704f32b8b187978d99dad21c48ac5bcb9` |
| `dispute` | `0xb5ce82cae4ce1a654eaf766c05e92703aff5ce04ba5d7cc4a2248dcf5154b7e4` |

Task: `pair=ETHUSDC`, `reference_value=1781.20`, `tolerance_bps=100`, answer `1781.5`, agent label `demo-agent`.

- `evaluate`: accepted, task status 3 (ACCEPTED), `live_price` 1786.65, `difference_bps` 28.82, `spread_bps` 4.76, `sources_count` 3, `agreeing_count` 3, `dropped_sources` = bybit `http_403`.
- `dispute` with the 1 GEN bond: the verdict did not change, so the bond was forfeited. `disputes` = 1, `bond` = 10^18, `forfeited_bonds` = 10^18.
- The dispute re-evaluation ran with `sources_count` 2 (bybit `http_403`, okx `http_429`), `spread_bps` 0.84, and still accepted. That exercises the minimum-source boundary on chain.
- `get_reputation("demo-agent")` returned 1: reputation was credited on the first acceptance and not credited again by the re-evaluation.
- Bybit `http_403` and OKX `http_429` were therefore observed from validator egress, not only from local probes.
- Not exercised on this instance: `attest_price` and `attest_price_for` (see the next section), and the 300 s clock-skew path (no quote was dropped for staleness or clock skew).

### Cross-contract attestation (2026-11-24)

The first instance could not deliver a callback: the runner hands an `Address`-typed argument over as a plain int, so `gl.get_contract_at(callback)` raised `TypeError: address expected`. The transaction `0x72f511f5cb33672b33423234fb633188e533352515f1e70e143e5a2388b40b65` is FINALIZED / ERROR and all five validators agreed on the same traceback. The fix converts the value to `Address` before the emit (`contracts/agent_judge.py`, `attest_price_for`).

The 2026-11-24 instance `0x621be84eB6B80BcDe099e2a9ddc9edF921bCF76E` (deploy tx `0xdc77270529ecf8edb00b041dc61120915e753c6f18319adb288b52b4fd2e588f`; superseded, do not call), callback contract `AttestationSink` at `0xcEE6DBAef43a63B75C5c669eec70DEfeF0F790EF`:

| Step | Transaction |
|------|-------------|
| `attest_price` | `0xcac0cdebd5cbe0504a3dd0fa5f4217f797e6dab6377eb225172e27abbd116ad8` (first instance) |
| `attest_price_for` | `0xe125db01b55319ae6283dd7aaed76e500370518ad50c705f4e8b48b487d53a0b` |

- `attest_price` returned `accepted` true: claimed 1786.7, reference 1770.52, `difference_bps` 91.39, 3 sources, bybit `http_403`, spread 17.17 bps.
- `attest_price_for` is FINALIZED / SUCCESS and emitted one internal message to the callback with `on: finalized`.
- `get_last` on the sink then returned `escrow_id` `escrow-1` and the attestation payload: `accepted` false (the claim 1786.7 was 502 bps from the live 1701.23), `sources_count` 3, bybit `http_403`, spread 15.69 bps. The cross-contract path is therefore proven end to end; the rejected verdict is the correct answer for that stale claim, not a failure.

### Pre-fix instances A and B (2026-11-25)

Instances A (`0x67f541b26964f4c59c011bF1A582dd174015Cb00`, live relayer) and B (`0x4E915d55b6380DF35a92433a2e46DB9E1C9F276e`, mock relayer) were deployed before `e562fef`, so they are **pre-fix** for the refund leg. A proved the forfeit path and the negative paths; B proved the dispute flip, but the refund branch then raised `AttributeError: module 'genlayer.gl' has no attribute 'ContractAt'` (tx `0x41a8ee43b7923ba8c62bc61cb4b0dc40538e790e10bc84ab4fe59c1cd6d39b84`, FINALIZED / ERROR, 4/4 agreeing validators, 3 rotations). No on-chain refund is proven by A or B.

Instance C (`0x7B5a6c6Ae35A856751541ed2883fE0431A71B4AD`, live relayer) was deployed after `e562fef` and proved the second half of the bug: `gl.get_contract_at` exists, but an IC→IC message cannot pay an EVM account, so the bond left the task state and never arrived. The real fix is `2670daf` (external EVM message), proven on D and running live on E — see section 7.

## Notes for the steward

The code-level and documentation items listed above were updated for v2. Deployment, one task cycle, the cross-contract attestation and the refund (on instance D) are now verified on chain (see "On-chain evidence" above); the clock-skew path is not. The production frontend runs at `https://agent-judge-v2.netlify.app` and creates tasks from live quotes. The relayer is a multi-source aggregator: Kraken, Bybit, OKX and Bitstamp are active, so the deployed Worker quotes four sources, and the contract enforces no source name — it requires the normalized pair, per-source freshness, at least two surviving sources and a spread within `max_spread_bps`. GitHub Actions provides the automated evidence (`pytest`, `relayer`, and a `frontend` job that only builds) and is green on the pushed `main`; the local runs are 68 Python tests, 51 relayer tests (re-run 2026-11-26) and 14 frontend tests, all passing. Freshness is judged per provider before the snapshot is compared, independently of the `fresh` flag, so forgeries such as `fresh=true + stale timestamp` and `age_ms=0 + stale timestamp` are dropped with a reason that carries the observed clock values.
