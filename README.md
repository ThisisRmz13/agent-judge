# Agent Judge

A GenLayer Intelligent Contract that scores an AI agent's answer against a **live market
price**, and stores the verdict, the bond and the reputation on-chain.

The question it answers: *did this agent report the right number?* An agent submits
`1645.45` for ETH/USDC; the contract fetches the price itself from four exchanges inside
a consensus round; the verdict is `ACCEPTED` or `REJECTED` within the task's tolerance,
and the agent's reputation moves with it. No LLM sits in the numeric comparison.

## What v2 does today

Four steps, four contract calls:

| Step | Call | What happens |
|------|------|--------------|
| 1 | `create_task(prompt, reference_value, tolerance_bps, pair)` | Stores the task and **binds the trading pair** to it |
| 2 | `submit_answer(task_id, answer_value, agent_label)` | An agent commits its answer |
| 3 | `evaluate(task_id)` | Fetches a multi-source quote, compares it, writes the verdict |
| 4 | `dispute(task_id)` — payable | The creator stakes a GEN bond to challenge the verdict |

Then `get_task(task_id)` and `get_reputation(agent_label)` read the result back.

**How the quote is agreed.** The relayer returns the median, the spread and every dropped
source. Each validator re-fetches independently and agrees only if the normalized pair
matches, the two medians are within `consensus_tolerance_bps` (50 by default) and both
sides reach the same accepted/rejected outcome. Provider clocks and the dropped-source
list are not compared. The tolerance check itself runs after consensus and is plain
deterministic code.

**Disputes cost something.** A dispute needs at least `min_dispute_bond` (1 GEN), waits
out `dispute_cooldown_seconds` (60 s) between attempts, and is capped at
`max_disputes_per_task` (3). A dispute that flips the verdict refunds the bond to the
creator as an external EVM message; a dispute that does not flip it forfeits the bond to
the contract. Only the task creator may dispute.

## Live deployment

| Piece | Where |
|-------|-------|
| Contract (v2, current) | Studionet `0xF09cB4747541eE06794EcADefa7de40f062e7C83` |
| Relayer | `https://agent-judge-v2.mr-aliramezani2.workers.dev` (`/health`, `/quote`) |
| Frontend | `https://agent-judge-v2.netlify.app` — built from `frontend/`, deployed by Netlify on every push to `main` (`netlify.toml`) |

The relayer runs `QUOTE_MODE=live` with Kraken, Bybit, OKX and Bitstamp
(`ENABLE_BITSTAMP="1"`), and needs no API key. The contract takes the relayer URL as a
constructor argument: `AgentJudge("https://agent-judge-v2.mr-aliramezani2.workers.dev")`.
The v1 contract stays untouched at `0xd34467e67057235Fa8732c99bE4dA9FD194ef24c`.

## What v2 added over v1

- **Task-bound pair** — `create_task` takes the pair and stores it; `evaluate` and
  `dispute` no longer accept one, so the pair cannot be switched between calls.
- **Payable, rate-limited disputes** — bond, cooldown and per-task cap replace the free
  one-shot dispute.
- **Multi-source consensus** — `run_nondet_unsafe` with a tolerance, replacing the
  byte-identical `strict_eq` fetch that live quotes could never satisfy.
- **Cross-contract attestation** — `attest_price` and `attest_price_for` let another
  contract (e.g. ProofCourt) settle on a price condition through an internal message.
- **A real frontend** — see below.

## The frontend

Plain Vite + vanilla JS (`frontend/src/`), no framework.

- **Automatic price.** It fetches `/quote` every 15 s and fills the reference and answer
  fields. Same-origin: Vite proxies `/quote` in development, `netlify.toml` proxies it in
  production, so a reviewer needs no `curl` and no extension. A value you type yourself
  is never overwritten.
- **Read-only first.** Reading (`get_task`, `get_reputation`, bond hints) works with no
  wallet. Connection is only required to send a transaction.
- **Fees handled.** Writes call `estimateTransactionFeesForWrite()` and pass the result
  as `fees`; `genlayer-js` is pinned to `2.2.0` because 1.x fails with
  `FeesDistributionMissing`.
- **Activity history.** Every transaction lands in a list with status, hash, a link to
  the explorer, expandable details and a copy button.

## Repository

```text
contracts/agent_judge.py      the Intelligent Contract
relayer/                      Cloudflare Worker + shared multi-source adapter
frontend/                     Vite app (src/, test/)
tests/                        contract and quote-agreement tests
docs/architecture.md          design, trust boundary, honest risks
docs/verification.md          what was proven, and how
netlify.toml                  frontend build + /quote proxy
```

## Run it locally

```bash
# contract tests
python -m pytest -q

# relayer
cd relayer && npm install && npm test

# frontend (proxies /quote to the live Worker)
cd frontend && npm install && npm run dev
```

Build the static site with `npm run build` in `frontend/`; the output is
`frontend/dist`.

## Verified on chain

- **Instance E (live, current):** create → submit → evaluate → read. Verdict `ACCEPTED`,
  live price 1645, difference 30.4 bps, 3 sources, bybit dropped `http_403`.
- **Instance D (mock, same code):** refund delivered as an external EVM message, forfeit
  three times, cooldown, dispute cap, low-bond rejection, double evaluate.
- **Instance C:** the refund message is stuck because it was deployed before the EVM
  refund fix; kept as evidence of that bug, not for use.

Tests: 68 contract tests, 51 relayer tests, 14 frontend tests, a green production build,
and the GenVM linter (3 checks, 12 public methods). GitHub Actions runs the same suites on
every push to `main` and is green on the current head. Details and transaction hashes are
in `docs/verification.md`.

## Known limits

- The refund is an asynchronous external message, not an atomic transfer. If the message
  fails, the bond is already zeroed in state while the wei stays in the contract: stuck,
  not double-spent.
- A forfeited bond stays in the contract by design; v2 forwards it nowhere.
- `CLOCK_SKEW_MS` is 300 s and has not been measured against real GenVM lag; no quote has
  been dropped for clock skew yet.
- The relayer is a trusted transport adapter. The contract verifies the quote's structure,
  freshness and spread, not the exchange's honesty.
- Bybit intermittently answers `http_403`, and the verdict proceeds on the remaining
  sources (minimum two).
- `attest_price_for` cannot be read synchronously: the answer arrives as an internal
  message on `finalized`.
