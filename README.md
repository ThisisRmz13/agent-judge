# Agent Judge

A GenLayer Intelligent Contract that evaluates agent answers against an external market quote while keeping the final verdict and reputation logic on-chain.

## What's new in v2

> [!NOTE]
> v2 is deployed on Studionet at `0x621be84eB6B80BcDe099e2a9ddc9edF921bCF76E` (deploy tx `0xdc77270529ecf8edb00b041dc61120915e753c6f18319adb288b52b4fd2e588f`, FINALIZED, MAJORITY_AGREE). **Use this address for every call.** The first v2 instance `0x89DCbB5c0EbD1997C0C7FEF33Fb0C2bA12217bA2` is kept only as the record of the 2026-11-23 task cycle: its deployed bytecode predates the fix, so `attest_price_for` there still fails with `TypeError: address expected`. The frontend default and the interaction instructions below target the current address. The v1 contract remains at `0xd34467e67057235Fa8732c99bE4dA9FD194ef24c`.

- **Task-bound trading pair**: `create_task` now accepts and permanently binds the trading pair into the task state, removing pair-switching attack surfaces.
- **Simplified `evaluate` & `dispute` interface**: `evaluate(task_id)` and `dispute(task_id)` no longer accept a `pair` parameter and read directly from task storage.
- **Payable disputes with GEN bond**: Calling `dispute` requires a minimum GEN bond (`min_dispute_bond`), enforces a cooldown window between attempts (`dispute_cooldown_seconds`), and caps attempts per task (`max_disputes_per_task`).
- **Multi-source quote validation**: Relayer queries four exchanges — Kraken, Bybit, OKX and Bitstamp (`ENABLE_BITSTAMP="1"` in `relayer/wrangler.toml`; without the flag the active set is Kraken, Bybit and OKX) — returning median and spread. Contract enforces per-source clock freshness and spread limits.
- **Cross-contract price attestation**: Added `attest_price` and `attest_price_for` for asynchronous callbacks into external contracts such as ProofCourt.

## Relayer

The relayer is a multi-source Cloudflare Worker (`relayer/worker.js`, deployed
as `agent-judge-v2` so the live v1 Worker named `agent-judge` is never
overwritten):

- `GET /health` reports the mode, the minimum source count and the provider order.
  The active sources are Kraken, Bybit, OKX and Bitstamp; Bitstamp is enabled by
  `ENABLE_BITSTAMP="1"` in `relayer/wrangler.toml`, and without that flag the set
  falls back to Kraken, Bybit and OKX. Every drop keeps its
  reason in `dropped_sources`.
- Caching is best effort only: the in-isolate Map is not visible on
  `*.workers.dev`, so two calls can both hit the exchanges. Provider `timestamp`
  and `age_ms` are always the exchange's own values, never refreshed by the Worker.
- `GET /quote?pair=ETH/USDC&reference=1900` returns the per-source prices, the
  median, the spread and every dropped source with its reason.

Netlify now builds and serves the frontend only; `netlify.toml` no longer
defines functions or `/quote` and `/health` redirects. The Worker URL is a required
argument to the contract constructor (`AgentJudge("https://agent-judge-v2.mr-aliramezani2.workers.dev")`);
the contract has no default `relayer_url`.

## Quality-bar mapping

**1. Real trust problem**

Agent outputs can be wrong or stale. The judge obtains an external market reference and makes the verdict reproducible through GenLayer consensus.

**2. Intelligent Contract**

The core evaluation path is implemented as a Python GenLayer Intelligent Contract using a custom `gl.vm.run_nondet_unsafe` leader/validator pair around the external quote fetch. No LLM sits in the numeric comparison.

**3. Live or authoritative data path**

The relayer provides the external quote boundary. Mock mode remains available for local development, while the deployed Cloudflare Worker serves live quotes.

**4. Consensus-aware design**

Each validator independently re-fetches the quote and compares only normalized structure: the same pair, both medians within `consensus_tolerance_bps` (50 by default), and the same accepted/rejected outcome. Provider clocks and the relayer's dropped-source list are excluded from the comparison. The tolerance comparison is deterministic and happens after consensus.

**5. Working app path**

`frontend/index.html` provides the interaction surface. The contract API is explicit and ready to connect to GenLayerJS. The relayer exposes `/health` and `/quote` for the external-data boundary.

**6. Risk disclosure**

Known limitations, provider dependence, relayer trust boundary, tolerance assumptions, reputation scope, and disputes are documented in `docs/architecture.md`.

**7. Demonstrable testing**

Static contract checks are included. Before submission, run them and execute a Studio integration flow for deployment, `create_task`, `submit_answer`, `evaluate`, `dispute`, and `get_task`.

**8. Continued-use path**

Reputation is persisted on-chain and exposed through `get_reputation`, while the architecture defines a path toward marketplace ranking and multi-source quote validation.

## Repository

```text
contracts/agent_judge.py
relayer/server.js
relayer/.env.example
frontend/index.html
tests/test_contract_static.py
docs/architecture.md
```

## Run the relayer locally

```bash
cd relayer
npm install
npm start
```

The local default mode is mock. The deployed Worker runs the live adapter (`QUOTE_MODE=live` in `relayer/wrangler.toml`).

## GenLayer Studio

Load `contracts/agent_judge.py` into Studio and deploy it with:

```text
AgentJudge("<worker-url>")   # the deployed agent-judge-v2 Worker URL
```

Then exercise:

```text
create_task(prompt, reference_value, tolerance_bps, pair)
submit_answer(task_id, answer_value, agent_label)
evaluate(task_id)
dispute(task_id)   # payable: send at least min_dispute_bond
get_task(task_id)
get_reputation(agent_label)
```

`dispute` is restricted: only the task creator can call it, the call must carry a
bond of at least `min_dispute_bond` (1 GEN by default), consecutive disputes on
the same task must wait out `dispute_cooldown_seconds` (60 by default), and a
task accepts at most `max_disputes_per_task` disputes (3 by default). A dispute
that flips the verdict refunds the bond; a dispute that does not is forfeited to
the contract.

**Clock skew is not measured.** A quote whose timestamp is more than
`CLOCK_SKEW_MS` (300,000 ms) ahead of the node clock is dropped as
`timestamp_in_future`. 300 s comes from `af5adcb`; the actual GenVM lag has not
been measured and the value has not been validated on-chain.
`docs/fix_status_report.md` records `CLOCK_SKEW_MS = 5_000` (5 s), which was only
the previous value of this constant; that discrepancy is unresolved, and no quote
has been dropped for clock skew yet.

Do not claim a successful live verdict until the Studio integration flow has actually been executed against the deployed relayer.

## Testing

```bash
python -m pytest tests -q
```

For full GenLayer validation, also run the current GenLayer linter and Studio-mode integration tests in an installed GenLayer environment.
