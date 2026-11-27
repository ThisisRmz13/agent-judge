import importlib.util
import json
import pytest
import sys
import types
from contextlib import contextmanager
from datetime import datetime as _datetime, timezone as _timezone
from pathlib import Path
from typing import get_origin


CONTRACT = Path(__file__).parents[1] / "contracts" / "agent_judge.py"

RELAYER = "https://agentjudge.netlify.app"

BOND = 10 ** 18
NOW = 1800000000
FIXED_MS = NOW * 1000

_LOADED = {}


class _TreeMap(dict):
    pass


class _Address(str):
    pass


class _Response:
    def __init__(self, body):
        self.body = body.encode("utf-8")


def _fresh_timestamp() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def quote_body(providers, dropped=(), timestamp=None):
    """Build the relayer's multi-source /quote payload.

    A provider is either (name, price) or a dict, so a test can tamper with one
    source's timestamp, reported age_ms or the relayer's fresh flag.
    """
    stamp = timestamp or _fresh_timestamp()
    entries = []
    for item in providers:
        if isinstance(item, dict):
            entry = {
                "name": item["name"],
                "price_x1e6": item["price"],
                "timestamp": item.get("timestamp", stamp),
            }
            if "age_ms" in item:
                entry["age_ms"] = item["age_ms"]
            if "fresh" in item:
                entry["fresh"] = item["fresh"]
            entries.append(entry)
        else:
            entries.append({
                "name": item[0],
                "price_x1e6": item[1],
                "timestamp": stamp,
            })
    prices = sorted(entry["price_x1e6"] for entry in entries)
    median = 0
    if prices:
        middle = len(prices) // 2
        if len(prices) % 2 == 1:
            median = prices[middle]
        else:
            median = (prices[middle - 1] + prices[middle]) // 2
    return json.dumps({
        "pair": "ETH/USDC",
        "reference": "1906.94",
        "mode": "live",
        "providers": entries,
        "median_price_x1e6": median,
        "spread_bps": 0,
        "sources_count": len(entries),
        "min_sources": 2,
        "sufficient": len(entries) >= 2,
        "dropped_sources": [{"name": name, "reason": reason} for name, reason in dropped],
    })


AGREEING = [
    ("coingecko", 1906940000),
    ("kraken", 1906940000),
    ("coinbase", 1906940000),
]

FLIPPED = [
    ("coingecko", 2200000000),
    ("kraken", 2200000000),
    ("coinbase", 2200000000),
]


class _Web:
    # A queued list models two independent reads: the leader's, then the
    # validator's. With one entry, both read the same response.
    responses = [_Response(quote_body(AGREEING))]

    @staticmethod
    def request(url, method="GET"):
        if len(_Web.responses) > 1:
            return _Web.responses.pop(0)
        return _Web.responses[0]


class _Nondet:
    web = _Web()


class _Return:
    def __init__(self, calldata):
        self.calldata = calldata


class _Public:
    class _Write:
        def __call__(self, fn):
            return fn

        @property
        def payable(self):
            return self.__call__

    class _View:
        def __call__(self, fn):
            return fn

    write = _Write()
    view = _View()


class _Message:
    sender_address = _Address("creator")
    value = 0


class _VM:
    class UserError(Exception):
        def __init__(self, message):
            super().__init__(message)
            self.message = message

    Return = _Return
    leader_override = None

    @staticmethod
    def run_nondet_unsafe(leader_fn, validator_fn):
        value = leader_fn()
        leaders_result = _Return(
            _VM.leader_override if _VM.leader_override is not None else value
        )
        if not validator_fn(leaders_result):
            raise _VM.UserError("validator disagreed")
        return value


class _EmitCall:
    def __init__(self, address, kwargs):
        self.address = address
        self.kwargs = kwargs

    def receive_attestation(self, escrow_id, attestation_json):
        _FakeRuntime.messages.append({
            "to": self.address,
            "on": self.kwargs.get("on"),
            "method": "receive_attestation",
            "escrow_id": escrow_id,
            "attestation": attestation_json,
        })


