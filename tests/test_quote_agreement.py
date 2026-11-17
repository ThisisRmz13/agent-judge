"""Leader/validator agreement over a relayer read (the v2 multi-source design).

Main's version of this file drove the single-source prompt_comparative
principle. v2 compares an explicit run_nondet_unsafe validator instead, so the
same intent is expressed against the multi-source snapshot: legitimate quote
movement between the two reads must still agree, wide movement must be
rejected, and the relayer's own dropped-source list must not decide consensus.

The four tampered-quote cases carried over from main (stale timestamp, future
timestamp, a lying fresh flag, and age_ms=0 with a stale timestamp) are added in
Step 3 together with the freshness enforcement they exercise.
"""

from test_contract_behavior import (
    AGREEING,
    create_and_answer,
    expected_error,
    new_contract,
    scaled_quote,
    set_quote_pair,
    stored_verdict,
)


def test_validator_agreement_accepts_legitimate_quote_movement():
    set_quote_pair(scaled_quote(1.0), scaled_quote(1.003))  # ~30 bps apart
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    contract.evaluate(task_id, "ETH/USDC")

    assert stored_verdict(contract, task_id)["accepted"] is True


def test_validator_agreement_rejects_excessive_quote_movement():
    set_quote_pair(scaled_quote(1.0), scaled_quote(1.5))  # ~5000 bps apart
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    assert "validator disagreed" in expected_error(contract, task_id)


def test_validator_agreement_ignores_the_relayer_dropped_list():
    set_quote_pair(AGREEING, AGREEING, leader_dropped=[("cap", "timeout")])
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    contract.evaluate(task_id, "ETH/USDC")

    assert stored_verdict(contract, task_id)["accepted"] is True
