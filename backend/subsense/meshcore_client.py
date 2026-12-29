"""Async wrapper over meshcore_py: the single owner of the companion connection.

Every companion operation is serialized behind one lock (companions accept a
single TCP client, and even on serial/BLE we must not interleave requests).

Data path is push-first: we subscribe and receive PUSHED_TELEMETRY. A poll
(req_telemetry) and a path discovery (reset_path) are explicit, on-demand
operations — never on a timer.
"""
from __future__ import annotations

import asyncio
import logging
from typing import Awaitable, Callable, Optional

from meshcore import MeshCore
from meshcore.events import EventType

from . import lpp
from .models import CompanionConfig, SensorConfig, Reading

log = logging.getLogger("subsense.mesh")

TELEM_CHANNEL_SELF = 1
ReadingCb = Callable[[str, list[Reading]], Awaitable[None]]   # (pubkey_prefix, readings)


class MeshcoreError(Exception):
    pass


class MeshcoreClient:
    def __init__(self, on_readings: Optional[ReadingCb] = None):
        self.mc: Optional[MeshCore] = None
        self._lock = asyncio.Lock()
        self._on_readings = on_readings
        self.self_info: dict = {}
        self.connected = False
        self._last_push: dict = {}   # pubkey_pre -> last push timestamp (flood-dup guard)

    # ---- connection ---- #
    async def connect(self, c: CompanionConfig) -> dict:
        common = dict(auto_reconnect=True, max_reconnect_attempts=20)
        if c.transport == "tcp":
            mc = await MeshCore.create_tcp(c.host, int(c.port), **common)
        elif c.transport == "serial":
            mc = await MeshCore.create_serial(c.serial_port, int(c.baud), **common)
        elif c.transport == "ble":
            mc = await MeshCore.create_ble(address=c.ble_address or None,
                                           pin=str(c.ble_pin) if c.ble_pin else None, **common)
        else:
            raise MeshcoreError(f"unknown transport {c.transport!r}")
        if mc is None:
            raise MeshcoreError("companion did not respond")
        self.mc = mc
        self.connected = True
        mc.subscribe(EventType.PUSHED_TELEMETRY, self._on_push)
        mc.subscribe(EventType.TELEMETRY_RESPONSE, self._on_poll_response)
        try:
            ev = await self.mc.commands.send_device_query()
            dq = getattr(ev, "payload", ev) or {}
        except Exception:  # pragma: no cover
            dq = {}
        # mc.self_info carries name + radio params (freq/sf/public_key); device_query
        # only carries firmware/model — merge so the companion tile is complete.
        si = getattr(self.mc, "self_info", {}) or {}
        self.self_info = {**dq, **si}
        return self.self_info

    async def disconnect(self):
        self.connected = False
        if self.mc:
            try:
                await self.mc.disconnect()
            finally:
                self.mc = None

    # ---- contacts ---- #
    async def list_contacts(self) -> list[dict]:
        async with self._lock:
            await self.mc.ensure_contacts()
            out = []
            for key, c in (self.mc.contacts or {}).items():
                out.append(self._contact_summary(c, key))
            return out

    def _contact_summary(self, c: dict, key: str = "") -> dict:
        pub = c.get("public_key", key)
        # out_path_len: -1 (OUT_PATH_UNKNOWN / 0xFF) = no route, must flood;
        # 0 = direct neighbour (0 hops); N = direct via N hops.
        opl = c.get("out_path_len")
        path_known = isinstance(opl, int) and opl >= 0
        return {
            "pubkey": pub,
            "name": c.get("adv_name") or "",
            "type": c.get("type"),            # 1 chat/companion, 2 repeater, 3 room, 4 sensor
            "last_advert": c.get("last_advert"),
            "path_known": path_known,
            "hops": opl if path_known else None,
            "out_path_len": opl,
        }

    def contact_path_now(self, pubkey: str) -> dict:
        """Current path state for a node, read from the live contact store (the
        snapshot taken at setup can be stale as adverts/paths update)."""
        if not self.mc or not pubkey:
            return {}
        pp = pubkey.lower()[:12]
        for key, c in (self.mc.contacts or {}).items():
            if str(c.get("public_key", "")).lower().startswith(pp):
                opl = c.get("out_path_len")
                known = isinstance(opl, int) and opl >= 0
                return {"path_known": known, "hops": opl if known else None}
        return {}

    async def resolve(self, pubkey_prefix: str = "", name: str = "") -> Optional[dict]:
        async with self._lock:
            await self.mc.ensure_contacts()
            # Pubkey is the identity — match it first. Names are not unique, so a
            # name match is only a fallback when no key was given.
            pp = (pubkey_prefix or "").lower()
            if pp:
                for key, c in (self.mc.contacts or {}).items():
                    if str(c.get("public_key", "")).lower().startswith(pp):
                        return c
            if name:
                c = self.mc.get_contact_by_name(name)
                if c:
                    return c
        return None

    # ---- flood scope (region) ---- #
    async def _apply_scope(self, region: str):
        """Point the companion's outgoing flood scope at `region` before a send.
        The scope is GLOBAL and sticky on the companion, so we set it on every
        op — region '' resets it to the companion default — otherwise one node's
        scope leaks into the next node's (and the user's own) traffic. Only
        affects outgoing floods; incoming pushes decode via the key registry."""
        try:
            await self.mc.commands.set_flood_scope(region or "")
        except Exception as e:
            log.warning("set_flood_scope(%r) failed: %s", region, e)

    # ---- login / subscribe / poll / path ---- #
    async def login(self, contact: dict, password: str, timeout: int = 15, region: str = "") -> bool:
        """Login over the mesh. Retries, since the node may be mid-duty-cycle or
        a round-trip may be lost; a timeout is not the same as a bad password."""
        filt = {"pubkey_prefix": contact["public_key"][0:12]}
        for attempt in range(1, 4):
            async with self._lock:   # hold only for the exchange, not the backoff
                await self._apply_scope(region)
                await self.mc.commands.send_login(contact, password)
                res = await self.mc.wait_for_event(EventType.LOGIN_SUCCESS, filt, timeout=timeout)
            if res is not None:
                return True
            log.warning("login no reply (attempt %d/3)", attempt)
            await asyncio.sleep(2)
        return False

    async def subscribe(self, contact: dict, sensor: SensorConfig) -> dict:
        """Budget-checked telemetry subscription. Raises MeshcoreError if the
        watch set exceeds the 14-byte min_deltas cap, or on no reply."""
        type_keys = [w.type_key for w in sensor.watches]
        used = lpp.budget_used(type_keys)
        if used > lpp.MIN_DELTAS_MAX:
            raise MeshcoreError(
                f"watch set is {used} B; the subscription holds at most "
                f"{lpp.MIN_DELTAS_MAX} B — remove a reading")
        if sensor.role == "readonly" and lpp.requires_location_access(type_keys):
            raise MeshcoreError("a read-only login can't watch location (the node withholds it)")

        min_deltas = []
        for w in sensor.watches:
            t = lpp.get(w.type_key)
            if not t:
                raise MeshcoreError(f"unknown reading {w.type_key!r}")
            min_deltas.append({"channel": TELEM_CHANNEL_SELF, "type": t.code, "value": w.threshold})

        for attempt in range(3):
            async with self._lock:   # released between attempts (and the backoff)
                await self._apply_scope(sensor.region)
                res = await self.mc.commands.telemetry_subscribe(
                    contact, sensor.duration_secs, min_deltas, timeout=40, min_timeout=15)
            if res and res.get("expiry_secs", 0) > 0:
                return res
            if res is None:
                await asyncio.sleep(3)
                continue
            raise MeshcoreError("node refused the subscription (check login / role)")
        raise MeshcoreError("no reply to subscribe after retries")

    async def unsubscribe(self, contact: dict) -> bool:
        async with self._lock:
            try:
                await asyncio.wait_for(self.mc.commands.req_unsubscribe_sync(contact), timeout=12)
                return True
            except Exception:
                return False

    async def poll(self, contact: dict, region: str = "") -> list[Reading]:
        """Explicit, user-initiated telemetry request (a poll)."""
        async with self._lock:
            await self._apply_scope(region)
            lpp_list = await self.mc.commands.req_telemetry_sync(contact, timeout=40, min_timeout=15)
        pub = contact.get("public_key", "")
        return self._readings_from_lpp(lpp_list or [], "poll", pub, contact)

    async def radio_stats(self) -> Optional[dict]:
        """Companion-local radio health (noise floor, last RSSI/SNR, air time).
        No mesh airtime — a local query to the companion. None if unsupported."""
        if not self.mc:
            return None
        async with self._lock:
            try:
                ev = await self.mc.commands.get_stats_radio()
            except Exception as e:
                log.debug("radio stats failed: %s", e)
                return None
        p = getattr(ev, "payload", None) if ev else None
        return p if isinstance(p, dict) and "noise_floor" in p else None

    async def discover_path(self, contact: dict, region: str = "") -> bool:
        """Network-positive: reset the stored path so the next exchange re-learns
        a direct route (reduces future flood airtime)."""
        async with self._lock:
            await self._apply_scope(region)
            try:
                await self.mc.commands.reset_path(contact)
                return True
            except Exception:
                return False

    # ---- event handling ---- #
    async def _on_push(self, event):
        p = event.payload or {}
        pub = p.get("pubkey_pre", "")
        ts = p.get("timestamp")
        # A flood push can reach us by several paths; the node stamps each push
        # with a unique timestamp, so drop any repeat of the same (node, ts).
        if ts is not None and self._last_push.get(pub) == ts:
            return
        self._last_push[pub] = ts
        readings = self._readings_from_lpp(p.get("lpp", []), "push", pub, None, ts=ts)
        if self._on_readings and readings:
            await self._on_readings(pub, readings)

    async def _on_poll_response(self, event):
        # No-op: a poll goes through req_telemetry_sync, which returns the lpp
        # directly and is routed by poll(). Handling the event too would double
        # every poll, so we leave it to the synchronous path.
        return

    def _readings_from_lpp(self, lpp_list, source, pubkey, contact, ts=None) -> list[Reading]:
        diag = self._contact_summary(contact) if contact else {}
        out = []
        for item in lpp_list or []:
            name = item.get("type")
            t = lpp.from_meshcore_name(name) if isinstance(name, str) else lpp.get(name)
            key = t.key if t else str(name)
            out.append(Reading(
                channel=item.get("channel", TELEM_CHANNEL_SELF),
                type_key=key,
                value=item.get("value"),
                source=source,
                at=(ts or __import__("time").time()),
                hops=diag.get("hops"),
                route=("direct" if diag.get("path_known") else "flood") if contact else None,
            ))
        return out
