# Agent Judge architecture

## What the MVP proves

Agent Judge is a GenLayer Intelligent Contract that evaluates an agent's submitted numeric answer against a freshly fetched market quote. The contract owns task state, verdicts, reputation, and dispute history. External market data is the non-deterministic input.

The current trust boundary is:

```text
Agent
  -> Intelligent Contract (AgentJudge)
       leader_fn:    fetch /quote, judge freshness per provider, normalize
       validator_fn: own fetch, pair check, median drift, same outcome
     both run inside gl.vm.run_nondet_unsafe
  -> Cloudflare Worker (agent-judge-v2, relayer/worker.js) /quote
       Kraken, Bybit, OKX, Bitstamp -> per-provider price + timestamp, plus dropped sources
  -> median, outlier removal and spread computed from the agreed snapshot
```

The relayer is a transport and validation adapter. It does not decide whether an answer passes, does not write contract state, and does not award reputation.

## Consensus design

Each validator independently executes the external quote request, and the two reads are compared by a custom validator passed to `gl.vm.run_nondet_unsafe(leader_fn, validator_fn)` in `_quote_snapshot` (`contracts/agent_judge.py`). Neither `gl.eq_principle.strict_eq` nor `gl.eq_principle.prompt_comparative` is used.

The compared snapshot contains only the normalized trading pair, the provider list as sorted `[name, price_x1e6]` pairs, and the relayer's dropped list as `{name, reason}` entries. Prices are integers in 1e-6 units. Provider timestamps and `age_ms` are not part of the snapshot, and there is no source or reference field.

The validator accepts the leader snapshot only if the normalized pair matches, both snapshots produce a usable reference, the two medians differ by at most `consensus_tolerance_bps` (state field, default 50, range 1–500), and both sides reach the same accepted/rejected outcome. Freshness is judged per provider on each node's own clock by `_quote_timestamp_verdict` before the provider list is compared, so a provider outside its freshness window is dropped instead of making honest validators disagree. When both snapshots are unusable, the validator compares only the error kind — a stable key drawn from `UNUSABLE_ERROR_KINDS` (`contracts/agent_judge.py:27`) through `_unusable_error_kind` (`:35`), never the full `UserError` text. Provider names, per-provider reasons and the observed `now_ms`/`timestamp_ms`/`age_ms` stay in the final error message the caller sees, but they never decide agreement. A new `UserError` raised in `_reference_from_snapshot` must be added to `UNUSABLE_ERROR_KINDS`; until then it is compared by full text, which is fail-closed: it can cause disagreement between honest nodes, never a false agreement.

Provider names are deduplicated inside `_fetch_snapshot` after `strip().lower()` (`contracts/agent_judge.py:223`). The first occurrence is kept and every later spelling is dropped with reason `duplicate_source`, regardless of freshness — so a stale first entry followed by a fresh duplicate of the same source loses both. This stops one provider name from satisfying the "at least two independent sources" rule on its own.

After consensus returns, the contract deterministically compares the submitted answer with the agreed live price using the task's `tolerance_bps`.

## Exchange adapters (Kraken, Bybit, OKX, Bitstamp)

The Worker calls the public Kraken, Bybit, OKX and Bitstamp ticker endpoints; none of them needs an API key or a secret binding. `PROVIDER_ORDER` (`relayer/providers.js:56`) lists all four and is what `mockQuote` and `/health` report, but Bitstamp is added to the live fetch list by `providerDefinitions` only when `ENABLE_BITSTAMP === "1"` (`relayer/providers.js:213`). The repo's `relayer/wrangler.toml` sets that flag, so the deployed Worker fetches all four; without it the live set is Kraken, Bybit and OKX. Kraken is not the only source.

For a requested pair such as `ETHUSDC`, the adapter normalizes it and requests that pair directly. The response keeps the requested pair as the contract-facing identifier and labels the source `kraken`.

The Kraken ticker payload carries no trade timestamp, and the adapter ignores the HTTP `Date` header: it stamps the quote with its own fetch time (`receivedAt`, `relayer/providers.js:156`) and derives `age_ms = receivedAt - timestamp_ms` (`:365`).

