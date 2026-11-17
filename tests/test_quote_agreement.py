"""Leader/validator agreement over a relayer read (the v2 multi-source design).

Main's version of this file drove the single-source prompt_comparative
principle. v2 compares an explicit run_nondet_unsafe validator instead, so the
same intent is expressed against the multi-source snapshot: legitimate quote
movement between the two reads must still agree, wide movement must be
rejected, and the relayer's own dropped-source list must not decide consensus.

The four tampered-quote cases carried over from main (stale timestamp, future
timestamp, a lying fresh flag, and age_ms=0 with a stale timestamp) live at the
end of this file: the contract judges every provider timestamp on its own clock,
drops the sources it cannot trust, and reports the clock values it observed.
"""

from datetime import datetime, timedelta, timezone

from test_contract_behavior import (
    AGREEING,
    create_and_answer,
    expected_error,
    new_contract,
    scaled_quote,
    set_quote,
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


def _iso(offset_seconds):
    moment = datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)
    return moment.isoformat().replace("+00:00", "Z")


def _verdict(providers, dropped=()):
    set_quote(providers, dropped)
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id, "ETH/USDC")
    return stored_verdict(contract, task_id)


def _reason(verdict, name):
    for entry in verdict["dropped_sources"]:
        if entry["name"] == name:
            return entry["reason"]
    return ""


def _with_coinbase(entry):
    return [("coingecko", 1906940000), ("kraken", 1906940000), entry]


def test_a_stale_timestamp_is_dropped_with_the_clock_values():
    verdict = _verdict(
        _with_coinbase({"name": "coinbase", "price": 1906940000, "timestamp": _iso(-120)})
    )

    assert verdict["accepted"] is True
    assert verdict["sources_count"] == 2
    reason = _reason(verdict, "coinbase")
    assert reason.startswith("stale")
    assert "now_ms=" in reason
    assert "timestamp_ms=" in reason


def test_a_future_timestamp_is_dropped():
    verdict = _verdict(
        _with_coinbase({"name": "coinbase", "price": 1906940000, "timestamp": _iso(600)})
    )

    assert _reason(verdict, "coinbase").startswith("timestamp_in_future")
    assert verdict["sources_count"] == 2


def test_a_lying_fresh_flag_cannot_rescue_a_stale_quote():
    verdict = _verdict(
        _with_coinbase({
            "name": "coinbase",
            "price": 1906940000,
            "timestamp": _iso(-120),
            "fresh": True,
        })
    )

    assert _reason(verdict, "coinbase").startswith("stale")


def test_age_ms_zero_cannot_hide_a_stale_timestamp():
    verdict = _verdict(
        _with_coinbase({
            "name": "coinbase",
            "price": 1906940000,
            "timestamp": _iso(-120),
            "age_ms": 0,
        })
    )

    reason = _reason(verdict, "coinbase")
    assert reason.startswith("stale")
    assert "age_ms=" in reason


def test_a_relayer_marked_stale_source_is_dropped():
    verdict = _verdict(
        _with_coinbase({"name": "coinbase", "price": 1906940000, "fresh": False})
    )

    assert _reason(verdict, "coinbase") == "relayer_marked_stale"


def test_an_unparseable_timestamp_is_dropped():
    verdict = _verdict(
        _with_coinbase({
            "name": "coinbase",
            "price": 1906940000,
            "timestamp": "not-a-timestamp",
        })
    )

    assert _reason(verdict, "coinbase").startswith("invalid timestamp")


def test_dropping_too_many_sources_fails_with_the_reasons():
    set_quote([
        ("coingecko", 1906940000),
        {"name": "kraken", "price": 1906940000, "timestamp": _iso(-120)},
        {"name": "coinbase", "price": 1906940000, "timestamp": _iso(-240)},
    ])
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    message = expected_error(contract, task_id)
    assert message.startswith("insufficient sources")
    assert "kraken=stale" in message
    assert "coinbase=stale" in message
