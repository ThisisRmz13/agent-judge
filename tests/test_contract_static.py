from pathlib import Path

CONTRACT = Path(__file__).parents[1] / 'contracts' / 'agent_judge.py'
RELAYER = Path(__file__).parents[1] / 'relayer' / 'server.js'
PROVIDERS = Path(__file__).parents[1] / 'relayer' / 'providers.js'


def read_contract():
    return CONTRACT.read_text()


def test_required_public_api_and_real_relayer_config():
    src = read_contract()
    for name in ['create_task', 'submit_answer', 'evaluate', 'dispute', 'attest_price', 'get_task', 'get_reputation']:
        assert f'def {name}(' in src
    assert 'relayer_url: str' in src
    assert 'agent-judge-relayer.example' not in src
    assert '.example' in src  # constructor rejects placeholder domains


def test_nondeterminism_is_isolated():
    src = read_contract()
    assert 'gl.nondet.web.request' in src
    assert 'gl.vm.run_nondet_unsafe' in src
    assert 'gl.eq_principle' not in src
    assert 'gl.vm.Return' in src
    assert 'storage' not in src.split('def _quote_snapshot', 1)[1].split('def _evaluate', 1)[0]


def test_consensus_tolerance_is_a_bounded_state_field():
    src = read_contract()
    assert 'DEFAULT_CONSENSUS_TOLERANCE_BPS = 50' in src
    assert 'consensus_tolerance_bps: u32' in src
    assert 'consensus_tolerance_bps must be between 1 and 500' in src
    assert 'get_consensus_tolerance_bps' in src


def test_dispute_is_authorized_bonded_and_limited():
    src = read_contract()
    assert 'task_creator: TreeMap[str, Address]' in src
    assert 'gl.message.sender_address' in src
    assert 'only the task creator can dispute' in src
    assert '@gl.public.write.payable' in src
    assert 'gl.message.value' in src
    assert 'min_dispute_bond: u256' in src
    assert 'dispute_bonds: TreeMap[str, u256]' in src
    assert 'last_dispute_time: TreeMap[str, u64]' in src
    assert 'max_disputes_per_task' in src
    assert 'dispute bond is below the minimum' in src
    assert 'dispute cooldown has not elapsed' in src
    assert 'dispute limit reached' in src
    # The creator is an EOA, so the refund must be an external (EVM) message:
    # @gl.evm.contract_interface + emit_transfer(value=...). An internal message
    # (gl.get_contract_at / gl.ContractAt) only reaches another Intelligent
    # Contract and left the bond stuck on instance C.
    assert '@gl.evm.contract_interface' in src
    assert '_Recipient(gl.message.sender_address).emit_transfer(value=bond)' in src
    assert 'gl.get_contract_at(gl.message.sender_address)' not in src
    assert 'gl.ContractAt' not in src


def test_reputation_reconciles_after_verdict_change():
    src = read_contract()
    assert 'reputation_credited: TreeMap[str, bool]' in src
    assert 'old_accepted' in src
    assert 'old_accepted and not accepted' in src
    assert 'current - u32(1)' in src
    assert 'accepted and not old_accepted' in src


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
    snapshot = src.split('def _fetch_snapshot', 1)[1].split(
        'def _quote_outcome', 1
    )[0]
    assert 'providers' in snapshot
    assert 'dropped_sources' in snapshot
    assert 'price_x1e6' in snapshot
    # Timestamps are validated for freshness but never returned in the compared
    # snapshot: two validators cannot agree on provider clocks.
    assert '"timestamp":' not in snapshot


def test_live_relayer_has_real_upstream_adapters():
    server = RELAYER.read_text()
    providers = PROVIDERS.read_text()
    # Active providers: kraken, bybit, okx.
    for url in [
        'api.kraken.com/0/public/Ticker',
        'api.bybit.com/v5/market/tickers',
        'www.okx.com/api/v5/market/ticker',
    ]:
        assert url in providers, f'expected URL not found: {url}'
    # Disabled-by-default providers must still have parsers in providers.js.
    assert 'www.bitstamp.net/api/v2/ticker' in providers
    assert 'api.exchange.coinbase.com' in providers
    # They must be behind env flags.
    assert 'ENABLE_BITSTAMP' in providers
    assert 'ENABLE_COINBASE_EXCHANGE' in providers
    assert 'price_x1e6: Math.round(price * 1e6)' in providers
    assert 'dropped' in providers
    assert 'return json(res, 501' not in server
    assert 'liveQuote' in server
    # Removed on purpose: CoinGecko blocks Worker egress, CoinCap has no DNS and
    # the Coinbase v2 spot API answers USD markets only.
    assert 'https://api.coingecko.com' not in providers
    assert 'https://api.coincap.io' not in providers
    assert 'https://api.coinbase.com/v2/prices' not in providers


def test_attest_price_is_a_pure_attestation_helper():
    src = read_contract()
    body = src.split('def _attestation', 1)[1].split('@gl.public.write', 1)[0]
    assert 'self._reference_from_snapshot' in body
    assert 'self.task_data' not in body
    assert 'self.task_verdict' not in body
    assert 'self.reputation' not in body
    assert '"accepted"' in body
    assert '"reference_price"' in body
    assert '"sources_count"' in body
    assert '"spread_bps"' in body


def test_attest_price_for_delivers_through_an_emitted_message():
    src = read_contract()
    body = src.split('def attest_price_for', 1)[1].split('@gl.public.view', 1)[0]
    assert 'gl.get_contract_at(callback)' in body
    assert '.emit(on="finalized").receive_attestation(' in body
    assert 'self._attestation(' in body