The Node relayer in `relayer/server.js` mirrors this behavior for local development and tests. It is deliberately dependency-injected so tests can use a local fake upstream without a real Kraken request.

## Freshness and integrity checks

The contract rejects:

- missing required quote fields
- returned pair mismatches
- source mismatches
- reference mismatches
- `fresh: false`
- negative or excessive quote age
- non-positive or future timestamps
- non-positive prices

The relayer also rejects stale upstream data before returning a quote.

## Reputation and disputes

`get_reputation` stores a per-agent successful evaluation count on-chain. A completed task can be disputed only by its creator. A dispute triggers a fresh evaluation. If the new verdict reverses an earlier accepted result, the previous reputation credit is reconciled.

In v2, disputes require a GEN bond (`min_dispute_bond`, default 1 GEN), respect a cooldown window between attempts (`dispute_cooldown_seconds`, default 60 s), and enforce a per-task attempt limit (`max_disputes_per_task`, default 3). A dispute that reverses the verdict refunds the bond via `emit_transfer`; otherwise, the bond remains forfeited to the contract.

## Resolved in v2

- **Pair bound to task at `create_task`**: The trading pair is supplied at task creation (`create_task(prompt, reference_value, tolerance_bps, pair)`) and bound immutably into task storage (`task_data`), preventing pair manipulation during evaluation.
- **`evaluate(task_id)` and `dispute(task_id)` take no pair**: Both methods retrieve the trading pair directly from the task's state, removing the redundant and spoofable `pair` parameter from caller inputs.
- **Multi-source verdict view**: The relayer fetches multi-source quotes (Kraken, Bybit, OKX, Bitstamp) and computes median and spread; the contract validates freshness per source on the node's local clock, drops outliers, checks spread against `max_spread_bps`, and stores the full structured verdict.
- **Payable dispute with GEN bond**: `dispute(task_id)` is `@gl.public.write.payable`. A dispute requires a minimum GEN bond (`min_dispute_bond`, default 1 GEN), respects `dispute_cooldown_seconds` (60 s), and is capped at `max_disputes_per_task` (3). If a dispute flips the verdict, the bond is refunded via `emit_transfer`; otherwise, the bond is forfeited to the contract (`forfeited_bonds`).
- **Enriched `get_task`**: `get_task(task_id)` returns a JSON string where `verdict` is parsed as a JSON object (rather than double-encoded JSON string), and includes `bond` (int) and `last_dispute_time` (int) alongside `disputes` count.

## Honest risks / known limits