class _TransferProxy:
    def __init__(self, address):
        self.address = address

    def emit_transfer(self, *, value, on="finalized"):
        # Mirrors py-lib-genlayer-std: keyword-only value and a positive-value check.
        if int(value) <= 0:
            raise ValueError("value must be greater than 0 for emit_transfer")
        _FakeRuntime.transfers.append({"to": self.address, "value": int(value)})

    def emit(self, *, value=0, on="finalized"):
        return _EmitCall(self.address, {"value": value, "on": on})


class _EvmTransferProxy:
    def __init__(self, address):
        self.address = address

    def emit_transfer(self, **data):
        # Mirrors genlayer.py.evm: a value-only external send with no `on`.
        if "on" in data:
            raise TypeError("emit_transfer() got an unexpected keyword argument 'on'")
        value = int(data.get("value", 0))
        if value <= 0:
            raise ValueError("value must be greater than 0 for emit_transfer")
        _FakeRuntime.evm_transfers.append({"to": self.address, "value": value})


class _EvmNamespace:
    @staticmethod
    def contract_interface(declaration):
        # Mirrors @gl.evm.contract_interface: the decorator returns an address factory.
        return _EvmTransferProxy


class _FakeRuntime:
    class Contract:
        pass

    TreeMap = _TreeMap
    Address = _Address
    u8 = staticmethod(int)
    u32 = staticmethod(int)
    u64 = staticmethod(int)
    u256 = staticmethod(int)

    public = _Public()
    message = _Message()
    vm = _VM()
    nondet = _Nondet()
    evm = _EvmNamespace()

    transfers = []

    evm_transfers = []

    messages = []

    @staticmethod
    def get_contract_at(address):
        # Must match the real runner: only get_contract_at exists, no ContractAt.
        return _TransferProxy(address)


def load_contract():
    fake = types.ModuleType("genlayer")

    fake.gl = _FakeRuntime
    fake.TreeMap = _TreeMap
    fake.Address = _Address
    fake.u8 = int
    fake.u32 = int
    fake.u64 = int
    fake.u256 = int

    sys.modules["genlayer"] = fake

    spec = importlib.util.spec_from_file_location(
        "agent_judge_under_test",
        CONTRACT,
    )

    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    _LOADED["module"] = module
    return _install_tree_map_runtime(module.AgentJudge)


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


def set_quote(providers, dropped=()):
    _Web.responses = [_Response(quote_body(providers, dropped))]


def set_quote_pair(leader, validator, leader_dropped=(), validator_dropped=()):
    """Two independent reads: what the leader sees, then what the validator sees."""
    _Web.responses = [
        _Response(quote_body(leader, leader_dropped)),
        _Response(quote_body(validator, validator_dropped)),
    ]


def set_now(seconds):
    """Pin the contract's deterministic transaction clock."""
    _LOADED["module"]._now_seconds = lambda: seconds


class _Clock:
    """Stand-in for the module-level datetime: the n-th now() returns offsets[n]."""

    fromisoformat = staticmethod(_datetime.fromisoformat)

    def __init__(self, *offsets_ms):
        self.offsets = list(offsets_ms)
        self.reads = 0

    def now(self, tz=None):
        index = min(self.reads, len(self.offsets) - 1)
        self.reads += 1
        return _datetime.fromtimestamp(self.offsets[index] / 1000.0, _timezone.utc)


@contextmanager
def clock_reads(*offsets_ms):
    """Give the leader and the validator different clocks. Call after new_contract()."""
    module = _LOADED["module"]
    original = module.datetime
    module.datetime = _Clock(*offsets_ms)
    try:
        yield
    finally:
        module.datetime = original


def iso_at(ms):
    return _datetime.fromtimestamp(ms / 1000.0, _timezone.utc).isoformat().replace("+00:00", "Z")


def set_bond(value):
    _FakeRuntime.message.value = value
    _FakeRuntime.transfers = []
    _FakeRuntime.evm_transfers = []


def reset_messages():
    _FakeRuntime.messages = []


def new_contract(**overrides):
    AgentJudge = load_contract()
    _FakeRuntime.message.sender_address = _Address("creator")
    _VM.leader_override = None
    return AgentJudge(RELAYER, **overrides)


