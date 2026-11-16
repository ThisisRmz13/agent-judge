from pathlib import Path



CONTRACT = Path(__file__).parents[1] / 'contracts' / 'agent_judge.py'

RELAYER = Path(__file__).parents[1] / 'relayer' / 'server.js'

PROVIDERS = Path(__file__).parents[1] / 'relayer' / 'providers.js'





def read_contract():

    return CONTRACT.read_text()





def test_required_public_api_and_real_relayer_config():

    src = read_contract()

    for name in ['create_task', 'submit_answer', 'evaluate', 'dispute', 'get_task', 'get_reputation']:

        assert f'def {name}(' in src

    assert 'relayer_url: str' in src

    assert 'agent-judge-relayer.example' not in src

    assert '.example' in src  # constructor rejects placeholder domains





def test_nondeterminism_is_isolated():

    src = read_contract()

    assert 'gl.nondet.web.request' in src

    assert 'gl.eq_principle.strict_eq' in src

    assert 'storage' not in src.split('def _quote_snapshot', 1)[1].split('def _evaluate', 1)[0]





def test_dispute_is_authorized_and_one_shot():

    src = read_contract()

    assert 'task_creator: TreeMap[str, Address]' in src

    assert 'gl.message.sender_address' in src

    assert 'only the task creator can dispute' in src

    assert 'task has already been disputed' in src

    assert 'dispute_count.get(task_id, u32(0)) != u32(0)' in src





def test_reputation_reconciles_after_verdict_change():

    src = read_contract()

    assert 'reputation_credited: TreeMap[str, bool]' in src

    assert 'old_accepted' in src

    assert 'old_accepted and not accepted' in src

    assert 'current - u32(1)' in src

    assert 'accepted and not old_accepted' in src





def test_live_relayer_has_real_upstream_adapters():

    src = RELAYER.read_text()

    providers = PROVIDERS.read_text()

    for url in [

        'api.coingecko.com/api/v3/simple/price',

        'api.kraken.com/0/public/Ticker',

        'api.coinbase.com/v2/prices',

        'api.coincap.io/v2/assets',

    ]:

        assert url in providers

    assert 'return json(res, 501' not in src

    assert 'price_x1e6: Math.round(price * 1e6)' in providers

    assert 'dropped' in providers

    assert 'liveQuote' in src


def test_multi_source_acceptance_rules_are_present():
    src = read_contract()
    assert 'max_spread_bps: u32' in src
    assert 'MIN_SOURCES = 2' in src
    assert 'outlier_limit_bps = 2 * int(tolerance_bps)' in src
    assert 'insufficient sources' in src
    assert 'insufficient agreeing sources' in src
    assert 'spread too wide' in src
    spread_lines = [
        line for line in src.splitlines() if line.strip().startswith('spread_bps =')
    ]
    assert spread_lines, 'spread computation is missing'
    assert 'agreeing' in spread_lines[0]


def test_snapshot_parses_multi_source_payload_without_clocks():
    src = read_contract()
    snapshot = src.split('def _quote_snapshot', 1)[1].split(
        'def _reference_from_snapshot', 1
    )[0]
    assert 'providers' in snapshot
    assert 'dropped_sources' in snapshot
    assert 'price_x1e6' in snapshot
    assert 'timestamp' not in snapshot