1. **Trust assumption (relayer as aggregator)**: The contract does not allowlist individual source names on-chain; the relayer is trusted as an aggregator. The contract enforces the overall trading pair match, per-source freshness/timestamp rules, and parseable prices, but does not verify whether exchange names match an on-chain allowlist.
2. **Clock skew discrepancy**: `docs/fix_status_report.md` records `CLOCK_SKEW_MS = 5_000` (5 s), whereas the contract code has `CLOCK_SKEW_MS = 300_000` (5 min, inherited from `origin/main`). This discrepancy is unresolved and the 300 s value has **not** been validated on-chain. It comes from `af5adcb`, not a measured requirement; the actual GenVM lag has not been measured. Quotes up to 300 s in the future relative to the node's local clock are accepted.
3. **Runner version & GenVM v0.4 migration**: The Depends header specifies an older runner (`# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }`). `genvm-linter` reports a newer runner available (`1zr6nqk597d97kg0dyxg0shhrykx5v02zjgnyrajapy4wlqvfvwh`). GenLayer announced GenVM v0.3 removal in studio-next in favor of v0.4. Because the contract has no `__receive__` or `salt_nonce`, migration is expected to be small (runner hash), but nothing has been migrated or tested on v0.4.
4. **Custom validator is the trust surface**: consensus runs through `gl.vm.run_nondet_unsafe` with validator logic written in this repository (`_quote_snapshot`, introduced in `b580f8b`), so agreement is only as sound as that code — unlike a built-in equivalence principle. The recorded reason for leaving `strict_eq` is that live provider prices are never byte-identical across two fetches (`docs/v2-notes.md`); there is no recorded reason for choosing `run_nondet_unsafe` over `prompt_comparative`.
5. **Kind-only comparison on the unusable path**: the compared key is deliberately stricter than "both snapshots unusable". A leader reporting `insufficient sources` and a validator reporting `insufficient agreeing sources` disagree, because the error kinds differ. This can reject some honest readings in exchange for never letting two nodes agree on a different diagnosis, and it makes `UNUSABLE_ERROR_KINDS` a maintenance point for every new `UserError` in `_reference_from_snapshot`.
6. **Provider observability (live Worker, 2026-11-23, 3 samples)**:
   - Kraken `age_ms` is always 0: the adapter uses fetch time as the timestamp (`relayer/providers.js:156`), so `age_ms = receivedAt − timestamp_ms = 0` by construction.
   - Bitstamp `timestamp` advances to the current second on each call (`:19.000`, `:30.000`, `:52.000` in 3 consecutive reads), suggesting it records HTTP response time, not last-trade time. This is unconfirmed (3 samples only); treat Bitstamp freshness as a best-effort proxy.
   - Bybit returned HTTP 403 in all 3 calls on 2026-11-22; answered normally in all 3 calls on 2026-11-23. Cause unknown — may be transient.
   - Each `evaluate` call makes two independent relayer reads (leader and validator); outlier removal (`_reference_from_snapshot`, `contracts/agent_judge.py:351–359`) drops any source more than twice the task `tolerance_bps` from the median, which limits the effect of one stale source but does not eliminate the risk if two sources are stale simultaneously.
   - Nothing above is verified on-chain.

## Known limitations and future hardening

### Provider availability risk

Four sources are configured (Kraken, Bybit, OKX, Bitstamp); without `ENABLE_BITSTAMP="1"` only three are active. One exchange failing no longer loses the whole evaluation: the contract needs at least two surviving sources (`MIN_SOURCES`) and reports the rest with their drop reason. Losing two of the three active sources (or three of four when Bitstamp is enabled) still fails with `insufficient sources`.

Two providers were removed during the provider change. CoinGecko is recorded in `relayer/providers.js:39` and commit `75d20b4` as answering `403` from Worker egress; working notes also say it needs an explicit User-Agent and was never retested from Worker egress, but neither point is recorded in the repository. The Binance removal (`5068f51`) has no recorded reason anywhere in the repository. Both are reported during the provider change and not re-verified for v2.

### Pair semantics

The adapter passes the requested pair through to Kraken, so `ETHUSDC` is the real `ETHUSDC` market. The relayer only accepts pairs ending in `USDC`, `USDT`, or `USD` and rejects anything else with `400`.

### Multi-source validation

Cross-source agreement runs in the non-deterministic evaluation flow today: `_reference_from_snapshot` requires at least two surviving sources, removes sources further than twice the task tolerance from the median, and rejects a spread above `max_spread_bps`.

### Frontend

The repository includes a small browser UI in `frontend/` that talks to the deployed Intelligent Contract on Studionet through a wallet. It creates tasks, submits answers, triggers evaluation, and reads task and reputation state. It does not call the relayer directly; only the contract performs the relayer request inside its non-deterministic evaluation path. It is an operational demo surface, not a replacement for GenLayer Studio.

## Workflow

1. A user creates a task with a prompt, reference value, tolerance, and pair.
2. An agent submits an answer.
3. Validators independently obtain the external quote inside the comparative Equivalence Principle boundary.
4. Consensus returns a normalized quote.
5. The contract compares the answer with the agreed quote.
6. A passing answer increments the agent's reputation.
7. The task creator may dispute once, causing a fresh evaluation.

## Submission boundary

The repository contains deterministic local relayer tests. The live Cloudflare Worker needs no credentials and should be the relayer URL used by the deployed contract.