def create_and_answer(contract, answer, agent="agent-a", tolerance=100, pair="ETH/USDC"):
    task_id = contract.create_task("ETH price", "1906.94", tolerance, pair)
    contract.submit_answer(task_id, answer, agent)
    return task_id


def stored_verdict(contract, task_id):
    verdict = json.loads(contract.get_task(task_id))["verdict"]
    return verdict if isinstance(verdict, dict) else json.loads(verdict)


def expected_error(contract, task_id):
    try:
        contract.evaluate(task_id)
    except _FakeRuntime.vm.UserError as exc:
        return str(exc)
    return ""


def dispute_error(contract, task_id):
    try:
        contract.dispute(task_id)
    except _FakeRuntime.vm.UserError as exc:
        return str(exc)
    return ""


def test_scenario_accepted_answer_credits_reputation():
    set_quote(AGREEING)
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    verdict = contract.evaluate(task_id)

    assert '"accepted": true' in verdict
    assert contract.get_reputation("agent-a") == 1


def test_scenario_wrong_answer_does_not_credit_reputation():
    set_quote(AGREEING)
    contract = new_contract()
    task_id = create_and_answer(contract, "2500", "agent-b")

    verdict = contract.evaluate(task_id)

    assert '"accepted": false' in verdict
    assert contract.get_reputation("agent-b") == 0


def test_scenario_dispute_requires_creator_and_respects_cooldown():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94", "agent-c")

    contract.evaluate(task_id)

    _FakeRuntime.message.sender_address = _Address("attacker")

    try:
        contract.dispute(task_id)
        assert False, "unauthorized dispute must fail"

    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "only the task creator can dispute"

    _FakeRuntime.message.sender_address = _Address("creator")
    set_bond(BOND)

    contract.dispute(task_id)

    try:
        contract.dispute(task_id)

        assert False, "a second dispute inside the cooldown must fail"

    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "dispute cooldown has not elapsed"


def test_scenario_verdict_reversal_removes_prior_reputation_credit():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94", "agent-d")

    contract.evaluate(task_id)

    assert contract.get_reputation("agent-d") == 1

    set_quote(FLIPPED)
    set_bond(BOND)

    contract.dispute(task_id)

    assert contract.get_reputation("agent-d") == 0
    assert stored_verdict(contract, task_id)["accepted"] is False


def test_three_agreeing_sources_are_accepted_with_zero_spread():
    set_quote(AGREEING)
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    contract.evaluate(task_id)
    verdict = stored_verdict(contract, task_id)

    assert verdict["accepted"] is True
    assert verdict["sources_count"] == 3
    assert verdict["agreeing_count"] == 3
    assert verdict["spread_bps"] == 0
    assert verdict["median_price"] == 1906.94
    assert verdict["live_price"] == 1906.94
    assert verdict["max_spread_bps"] == 200
    assert verdict["dropped_sources"] == []


def test_single_source_is_rejected_as_insufficient():
    set_quote([("coingecko", 1906940000)])
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    assert expected_error(contract, task_id) == "insufficient sources"
    assert json.loads(contract.get_task(task_id))["verdict"] == "PENDING"


def test_outlier_is_dropped_before_spread_is_computed():
    set_quote([
        ("coingecko", 2400000000),
        ("kraken", 1906940000),
        ("coinbase", 1907000000),
    ])
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    contract.evaluate(task_id)
    verdict = stored_verdict(contract, task_id)

    # Raw min/max across all three sources would be ~2500 bps and would breach
    # the 200 bps cap; the spread must be measured on the agreeing set only.
    assert verdict["accepted"] is True
    assert verdict["sources_count"] == 3
    assert verdict["agreeing_count"] == 2
    assert verdict["spread_bps"] < 5
    assert verdict["median_price"] == 1907.0
    assert {"name": "coingecko", "reason": "outlier"} in verdict["dropped_sources"]


def test_wide_spread_is_rejected():
    set_quote([("kraken", 1900000000), ("coinbase", 1960000000)])
    contract = new_contract()
    task_id = create_and_answer(contract, "1900")

    assert expected_error(contract, task_id) == "spread too wide"


