"""Unit tests for the parity work (WP-B1 timeout clamp, WP-B2 lease math). Pure, no mesh/server."""
from subsense import manager
from subsense.manager import effective_duration, renewal_lead
from subsense.meshcore_client import MeshcoreClient, WAIT_FLOOR_S, WAIT_CEIL_DIRECT_S, WAIT_CEIL_FLOOD_S
from subsense.models import MIN_DURATION_SECS


def _client():
    c = MeshcoreClient.__new__(MeshcoreClient)   # no companion connection
    c._suggested = {}
    return c

DIRECT = {"public_key": "ab" * 32, "out_path_len": 2}
FLOOD = {"public_key": "cd" * 32, "out_path_len": -1}


def test_wait_default_floor():
    assert _client()._wait_for(DIRECT) == 12.0 == WAIT_FLOOR_S
    assert _client()._wait_for(FLOOD, None) == 12.0


def test_wait_clamps_ceiling():
    c = _client()
    assert c._wait_for(DIRECT, 90.0) == 20.0 == WAIT_CEIL_DIRECT_S
    assert c._wait_for(FLOOD, 90.0) == 25.0 == WAIT_CEIL_FLOOD_S


def test_wait_midrange_and_tiny():
    c = _client()
    assert c._wait_for(DIRECT, 14.0) == 14.0
    assert c._wait_for(FLOOD, 14.0) == 14.0
    assert c._wait_for(DIRECT, 2.0) == 12.0


def test_effective_duration():
    assert effective_duration(60) == 600 == MIN_DURATION_SECS
    assert effective_duration(0) == 600
    assert effective_duration(3600) == 3600


def test_renewal_lead():
    assert renewal_lead(600) == 180
    assert renewal_lead(60) == 180          # clamped to 600 first
    assert renewal_lead(3600) == 1080


def test_retry_deadline_leaves_second_attempt():
    class RT:  # smallest runtime _schedule_retry touches
        backoff = 900
        next_retry = 0
    mgr = manager.BridgeManager.__new__(manager.BridgeManager)
    now, deadline = 1000.0, 1000.0 + 180.0   # failed at start of a 180 s renewal window
    rt = RT()
    mgr._schedule_retry(rt, now, deadline=deadline)
    assert now + 60 <= rt.next_retry <= (now + deadline) / 2 + 1e-9
    assert rt.next_retry < deadline          # at least one retry before expiry
    # without deadline, plain backoff
    rt2 = RT(); rt2.backoff = 120
    mgr._schedule_retry(rt2, now)
    assert rt2.next_retry == now + 120 and rt2.backoff == 240
