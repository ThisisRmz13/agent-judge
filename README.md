# Agent Judge

A GenLayer Intelligent Contract that evaluates agent answers against an external market quote while keeping the final verdict and reputation logic on-chain.

## Live relayer

The relayer runs as a Netlify Function next to the frontend:

- Site: `https://agentjudge.netlify.app`
- Quote: `https://agentjudge.netlify.app/quote?pair=ETH/USDC&reference=1900`
- Health: `https://agentjudge.netlify.app/health`

`netlify.toml` maps `/quote` and `/health` to `netlify/functions/`, so the
frontend and the relayer deploy together. Deploy the contract with
`https://agentjudge.netlify.app` as the `relayer_url` constructor argument.

## Quality-bar mapping

**1. Real trust problem**

Agent outputs can be wrong or stale. The judge obtains an external market reference and makes the verdict reproducible through GenLayer consensus.

**2. Intelligent Contract**

The core evaluation path is implemented as a Python GenLayer Intelligent Contract using a custom `gl.vm.run_nondet_unsafe` leader/validator pair around the external quote fetch. No LLM sits in the numeric comparison.

**3. Live or authoritative data path**

The relayer provides the external quote boundary. Mock mode remains available for local development, while the deployed Netlify Function serves live quotes.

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

The local default mode is mock. The Netlify Function runs the live adapter (`QUOTE_MODE=live`, the deployed default).

## GenLayer Studio

Load `contracts/agent_judge.py` into Studio and deploy it with:

```text
AgentJudge("https://agentjudge.netlify.app")
```

Then exercise:

```text
create_task(prompt, reference_value, tolerance_bps)
submit_answer(task_id, answer_value, agent_label)
evaluate(task_id, pair)
dispute(task_id, pair)   # payable: send at least min_dispute_bond
get_task(task_id)
get_reputation(agent_label)
```

`dispute` is restricted: only the task creator can call it, the call must carry a
bond of at least `min_dispute_bond` (1 GEN by default), consecutive disputes on
the same task must wait out `dispute_cooldown_seconds` (60 by default), and a
task accepts at most `max_disputes_per_task` disputes (3 by default). A dispute
that flips the verdict refunds the bond; a dispute that does not is forfeited to
the contract.

Do not claim a successful live verdict until the Studio integration flow has actually been executed against the deployed relayer.

## Testing

```bash
python -m pytest tests -q
```

For full GenLayer validation, also run the current GenLayer linter and Studio-mode integration tests in an installed GenLayer environment.