def test_stale_source_drop_leaves_insufficient_sources():
    set_quote([("coinbase", 1906940000)], dropped=[("coingecko", "stale")])
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    message = expected_error(contract, task_id)
    assert message.startswith("insufficient sources")
    assert "coingecko=stale" in message


def test_outlier_removal_leaving_one_source_is_rejected():
    set_quote([
        ("coingecko", 1900000000),
        ("kraken", 3000000000),
        ("coinbase", 3100000000),
    ])
    contract = new_contract()
    task_id = create_and_answer(contract, "3000")

    assert expected_error(contract, task_id) == "insufficient agreeing sources"


def test_answer_just_inside_and_just_outside_tolerance():
    set_quote(AGREEING)

    inside = new_contract()
    inside_id = create_and_answer(inside, "{:.6f}".format(1906.94 * 1.0099))
    inside.evaluate(inside_id)
    assert stored_verdict(inside, inside_id)["accepted"] is True

    outside = new_contract()
    outside_id = create_and_answer(outside, "{:.6f}".format(1906.94 * 1.0101))
    outside.evaluate(outside_id)
    assert stored_verdict(outside, outside_id)["accepted"] is False


def test_max_spread_bps_is_contract_state():
    set_quote([("kraken", 1900000000), ("coinbase", 1920000000)])

    default_contract = new_contract()
    default_id = create_and_answer(default_contract, "1910")
    default_contract.evaluate(default_id)
    assert stored_verdict(default_contract, default_id)["accepted"] is True
    assert stored_verdict(default_contract, default_id)["spread_bps"] > 100
    assert default_contract.get_max_spread_bps() == 200

    strict_contract = new_contract(max_spread_bps=50)
    strict_id = create_and_answer(strict_contract, "1910")
    assert expected_error(strict_contract, strict_id) == "spread too wide"
    assert strict_contract.get_max_spread_bps() == 50


def test_dispute_requires_a_minimum_bond():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    set_bond(0)

    assert dispute_error(contract, task_id) == "dispute bond is below the minimum"
    assert contract.get_min_dispute_bond() == BOND


def test_dispute_with_too_small_bond_is_rejected():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    set_bond(BOND - 1)

    assert dispute_error(contract, task_id) == "dispute bond is below the minimum"
    assert contract.get_forfeited_bonds() == 0
    assert _FakeRuntime.transfers == []
    assert _FakeRuntime.evm_transfers == []


def test_successful_dispute_refunds_the_bond():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    set_quote(FLIPPED)
    set_bond(BOND)

    contract.dispute(task_id)

    assert stored_verdict(contract, task_id)["accepted"] is False
    assert _FakeRuntime.evm_transfers == [{"to": _Address("creator"), "value": BOND}]
    assert _FakeRuntime.transfers == []
    assert json.loads(contract.get_task(task_id))["bond"] == 0
    assert contract.get_forfeited_bonds() == 0


def test_refund_emits_the_exact_bond_as_an_external_evm_message():
    """The creator is an EOA, so the refund must be an external (EVM) message.

    gl.get_contract_at(addr).emit_transfer builds an internal message, which only
    reaches another Intelligent Contract. On chain it stayed queued and the bond
    was never delivered (instance C, tx 0x9424ec5a). The EVM proxy has no `on`
    keyword and always finalizes. A non-round amount proves no wei is lost.
    """
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    bond = BOND + 12345
    set_quote(FLIPPED)
    set_bond(bond)

    contract.dispute(task_id)

    assert _FakeRuntime.evm_transfers == [{"to": _Address("creator"), "value": bond}]
    assert _FakeRuntime.transfers == []
    assert json.loads(contract.get_task(task_id))["bond"] == 0
    assert contract.get_forfeited_bonds() == 0


def test_failed_dispute_forfeits_the_bond():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    set_bond(BOND)

    contract.dispute(task_id)

    assert stored_verdict(contract, task_id)["accepted"] is True
    assert _FakeRuntime.transfers == []
    assert _FakeRuntime.evm_transfers == []
    assert json.loads(contract.get_task(task_id))["bond"] == BOND
    assert contract.get_forfeited_bonds() == BOND


