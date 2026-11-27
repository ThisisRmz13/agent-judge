# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }
from genlayer import *
from datetime import datetime, timezone
import json


MIN_SOURCES = 2
DEFAULT_MIN_DISPUTE_BOND = 10 ** 18  # 1 GEN, in wei
DEFAULT_CONSENSUS_TOLERANCE_BPS = 50


def _median(values):
    ordered = sorted(values)
    size = len(ordered)
    if size == 0:
        return 0.0
    middle = size // 2
    if size % 2 == 1:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2.0


# Every UserError _reference_from_snapshot can raise, reduced to a stable kind.
# Validators compare only the kind on the unusable path: the "(dropped: ...)"
# tail carries provider names and this node's clock readings, which two honest
# nodes never share. No kind here is a prefix of another.
UNUSABLE_ERROR_KINDS = (
    "insufficient agreeing sources",
    "insufficient sources",
    "spread too wide",
    "relayer returned an invalid price",
)


def _unusable_error_kind(message: str) -> str:
    for kind in UNUSABLE_ERROR_KINDS:
        if message == kind or message.startswith(kind + " ("):
            return kind
    # Unlisted error: compare the full text, so a new kind can cause
    # disagreement but never a false agreement.
    return message


def _now_seconds():
    """Deterministic transaction time: every validator sees the same value."""
    return int(datetime.now(timezone.utc).timestamp())


def _iso_timestamp_ms(value) -> int:
    """Milliseconds since epoch for a relayer timestamp, or 0 when unusable."""
    try:
        return int(
            datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000
        )
    except (TypeError, ValueError):
        return 0


@gl.evm.contract_interface
class _Recipient:
    """Address-only handle whose emit_transfer sends an external EVM message."""

    class View:
        pass

    class Write:
        pass


