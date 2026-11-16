import importlib.util
import json
import sys
import types
from pathlib import Path
from typing import get_origin


CONTRACT = Path(__file__).parents[1] / "contracts" / "agent_judge.py"


class _TreeMap(dict):
    pass


class _Address(str):
    pass


class _Response:
    def __init__(self, body):
        self.body = body.encode("utf-8")


class _Web:
    response = _Response(
        '{"pair":"ETH/USDC","price_x1e6":1906940000,"source":"binance-spot"}'
    )

    @staticmethod
    def request(url, method="GET"):
        return _Web.response


class _Nondet:
    web = _Web()


class _EqPrinciple:
    @staticmethod
    def strict_eq(fn):
        return fn()


class _Public:
    class _Write:
        def __call__(self, fn):
            return fn

    class _View:
        def __call__(self, fn):
            return fn

    write = _Write()
    view = _View()


class _Message:
    sender_address = _Address("creator")


class _VM:
    class UserError(Exception):
        pass


class _FakeRuntime:
    class Contract:
        pass

    TreeMap = _TreeMap
    Address = _Address
    u8 = staticmethod(int)
    u32 = staticmethod(int)
    u64 = staticmethod(int)

    public = _Public()
    message = _Message()
    vm = _VM()
    nondet = _Nondet()
    eq_principle = _EqPrinciple()


def _tree_map_fields(cls):
    annotations = {}
    for base in reversed(cls.__mro__):
        annotations.update(getattr(base, "__annotations__", {}) or {})
    return [
        name
        for name, hint in annotations.items()
        if get_origin(hint) is _TreeMap or hint is _TreeMap
    ]


def _install_tree_map_runtime(cls):
    """Mirror GenLayer, which auto-creates TreeMap-annotated attributes."""
    original_init = cls.__init__

    def __init__(self, *args, **kwargs):
        for name in _tree_map_fields(cls):
            setattr(self, name, _TreeMap())
        original_init(self, *args, **kwargs)

    cls.__init__ = __init__
    return cls


def load_contract():
    fake = types.ModuleType("genlayer")

    fake.gl = _FakeRuntime
    fake.TreeMap = _TreeMap
    fake.Address = _Address
    fake.u8 = int
    fake.u32 = int
    fake.u64 = int

    sys.modules["genlayer"] = fake

    spec = importlib.util.spec_from_file_location(
        "agent_judge_under_test",
        CONTRACT,
    )

    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    return _install_tree_map_runtime(module.AgentJudge)


RELAYER = "https://agent-judge-relayer-production.up.railway.app"


def test_scenario_accepted_answer_credits_reputation():
    AgentJudge = load_contract()

    _FakeRuntime.message.sender_address = _Address("creator")

    contract = AgentJudge(RELAYER)

    task_id = contract.create_task(
        "ETH price",
        "1906.94",
        100,
    )

    contract.submit_answer(
        task_id,
        "1906.94",
        "agent-a",
    )

    verdict = contract.evaluate(
        task_id,
        "ETH/USDC",
    )

    assert '"accepted": true' in verdict
    assert contract.get_reputation("agent-a") == 1


def test_scenario_wrong_answer_does_not_credit_reputation():
    AgentJudge = load_contract()

    _FakeRuntime.message.sender_address = _Address("creator")

    contract = AgentJudge(RELAYER)

    task_id = contract.create_task(
        "ETH price",
        "1906.94",
        100,
    )

    contract.submit_answer(
        task_id,
        "2500",
        "agent-b",
    )

    verdict = contract.evaluate(
        task_id,
        "ETH/USDC",
    )

    assert '"accepted": false' in verdict
    assert contract.get_reputation("agent-b") == 0


def test_scenario_dispute_requires_creator_and_is_one_shot():
    AgentJudge = load_contract()

    _FakeRuntime.message.sender_address = _Address("creator")

    contract = AgentJudge(RELAYER)

    task_id = contract.create_task(
        "ETH price",
        "1906.94",
        100,
    )

    contract.submit_answer(
        task_id,
        "1906.94",
        "agent-c",
    )

    contract.evaluate(
        task_id,
        "ETH/USDC",
    )

    _FakeRuntime.message.sender_address = _Address("attacker")

    try:
        contract.dispute(
            task_id,
            "ETH/USDC",
        )
        assert False, "unauthorized dispute must fail"

    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "only the task creator can dispute"

    _FakeRuntime.message.sender_address = _Address("creator")

    contract.dispute(
        task_id,
        "ETH/USDC",
    )

    try:
        contract.dispute(
            task_id,
            "ETH/USDC",
        )

        assert False, "duplicate dispute must fail"

    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "task has already been disputed"


def test_scenario_verdict_reversal_removes_prior_reputation_credit():
    AgentJudge = load_contract()

    _FakeRuntime.message.sender_address = _Address("creator")

    contract = AgentJudge(RELAYER)

    task_id = contract.create_task(
        "ETH price",
        "1906.94",
        100,
    )

    contract.submit_answer(
        task_id,
        "1906.94",
        "agent-d",
    )

    contract.evaluate(
        task_id,
        "ETH/USDC",
    )

    assert contract.get_reputation("agent-d") == 1

    _Web.response = _Response(
        '{"pair":"ETH/USDC","price_x1e6":2200000000,"source":"binance-spot"}'
    )

    contract.dispute(
        task_id,
        "ETH/USDC",
    )

    assert contract.get_reputation("agent-d") == 0

    stored = json.loads(contract.get_task(task_id))
    stored_verdict = json.loads(stored["verdict"])

    assert stored_verdict["accepted"] is False