def test_cooldown_blocks_a_second_dispute():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    set_bond(BOND)
    contract.dispute(task_id)

    set_now(NOW + 10)
    set_bond(BOND)

    assert dispute_error(contract, task_id) == "dispute cooldown has not elapsed"

    set_now(NOW + 61)
    set_bond(BOND)

    assert dispute_error(contract, task_id) == ""
    assert json.loads(contract.get_task(task_id))["disputes"] == 2


def test_max_disputes_per_task_is_enforced():
    set_quote(AGREEING)
    contract = new_contract(dispute_cooldown_seconds=0, max_disputes_per_task=2)
    set_now(NOW)
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    set_bond(BOND)
    contract.dispute(task_id)
    contract.dispute(task_id)

    assert json.loads(contract.get_task(task_id))["disputes"] == 2
    assert dispute_error(contract, task_id) == "dispute limit reached"


def test_task_bound_pair_is_used_for_evaluation():
    set_quote(AGREEING)
    contract = new_contract()
    set_now(NOW)
    # create_task with explicit pair "ETH/USDC"
    task_id = contract.create_task("ETH price", "1906.94", 100, "ETH/USDC")
    contract.submit_answer(task_id, "1906.94", "agent-a")
    # evaluate takes NO pair argument, uses task's bound pair
    contract.evaluate(task_id)
    task_data = json.loads(contract.get_task(task_id))
    # get_task returns verdict as parsed object (not double JSON encoded)
    assert isinstance(task_data["verdict"], dict)
    assert task_data["verdict"]["accepted"] is True
    inner_data = json.loads(task_data["data"])
    assert inner_data["pair"] == "ETHUSDC"

    # Task created with a different pair fails because relayer returned ETH/USDC
    btc_task = contract.create_task("BTC price", "60000", 100, "BTC/USDC")
    contract.submit_answer(btc_task, "60000", "agent-b")
    with pytest.raises(_FakeRuntime.vm.UserError, match="different trading pair"):
        contract.evaluate(btc_task)


def test_evaluate_and_dispute_have_no_pair_param():
    contract = new_contract()
    import inspect
    eval_sig = inspect.signature(contract.evaluate)
    dispute_sig = inspect.signature(contract.dispute)
    assert list(eval_sig.parameters.keys()) == ["task_id"]
    assert list(dispute_sig.parameters.keys()) == ["task_id"]

    task_id = contract.create_task("ETH price", "1906.94", 100, "ETH/USDC")
    contract.submit_answer(task_id, "1906.94", "agent-a")
    with pytest.raises(TypeError):
        contract.evaluate(task_id, "BTC/USDC")
    with pytest.raises(TypeError):
        contract.dispute(task_id, "BTC/USDC")


def test_public_method_signatures_are_exact():
    import inspect
    contract = new_contract()
    cls = type(contract)

    # Class method signatures
    assert list(inspect.signature(cls.evaluate).parameters.keys()) == ["self", "task_id"]
    assert list(inspect.signature(cls.dispute).parameters.keys()) == ["self", "task_id"]
    assert list(inspect.signature(cls.create_task).parameters.keys()) == [
        "self", "prompt", "reference_value", "tolerance_bps", "pair"
    ]
    assert "pair" in inspect.signature(cls.attest_price).parameters
    assert list(inspect.signature(cls.attest_price).parameters.keys()) == [
        "self", "pair", "claimed_value", "tolerance_bps"
    ]

    # Instance method signatures
    assert list(inspect.signature(contract.evaluate).parameters.keys()) == ["task_id"]
    assert list(inspect.signature(contract.dispute).parameters.keys()) == ["task_id"]
    assert list(inspect.signature(contract.create_task).parameters.keys()) == [
        "prompt", "reference_value", "tolerance_bps", "pair"
    ]
    assert "pair" in inspect.signature(contract.attest_price).parameters
    assert list(inspect.signature(contract.attest_price).parameters.keys()) == [
        "pair", "claimed_value", "tolerance_bps"
    ]