class AgentJudge(gl.Contract):
    """Trust-minimized judge for agent answers against relayed market data."""

    # The relayer's self-reported age cannot be trusted on its own: the quote
    # timestamp is also measured against this node's clock.
    # CLOCK_SKEW_MS = 300_000 (5 minutes) comes from af5adcb. The actual GenVM
    # lag has not been measured and this value has not been validated on-chain.
    # NOTE: docs/fix_status_report.md records 5_000
    # (5 s); that discrepancy is unresolved. Quotes more than CLOCK_SKEW_MS in
    # the future are dropped as "timestamp_in_future". Staleness is enforced by
    # MAX_QUOTE_AGE_MS via effective_age_ms.
    MAX_QUOTE_AGE_MS = 60_000
    CLOCK_SKEW_MS = 300_000

    task_data: TreeMap[str, str]
    task_status: TreeMap[str, u8]
    task_creator: TreeMap[str, Address]
    task_agent: TreeMap[str, str]
    task_answer: TreeMap[str, str]
    task_verdict: TreeMap[str, str]
    reputation: TreeMap[str, u32]
    reputation_credited: TreeMap[str, bool]
    dispute_count: TreeMap[str, u32]
    dispute_bonds: TreeMap[str, u256]
    last_dispute_time: TreeMap[str, u64]
    task_nonce: u64
    relayer_url: str
    max_spread_bps: u32
    min_dispute_bond: u256
    dispute_cooldown_seconds: u64
    max_disputes_per_task: u32
    consensus_tolerance_bps: u32
    forfeited_bonds: u256

    def __init__(
        self,
        relayer_url: str,
        max_spread_bps: u32 = 200,
        min_dispute_bond: u256 = DEFAULT_MIN_DISPUTE_BOND,
        dispute_cooldown_seconds: u64 = 60,
        max_disputes_per_task: u32 = 3,
        consensus_tolerance_bps: u32 = DEFAULT_CONSENSUS_TOLERANCE_BPS,
    ):
        if relayer_url == "" or ".example" in relayer_url:
            raise gl.vm.UserError("a real relayer_url is required")
        if max_spread_bps < 1 or max_spread_bps > 10000:
            raise gl.vm.UserError("max_spread_bps must be between 1 and 10000")
        if max_disputes_per_task < 1:
            raise gl.vm.UserError("max_disputes_per_task must be at least 1")
        if consensus_tolerance_bps < 1 or consensus_tolerance_bps > 500:
            raise gl.vm.UserError("consensus_tolerance_bps must be between 1 and 500")
        self.task_nonce = u64(0)
        self.relayer_url = relayer_url.rstrip("/")
        self.max_spread_bps = u32(max_spread_bps)
        self.min_dispute_bond = u256(min_dispute_bond)
        self.dispute_cooldown_seconds = u64(dispute_cooldown_seconds)
        self.max_disputes_per_task = u32(max_disputes_per_task)
        self.consensus_tolerance_bps = u32(consensus_tolerance_bps)
        self.forfeited_bonds = u256(0)

    def _normalize_pair(self, pair: str) -> str:
        if pair is None:
            # A missing pair must not become the literal pair "NONE".
            return ""
        normalized = ""
        for character in str(pair).upper():
            if ("A" <= character <= "Z") or ("0" <= character <= "9"):
                normalized += character
        return normalized

    @gl.public.write
    def create_task(self, prompt: str, reference_value: str, tolerance_bps: u32, pair: str) -> str:
        if tolerance_bps == 0 or tolerance_bps > 1000:
            raise gl.vm.UserError("tolerance_bps must be between 1 and 1000")
        normalized_pair = self._normalize_pair(pair)
        if normalized_pair == "":
            raise gl.vm.UserError("pair is required")
        task_id = "task-" + str(self.task_nonce)
        self.task_nonce += u64(1)
        self.task_data[task_id] = json.dumps({
            "prompt": prompt,
            "reference_value": reference_value,
            "tolerance_bps": int(tolerance_bps),
            "pair": normalized_pair,
        }, sort_keys=True)
        self.task_status[task_id] = u8(1)  # OPEN
        self.task_creator[task_id] = gl.message.sender_address
        self.task_agent[task_id] = ""
        self.task_answer[task_id] = ""
        self.task_verdict[task_id] = "PENDING"
        self.reputation_credited[task_id] = False
        self.dispute_count[task_id] = u32(0)
        self.dispute_bonds[task_id] = u256(0)
        self.last_dispute_time[task_id] = u64(0)
        return task_id

    @gl.public.write
    def submit_answer(self, task_id: str, answer_value: str, agent_label: str) -> None:
        if self.task_status.get(task_id, u8(0)) != u8(1):
            raise gl.vm.UserError("task is not open")
        if answer_value == "" or agent_label == "":
            raise gl.vm.UserError("answer_value and agent_label are required")
        self.task_agent[task_id] = agent_label
        self.task_answer[task_id] = answer_value
        self.task_status[task_id] = u8(2)  # ANSWERED

    def _quote_timestamp_verdict(
        self, timestamp_ms: int, reported_age_ms: int, now_ms: int
    ):
        """Judge one provider timestamp on this node's clock.

        Returns ("", "") for a usable quote, otherwise a stable reason code and a
        diagnostic message carrying the observed clock values. The code is what
        goes into the compared snapshot; the message is only used for reporting,
        so two validators never have to agree on their own clock readings.
        The compared value on the unusable path is the error kind only, never
        the message text built from these codes.
        """
        if timestamp_ms <= 0:
            return (
                "invalid_timestamp",
                "invalid timestamp now_ms="
                + str(now_ms)
                + " timestamp_ms="
                + str(timestamp_ms),
            )
        timestamp_age_ms = now_ms - timestamp_ms
        if timestamp_age_ms < -self.CLOCK_SKEW_MS:
            return (
                "timestamp_in_future",
                "timestamp_in_future now_ms="
                + str(now_ms)
                + " timestamp_ms="
                + str(timestamp_ms),
            )
        # The relayer's own age is never trusted on its own: the age measured
        # from the timestamp can only make a quote look older, not fresher.
        effective_age_ms = max(reported_age_ms, max(0, timestamp_age_ms))
        if effective_age_ms > self.MAX_QUOTE_AGE_MS:
            return (
                "stale",
                "stale now_ms="
                + str(now_ms)
                + " timestamp_ms="
                + str(timestamp_ms)
                + " age_ms="
                + str(effective_age_ms),
            )
        return "", ""

    def _fetch_snapshot(self, pair: str, reference_value: str) -> str:
        """One relayer read, normalized so two validators can compare it."""
        url = self.relayer_url + "/quote?pair=" + pair + "&reference=" + reference_value
        response = gl.nondet.web.request(url, method="GET")
        body = response.body.decode("utf-8")
        data = json.loads(body)
        returned_pair = self._normalize_pair(str(data.get("pair", "")))
        requested_pair = self._normalize_pair(pair)
        if returned_pair != requested_pair:
            raise gl.vm.UserError("relayer returned a different trading pair")
        now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
        providers = []
        dropped = []
        seen_names = []
        for item in data["providers"]:
            name = str(item["name"])
            # One provider must not count as two independent sources. Keep the
            # first entry and report later spellings of the same name.
            identity = name.strip().lower()
            if identity in seen_names:
                dropped.append({"name": name, "reason": "duplicate_source"})
                continue
            seen_names.append(identity)
            if item.get("fresh") is False:
                # The relayer's own flag can condemn a quote but never rescue
                # one: a fresh timestamp is still checked below.
                dropped.append({"name": name, "reason": "relayer_marked_stale"})
                continue
            reason, detail = self._quote_timestamp_verdict(
                _iso_timestamp_ms(item.get("timestamp", "")),
                int(item.get("age_ms", 0) or 0),
                now_ms,
            )
            if reason != "":
                dropped.append({"name": name, "reason": detail})
                continue
            providers.append([name, int(item["price_x1e6"])])
        providers.sort()
        for item in data.get("dropped_sources", []):
            dropped.append({
                "name": str(item["name"]),
                "reason": str(item.get("reason", "provider_dropped")),
            })
        dropped = sorted(dropped, key=lambda entry: entry["name"])
        # Provider clocks stay out of the compared value on purpose: they differ
        # between validators and would make honest nodes disagree. They remain in
        # the dropped reasons so the final error can report them.
        return json.dumps({
            "pair": returned_pair,
            "providers": providers,
            "dropped": dropped,
        }, sort_keys=True)

    def _quote_outcome(self, snapshot_json: str, tolerance_bps: int, expected_value: float):
        """(median, accepted, None) for a usable snapshot, else (None, None, kind).

        Only the error kind is compared: provider names and this node's clock
        readings live in the message, and two honest nodes never share them.
        """
        try:
            quote = self._reference_from_snapshot(snapshot_json, tolerance_bps)
        except gl.vm.UserError as exc:
            return None, None, _unusable_error_kind(str(exc.message))
        return (
            quote["median_price"],
            self._accepted_price(quote["reference_price"], expected_value, tolerance_bps),
            None,
        )

    def _quote_snapshot(
        self, pair: str, reference_value: str, tolerance_bps: int, expected_value: float
    ) -> str:
        """Leader/validator consensus over the relayer read; no LLM involved.

        A validator accepts the leader's snapshot only if it independently
        fetches the same pair, both sides can compute a reference, the medians
        differ by at most consensus_tolerance_bps, and both sides land on the
        same accepted/rejected answer. Provider clocks and the relayer's own
        dropped-source list are deliberately not compared, on either path.
        """

        def leader_fn() -> str:
            return self._fetch_snapshot(pair, reference_value)

        def validator_fn(leaders_res) -> bool:
            if not isinstance(leaders_res, gl.vm.Return):
                return False
            leader_snapshot = leaders_res.calldata
            if not isinstance(leader_snapshot, str):
                return False
            try:
                own_snapshot = self._fetch_snapshot(pair, reference_value)
                norm_pair = self._normalize_pair(pair)
                if self._normalize_pair(str(json.loads(leader_snapshot).get("pair", ""))) != norm_pair:
                    return False
                if self._normalize_pair(str(json.loads(own_snapshot).get("pair", ""))) != norm_pair:
                    return False
                leader_outcome = self._quote_outcome(
                    leader_snapshot, tolerance_bps, expected_value
                )
                own_outcome = self._quote_outcome(
                    own_snapshot, tolerance_bps, expected_value
                )
            except Exception:
                # A malformed leader result or a failed fetch is a disagreement,
                # never a crash inside the non-deterministic block.
                return False
            if leader_outcome[0] is None or own_outcome[0] is None:
                # Both sides rejecting the snapshot for the same stated reason is
                # agreement; the caller then raises that same deterministic error
                # after consensus. Tuple equality also requires the same pair,
                # which is checked before this.
                return own_outcome == leader_outcome
            leader_median, leader_accepted, _ = leader_outcome
            own_median, own_accepted, _ = own_outcome
            drift_bps = abs(leader_median - own_median) / own_median * 10_000.0
            if drift_bps > float(self.consensus_tolerance_bps):
                return False
            return leader_accepted == own_accepted

        return gl.vm.run_nondet_unsafe(leader_fn, validator_fn)

    def _accepted_price(self, live_price: float, expected_value: float, tolerance_bps: int) -> bool:
        if live_price <= 0:
            return False
        return abs(expected_value - live_price) / live_price * 10_000.0 <= tolerance_bps

    def _reference_from_snapshot(self, snapshot_json: str, tolerance_bps: int) -> dict:
        snapshot = json.loads(snapshot_json)
        providers = snapshot["providers"]
        if len(providers) < MIN_SOURCES:
            reasons = []
            for entry in snapshot.get("dropped", []):
                reasons.append(str(entry["name"]) + "=" + str(entry["reason"]))
            if len(reasons) == 0:
                raise gl.vm.UserError("insufficient sources")
            raise gl.vm.UserError(
                "insufficient sources (dropped: " + ", ".join(reasons) + ")"
            )
        prices = []
        for item in providers:
            prices.append(float(item[1]) / 1_000_000.0)
        median_price = _median(prices)
        if median_price <= 0:
            raise gl.vm.UserError("relayer returned an invalid price")

        # A source further than twice the task tolerance from the median is an
        # outlier and is removed before the spread is measured.
        outlier_limit_bps = 2 * int(tolerance_bps)
        agreeing = []
        outliers = []
        for item in providers:
            price = float(item[1]) / 1_000_000.0
            deviation_bps = abs(price - median_price) / median_price * 10_000.0
            if deviation_bps > outlier_limit_bps:
                outliers.append(str(item[0]))
            else:
                agreeing.append(price)
        if len(agreeing) < MIN_SOURCES:
            raise gl.vm.UserError("insufficient agreeing sources")

        reference_price = _median(agreeing)
        spread_bps = (max(agreeing) - min(agreeing)) / reference_price * 10_000.0
        if spread_bps > float(self.max_spread_bps):
            raise gl.vm.UserError("spread too wide")

        dropped_sources = []
        for name in sorted(outliers):
            dropped_sources.append({"name": name, "reason": "outlier"})
        for entry in snapshot.get("dropped", []):
            dropped_sources.append({
                "name": str(entry["name"]),
                "reason": str(entry["reason"]),
            })
        return {
            "reference_price": reference_price,
            "median_price": median_price,
            "spread_bps": spread_bps,
            "sources_count": len(prices),
            "agreeing_count": len(agreeing),
            "dropped_sources": dropped_sources,
        }

    def _evaluate(self, task_id: str) -> str:
        task = json.loads(self.task_data[task_id])
        pair = task["pair"]
        answer = float(self.task_answer[task_id])
        reference = float(task["reference_value"])
        tolerance_bps = int(task["tolerance_bps"])

        snapshot_json = self._quote_snapshot(pair, task["reference_value"], tolerance_bps, answer)
        quote = self._reference_from_snapshot(snapshot_json, tolerance_bps)
        live_price = quote["reference_price"]
        if live_price <= 0:
            raise gl.vm.UserError("relayer returned an invalid price")

        diff_bps = abs(answer - live_price) / live_price * 10_000.0
        reference_check_bps = abs(live_price - reference) / live_price * 10_000.0
        accepted = self._accepted_price(live_price, answer, tolerance_bps)
        old_verdict = self.task_verdict.get(task_id, "PENDING")
        old_accepted = False
        if old_verdict != "PENDING":
            old_accepted = bool(json.loads(old_verdict).get("accepted", False))

        verdict = {
            "accepted": accepted,
            "answer": answer,
            "live_price": live_price,
            "median_price": quote["median_price"],
            "reference_value": reference,
            "difference_bps": diff_bps,
            "reference_difference_bps": reference_check_bps,
            "tolerance_bps": tolerance_bps,
            "sources_count": quote["sources_count"],
            "agreeing_count": quote["agreeing_count"],
            "spread_bps": quote["spread_bps"],
            "max_spread_bps": int(self.max_spread_bps),
            "dropped_sources": quote["dropped_sources"],
            "disputed": int(self.dispute_count.get(task_id, u32(0))) > 0,
        }
        self.task_verdict[task_id] = json.dumps(verdict, sort_keys=True)
        self.task_status[task_id] = u8(3) if accepted else u8(4)

        agent = self.task_agent[task_id]
        if agent != "" and accepted and not old_accepted:
            self.reputation[agent] = self.reputation.get(agent, u32(0)) + u32(1)
            self.reputation_credited[task_id] = True
        elif agent != "" and old_accepted and not accepted and self.reputation_credited.get(task_id, False):
            current = self.reputation.get(agent, u32(0))
            if current > u32(0):
                self.reputation[agent] = current - u32(1)
            self.reputation_credited[task_id] = False
        return self.task_verdict[task_id]

    @gl.public.write
    def evaluate(self, task_id: str) -> str:
        if self.task_status.get(task_id, u8(0)) != u8(2):
            raise gl.vm.UserError("task must have a submitted answer")
        return self._evaluate(task_id)

    @gl.public.write.payable
    def dispute(self, task_id: str) -> str:
        if self.task_creator.get(task_id, Address("0x0000000000000000000000000000000000000000")) != gl.message.sender_address:
            raise gl.vm.UserError("only the task creator can dispute")
        status = self.task_status.get(task_id, u8(0))
        if status != u8(3) and status != u8(4):
            raise gl.vm.UserError("only completed tasks can be disputed")

        bond = gl.message.value
        if bond < self.min_dispute_bond:
            raise gl.vm.UserError("dispute bond is below the minimum")

        count = int(self.dispute_count.get(task_id, u32(0)))
        if count >= int(self.max_disputes_per_task):
            raise gl.vm.UserError("dispute limit reached")

        now = u64(_now_seconds())
        last = int(self.last_dispute_time.get(task_id, u64(0)))
        if last != 0 and int(now) - last < int(self.dispute_cooldown_seconds):
            raise gl.vm.UserError("dispute cooldown has not elapsed")

        old_verdict = self.task_verdict.get(task_id, "PENDING")
        old_accepted = False
        if old_verdict != "PENDING":
            old_accepted = bool(json.loads(old_verdict).get("accepted", False))

        # If the re-evaluation raises, the whole transaction reverts, so a
        # rejected transaction never consumes a dispute or keeps the bond.
        self.dispute_count[task_id] = u32(count + 1)
        self.last_dispute_time[task_id] = now
        self.dispute_bonds[task_id] = self.dispute_bonds.get(task_id, u256(0)) + bond

        verdict_json = self._evaluate(task_id)
        new_accepted = bool(json.loads(verdict_json).get("accepted", False))

        if new_accepted != old_accepted:
            # The dispute changed the verdict: the bond is returned to the sender.
            # The sender is an EOA, so this must be an external (EVM) message;
            # an internal message would only reach another Intelligent Contract.
            self.dispute_bonds[task_id] = self.dispute_bonds.get(task_id, u256(0)) - bond
            if bond > u256(0):
                _Recipient(gl.message.sender_address).emit_transfer(value=bond)
        else:
            # The dispute did not change the verdict: the bond stays in the
            # contract's own balance and is accounted for as forfeited. v2 does
            # not forward forfeited bonds anywhere.
            self.forfeited_bonds = self.forfeited_bonds + bond
        return verdict_json

    def _attestation(self, pair: str, claimed_value: str, tolerance_bps: int) -> str:
        if tolerance_bps < 1 or tolerance_bps > 1000:
            raise gl.vm.UserError("tolerance_bps must be between 1 and 1000")
        claimed = float(claimed_value)
        if claimed <= 0:
            raise gl.vm.UserError("claimed_value must be positive")
        tolerance = int(tolerance_bps)

        snapshot_json = self._quote_snapshot(pair, "0", tolerance, claimed)
        quote = self._reference_from_snapshot(snapshot_json, tolerance)
        reference_price = quote["reference_price"]
        difference_bps = abs(claimed - reference_price) / reference_price * 10_000.0
        return json.dumps({
            "accepted": self._accepted_price(reference_price, claimed, tolerance),
            "claimed_value": claimed,
            "reference_price": reference_price,
            "median_price": quote["median_price"],
            "difference_bps": difference_bps,
            "spread_bps": quote["spread_bps"],
            "sources_count": quote["sources_count"],
            "dropped_sources": quote["dropped_sources"],
        }, sort_keys=True)

    @gl.public.write
    def attest_price(self, pair: str, claimed_value: str, tolerance_bps: u32) -> str:
        """Attest a claimed price without creating a task or touching reputation.

        A non-deterministic web fetch needs the equivalence-principle consensus
        of a write method, so this is not a read-only method. Callers on other
        contracts reach it with an emitted message, not a synchronous read.
        """
        return self._attestation(pair, claimed_value, int(tolerance_bps))

    @gl.public.write
    def attest_price_for(
        self,
        pair: str,
        claimed_value: str,
        tolerance_bps: u32,
        callback: Address,
        escrow_id: str,
    ) -> str:
        """Attest a price and deliver the result to the calling contract.

        The attestation needs a consensus round, so a caller cannot read it
        synchronously. This method computes it and emits the result to
        callback.receive_attestation(escrow_id, attestation_json).
        """
        result = self._attestation(pair, claimed_value, int(tolerance_bps))
        if not isinstance(callback, Address):
            # An address-typed argument arrives as a plain int in this runner,
            # and get_contract_at only accepts Address.
            callback = Address("0x" + format(int(str(callback), 0), "040x"))
        gl.get_contract_at(callback).emit(on="finalized").receive_attestation(
            escrow_id, result
        )
        return result

    @gl.public.view
    def get_task(self, task_id: str) -> str:
        verdict = self.task_verdict.get(task_id, "PENDING")
        if verdict != "PENDING":
            try:
                verdict = json.loads(verdict)
            except Exception:
                pass
        return json.dumps({
            "task_id": task_id,
            "data": self.task_data.get(task_id, ""),
            "status": int(self.task_status.get(task_id, u8(0))),
            "creator": str(self.task_creator.get(task_id, Address("0x0000000000000000000000000000000000000000"))),
            "agent": self.task_agent.get(task_id, ""),
            "answer": self.task_answer.get(task_id, ""),
            "verdict": verdict,
            "disputes": int(self.dispute_count.get(task_id, u32(0))),
            "bond": int(self.dispute_bonds.get(task_id, u256(0))),
            "last_dispute_time": int(self.last_dispute_time.get(task_id, u64(0))),
        }, sort_keys=True)

    @gl.public.view
    def get_forfeited_bonds(self) -> u256:
        return self.forfeited_bonds

    @gl.public.view
    def get_max_spread_bps(self) -> u32:
        return self.max_spread_bps

    @gl.public.view
    def get_min_dispute_bond(self) -> u256:
        return self.min_dispute_bond

    @gl.public.view
    def get_consensus_tolerance_bps(self) -> u32:
        return self.consensus_tolerance_bps

    @gl.public.view
    def get_reputation(self, agent_label: str) -> u32:
        return self.reputation.get(agent_label, u32(0))