def test_get_task_returns_parsed_verdict_with_bond_fields():
    set_quote(AGREEING)
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")
    contract.evaluate(task_id)

    raw = contract.get_task(task_id)
    task = json.loads(raw)
    assert isinstance(task["verdict"], dict)
    assert not isinstance(task["verdict"], str)
    assert "bond" in task
    assert isinstance(task["bond"], int)
    assert "last_dispute_time" in task
    assert isinstance(task["last_dispute_time"], int)


def test_relayer_pair_mismatch_is_rejected():
    set_quote(AGREEING)
    contract = new_contract()
    task_id = contract.create_task("SOL price", "150.0", 100, "SOL/USDC")
    contract.submit_answer(task_id, "150.0", "agent-sol")

    with pytest.raises(_FakeRuntime.vm.UserError, match="relayer returned a different trading pair"):
        contract.evaluate(task_id)


def test_create_task_rejects_empty_or_invalid_pair():
    contract = new_contract()
    try:
        contract.create_task("ETH price", "1906.94", 100, "")
        assert False, "empty pair must fail"
    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "pair is required"

    try:
        contract.create_task("ETH price", "1906.94", 100, "   ")
        assert False, "blank pair must fail"
    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "pair is required"


def test_create_task_rejects_a_missing_pair():
    contract = new_contract()
    with pytest.raises(_FakeRuntime.vm.UserError, match="pair is required"):
        contract.create_task("ETH price", "1906.94", 100, None)


def test_attest_price_accepts_a_claim_within_tolerance():
    set_quote(AGREEING)
    contract = new_contract()

    result = json.loads(contract.attest_price("ETH/USDC", "1906.94", 100))

    assert result["accepted"] is True
    assert result["reference_price"] == 1906.94
    assert result["median_price"] == 1906.94
    assert result["sources_count"] == 3
    assert result["spread_bps"] == 0
    assert result["difference_bps"] == 0


def test_attest_price_rejects_a_claim_outside_tolerance():
    set_quote(AGREEING)
    contract = new_contract()

    result = json.loads(contract.attest_price("ETH/USDC", "2500", 100))

    assert result["accepted"] is False
    assert result["difference_bps"] > 100


def test_attest_price_requires_enough_sources():
    set_quote([("coingecko", 1906940000)])
    contract = new_contract()

    try:
        contract.attest_price("ETH/USDC", "1906.94", 100)
        assert False, "attestation needs at least two sources"
    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "insufficient sources"


def test_attest_price_reuses_spread_cap():
    set_quote([("kraken", 1900000000), ("coinbase", 1960000000)])
    contract = new_contract()

    try:
        contract.attest_price("ETH/USDC", "1900", 100)
        assert False, "a wide spread must block attestation"
    except _FakeRuntime.vm.UserError as exc:
        assert str(exc) == "spread too wide"


def test_attest_price_does_not_touch_tasks_or_reputation():
    set_quote(AGREEING)
    contract = new_contract()

    contract.attest_price("ETH/USDC", "1906.94", 100)

    task = json.loads(contract.get_task("task-0"))
    assert task["data"] == ""
    assert task["verdict"] == "PENDING"
    assert task["status"] == 0
    assert contract.get_reputation("agent-a") == 0


def test_attest_price_for_emits_the_attestation_to_the_callback():
    set_quote(AGREEING)
    contract = new_contract()
    reset_messages()

    result = json.loads(
        contract.attest_price_for(
            "ETH/USDC", "1906.94", 100, _Address("0xproofcourt"), "escrow-7"
        )
    )

    assert result["accepted"] is True
    assert len(_FakeRuntime.messages) == 1
    message = _FakeRuntime.messages[0]
    assert message["to"] == _Address("0xproofcourt")
    assert message["on"] == "finalized"
    assert message["method"] == "receive_attestation"
    assert message["escrow_id"] == "escrow-7"
    assert json.loads(message["attestation"])["accepted"] is True


def test_attest_price_for_emits_a_rejection_for_a_bad_claim():
    set_quote(AGREEING)
    contract = new_contract()
    reset_messages()

    contract.attest_price_for(
        "ETH/USDC", "2500", 100, _Address("0xproofcourt"), "escrow-8"
    )

    assert json.loads(_FakeRuntime.messages[0]["attestation"])["accepted"] is False


def test_attest_price_for_accepts_a_callback_that_arrives_as_an_int():
    # The runner hands an address-typed argument over as a plain int; the
    # emitted message must still target the same address.
    set_quote(AGREEING)
    contract = new_contract()
    reset_messages()

    callback = int("cee6dbaef43a63b75c5c669eec70defef0f790ef", 16)
    contract.attest_price_for("ETH/USDC", "1906.94", 100, callback, "escrow-9")

    assert _FakeRuntime.messages[0]["to"] == _Address(
        "0xcee6dbaef43a63b75c5c669eec70defef0f790ef"
    )


# --- Consensus (run_nondet_unsafe) -------------------------------------------
#
# The fake runtime reads the relayer twice per consensus round: once for the
# leader and once for the validator. set_quote_pair queues those two reads.

LEADER_PRICE = 1906940000


def scaled_quote(factor):
    price = int(LEADER_PRICE * factor)
    return [("coingecko", price), ("kraken", price), ("coinbase", price)]


def test_consensus_accepts_jitter_within_tolerance():
    set_quote_pair(scaled_quote(1.0), scaled_quote(1.003))  # ~30 bps apart
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    contract.evaluate(task_id)

    verdict = stored_verdict(contract, task_id)
    assert verdict["accepted"] is True
    assert verdict["live_price"] == 1906.94


def test_consensus_rejects_jitter_beyond_tolerance():
    set_quote_pair(scaled_quote(1.0), scaled_quote(1.006))  # ~60 bps apart
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    assert expected_error(contract, task_id) == "validator disagreed"
    assert json.loads(contract.get_task(task_id))["verdict"] == "PENDING"


def test_consensus_rejects_a_different_discrete_outcome():
    # 40 bps drift keeps the median check happy; the answer sits inside the
    # leader's 100 bps tolerance but outside the validator's.
    set_quote_pair(scaled_quote(1.0), scaled_quote(0.996))
    contract = new_contract()
    task_id = create_and_answer(contract, "1922.155856", tolerance=100)

    assert expected_error(contract, task_id) == "validator disagreed"


def test_consensus_ignores_dropped_sources_alone():
    set_quote_pair(AGREEING, AGREEING, leader_dropped=[("coingecko", "stale")])
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    contract.evaluate(task_id)

    verdict = stored_verdict(contract, task_id)
    assert verdict["accepted"] is True
    # The relayer's own reason is kept instead of being flattened, so a report
    # says why a source disappeared.
    assert {"name": "coingecko", "reason": "stale"} in verdict["dropped_sources"]


def test_consensus_rejects_a_malformed_leader_result():
    set_quote(AGREEING)
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")
    _VM.leader_override = "{not json"

    assert expected_error(contract, task_id) == "validator disagreed"


def test_consensus_tolerance_edge_at_n_bps_agrees():
    # drift is measured against the validator median, so a 50 bps widening
    # reads as 49.75 bps: inside the default 50 bps tolerance.
    set_quote_pair(scaled_quote(1.0), scaled_quote(1.005))
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    contract.evaluate(task_id)

    assert stored_verdict(contract, task_id)["accepted"] is True


def test_consensus_tolerance_edge_at_n_plus_one_bps_disagrees():
    set_quote_pair(scaled_quote(1.0), scaled_quote(1.0051))
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    assert expected_error(contract, task_id) == "validator disagreed"


def test_consensus_tolerance_is_contract_state_and_bounded():
    assert new_contract().get_consensus_tolerance_bps() == 50

    for bad in (0, 501):
        try:
            new_contract(consensus_tolerance_bps=bad)
            assert False, "out-of-range consensus tolerance must fail"
        except _FakeRuntime.vm.UserError as exc:
            assert str(exc) == "consensus_tolerance_bps must be between 1 and 500"


def test_consensus_rejects_different_rejection_reasons():
    # leader: one source -> "insufficient sources"; validator: wide spread ->
    # "spread too wide". Both snapshots are unusable, but not for the same
    # reason, so the validator must reject.
    set_quote_pair([("coingecko", 1906940000)], [("kraken", 1900000000), ("coinbase", 1960000000)])
    contract = new_contract()
    task_id = create_and_answer(contract, "1900")

    assert expected_error(contract, task_id) == "validator disagreed"


def test_consensus_agrees_when_both_reads_only_differ_in_clock_text():
    # Same real situation on both sides: both providers are 120 s stale. Only
    # the node clock differs, so the detail text in the dropped reasons differs.
    stale = [
        {"name": "kraken", "price": 1900000000, "timestamp": iso_at(FIXED_MS - 120_000)},
        {"name": "coinbase", "price": 1900000000, "timestamp": iso_at(FIXED_MS - 120_000)},
    ]
    set_quote_pair(stale, stale)
    contract = new_contract()
    task_id = create_and_answer(contract, "1900")

    with clock_reads(FIXED_MS, FIXED_MS + 7_000):
        message = expected_error(contract, task_id)

    assert message.startswith("insufficient sources")
    # The clock values must stay in the reported error for Step 8 measurement.
    assert "now_ms=" in message
    assert "timestamp_ms=" in message
    assert "age_ms=" in message


def test_consensus_agrees_when_provider_failures_differ_but_error_kind_matches():
    # The relayer is called twice, so one provider can time out for the leader
    # and come back stale for the validator. Both reads still end in the same
    # error kind, which is all the validator compares.
    set_quote_pair(
        [("kraken", 1906940000)],
        [("kraken", 1906940000)],
        leader_dropped=[("coinbase", "timeout")],
        validator_dropped=[("coinbase", "stale")],
    )
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    assert expected_error(contract, task_id).startswith("insufficient sources")


def test_consensus_disagrees_when_only_one_read_is_usable():
    # A broken read must never be able to accept a verdict on its own.
    set_quote_pair([("kraken", 1906940000)], AGREEING)
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    assert expected_error(contract, task_id) == "validator disagreed"


def test_a_duplicate_provider_name_does_not_count_twice():
    # The same source under a different spelling must not satisfy the rule that
    # two independent sources are required.
    set_quote_pair(
        [("kraken", 1906940000), (" KRAKEN ", 1906940000)],
        [("kraken", 1906940000), (" KRAKEN ", 1906940000)],
    )
    contract = new_contract()
    task_id = create_and_answer(contract, "1906.94")

    message = expected_error(contract, task_id)

    assert message.startswith("insufficient sources")
    assert "duplicate_source" in message


def test_unusable_error_kind_maps_every_real_reference_error():
    # The mapping is checked against messages the contract actually produces,
    # never against hand-typed strings.
    contract = new_contract()

    def message(snapshot, tolerance=100):
        try:
            contract._reference_from_snapshot(json.dumps(snapshot), tolerance)
        except _FakeRuntime.vm.UserError as exc:
            return str(exc)
        raise AssertionError("expected a UserError")

    cases = [
        ({"providers": [], "dropped": []}, "insufficient sources"),
        (
            {"providers": [["kraken", 1906940000]],
             "dropped": [{"name": "coingecko", "reason": "stale now_ms=1 timestamp_ms=2 age_ms=3"}]},
            "insufficient sources",
        ),
        (
            {"providers": [["kraken", 0], ["coinbase", 0]], "dropped": []},
            "relayer returned an invalid price",
        ),
        (
            {"providers": [["coingecko", 1900000000], ["kraken", 3000000000], ["coinbase", 3100000000]],
             "dropped": []},
            "insufficient agreeing sources",
        ),
        (
            {"providers": [["kraken", 1900000000], ["coinbase", 1960000000]], "dropped": []},
            "spread too wide",
        ),
    ]

    kind = _LOADED["module"]._unusable_error_kind
    generated = []
    for snapshot, expected in cases:
        raw = message(snapshot)
        generated.append(raw)
        assert kind(raw) == expected, (raw, kind(raw))

    # At least one generated message really carries the clock tail, so this test
    # is not passing on messages that never had node-dependent text.
    assert any("now_ms=" in raw for raw in generated)
    # Unlisted errors compare as full text: a new kind can disagree, never
    # falsely agree.
    assert kind("some new error 42") == "some new error 42"
