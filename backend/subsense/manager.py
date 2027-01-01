"""BridgeManager — the orchestrator.

Owns the one companion connection and the MQTT link. Push telemetry flows in
from the mesh, gets tagged and fanned out to Home Assistant + the live WebSocket.
Button presses from HA, and actions from the UI, run as explicit on-demand
operations (poll / discover path). Subscriptions are renewed before they expire.
"""
from __future__ import annotations

import asyncio
import logging
import dataclasses
import time
from typing import Optional

from . import config as cfgmod
from . import lpp
from .history import History
from .meshcore_client import MeshcoreClient, MeshcoreError
from .mqtt_ha import HaMqtt
from .models import MAX_DURATION_SECS, MIN_DURATION_SECS, AppConfig, SensorConfig, SensorStatus, Reading, LinkStatus

log = logging.getLogger("subsense.manager")


class SensorRuntime:
    def __init__(self, sc: SensorConfig):
        self.cfg = sc
        self.contact: Optional[dict] = None
        self.status = SensorStatus(pubkey=sc.pubkey, name=sc.name)
        self.status.budget_used = lpp.budget_used([w.type_key for w in sc.watches])
        self.status.paused = sc.paused
        self.declared_keys: set = set()      # reading entities already declared in HA
        self.fail_count: int = 0             # consecutive failed mesh round-trips
        self.lock = asyncio.Lock()           # serialize config changes vs the renewal loop
        self.next_retry: float = 0.0         # don't retry a dead node before this (backoff)
        self.backoff: int = 60               # current retry interval, grows to a cap
        self.last_fix_at: Optional[float] = None   # last non-0,0 location seen
        self.last_advert_at: float = 0.0     # throttle: collapse one advert's flood echoes
        self.last_recover_at: float = 0.0    # throttle WI-4 advert-triggered re-subscribes


GPS_FIX_WINDOW = 1800.0   # ~2 read-cycles; a fix older than this reads as "unknown"
ADVERT_LOG_THROTTLE_S = 30.0   # one flood advert reaches us by several paths within seconds;
                               # persist the strongest once per window, show the rest live-only
RECOVER_THROTTLE_S = 120.0     # WI-4: at most one advert-triggered re-subscribe per node / window


def effective_duration(duration_secs: int) -> int:
    """Subscription lease we actually request, clamped to [MIN, MAX]_DURATION_SECS."""
    return min(MAX_DURATION_SECS, max(MIN_DURATION_SECS, int(duration_secs or 0)))


def renewal_lead(duration_secs: int) -> float:
    """Seconds before expiry at which renewal starts (doc §3)."""
    return max(180.0, 0.3 * effective_duration(duration_secs))


def _eff_cfg(sc: SensorConfig) -> SensorConfig:
    """Copy of the config with the duration clamped (the stored config is untouched)."""
    eff = effective_duration(sc.duration_secs)
    if sc.duration_secs == eff:
        return sc
    return dataclasses.replace(sc, duration_secs=eff)


_UNSET = object()   # "argument not provided" (distinct from None = clear)


class BridgeManager:
    def __init__(self):
        self.cfg: AppConfig = cfgmod.load_config()
        self.mesh = MeshcoreClient(on_readings=self._on_readings)
        self.mesh.on_rx = self._on_rx
        self.ha: Optional[HaMqtt] = None
        self.companion = LinkStatus()
        self.mqtt = LinkStatus()
        self.radio: dict = {}                            # companion radio health (stats)
        self.history = History(cfgmod.DATA_DIR / "history.db")   # 7-day reading store
        self._last_prune: float = 0.0
        self.sensors: dict[str, SensorRuntime] = {}     # keyed by full pubkey
        self._ws: set[asyncio.Queue] = set()
        self._renew_task: Optional[asyncio.Task] = None
        self._tasks: set = set()                         # keep strong refs to bg tasks
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    # ---- lifecycle ---- #
    async def start(self):
        self._loop = asyncio.get_event_loop()
        if self._renew_task and not self._renew_task.done():
            self._renew_task.cancel()
        # Each link is independent and optional at boot — the UI must load even
        # before anything is configured.
        c = self.cfg.companion
        if (c.transport == "tcp" and c.host) or (c.transport == "serial" and c.serial_port) \
                or (c.transport == "ble"):
            try:
                await self._connect_companion()
            except Exception as e:
                self.companion = LinkStatus(False, str(e))
                log.warning("companion connect failed: %s", e)
        if self.cfg.mqtt.host and self.cfg.mqtt.host != "localhost" or self.cfg.sensors:
            try:
                await self._connect_mqtt()
            except Exception as e:
                self.mqtt = LinkStatus(False, str(e))
                log.warning("mqtt connect failed: %s", e)
        if self.companion.connected:
            # Set sensors up in the background so a slow/offline node never blocks
            # app startup; the renewal loop keeps retrying until they come online.
            for sc in self.cfg.sensors:
                if sc.enabled:
                    self._spawn(self._safe_setup(sc))
        self._start_renewal()

    def _spawn(self, coro):
        """Create a background task and keep a strong reference (else the loop
        may garbage-collect it mid-flight)."""
        t = asyncio.create_task(coro)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)
        return t

    def _start_renewal(self):
        if self._renew_task and not self._renew_task.done():
            return
        self._renew_task = asyncio.create_task(self._renewal_loop())

        def _restart(task):
            if task.cancelled():
                return
            exc = task.exception()
            if exc is not None:
                log.error("renewal loop crashed, restarting: %r", exc)
                self._start_renewal()
        self._renew_task.add_done_callback(_restart)

    async def _safe_setup(self, sc: SensorConfig):
        try:
            await self._setup_sensor(sc)
        except Exception as e:
            log.warning("sensor %s setup failed (will retry): %s", sc.name or sc.pubkey, e)

    async def stop(self):
        if self._renew_task:
            self._renew_task.cancel()
        for rt in self.sensors.values():
            if rt.contact and rt.status.subscribed:
                await self.mesh.unsubscribe(rt.contact)
        if self.ha:
            self.ha.stop()
        await self.mesh.disconnect()
        self.history.close()

    async def _connect_companion(self):
        info = await self.mesh.connect(self.cfg.companion)
        self.companion = LinkStatus(True, self._fmt_self_info(info, self.cfg.companion), time.time())
        await self._broadcast({"kind": "status", "companion": self.companion.__dict__})
        await self._refresh_radio_stats()

    async def _refresh_radio_stats(self):
        """Pull the companion's local radio health (noise floor, last RSSI/SNR,
        air time). Companion-only — no mesh airtime. The telemetry pushes carry
        no per-packet signal, so this is the honest radio signal we can show."""
        if not self.companion.connected:
            return
        s = await self.mesh.radio_stats()
        if s:
            self.radio = s
            await self._broadcast({"kind": "status", "radio": s})

    async def _connect_mqtt(self):
        pw = cfgmod.resolve_secret(self.cfg.mqtt.password_ref)
        self.ha = HaMqtt(self.cfg.mqtt, pw, self._loop, on_command=self._on_command)
        await self.ha.start()
        self.mqtt = LinkStatus(self.ha.connected.is_set(),
                               f"{self.cfg.mqtt.host}:{self.cfg.mqtt.port}", time.time())

    # ---- sensor setup ---- #
    async def _setup_sensor(self, sc: SensorConfig):
        contact = await self.mesh.resolve(sc.pubkey, sc.name)
        if not contact:
            raise MeshcoreError("node not in the companion's contacts yet (waiting for its advert)")
        rt = SensorRuntime(sc)
        rt.contact = contact
        rt.status.name = sc.name or contact.get("adv_name", "")
        full_pub = contact.get("public_key", sc.pubkey)
        self.sensors[full_pub] = rt
        rt.status.last_location = self.history.last_location(full_pub)   # seed Map position from history (no live push needed)
        keys = [w.type_key for w in sc.watches]
        rt.declared_keys = {k for k in keys if k != "location"}

        if sc.paused:
            # Keep the HA device + entities, but don't establish a subscription.
            if self.ha:
                self.ha.publish_discovery(full_pub, rt.status.name, keys)
                self.ha.publish_sub_state(full_pub, False)
                self._publish_controls(full_pub, rt)
                self.ha.publish_diag(full_pub, rt.status)
            await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
            log.info("sensor %s set up paused (no subscription)", rt.status.name)
            return

        pw = cfgmod.resolve_secret(sc.password_ref)
        if not await self.mesh.login(contact, pw or "", region=sc.region):
            raise MeshcoreError("login got no reply — node unreachable/asleep, or wrong password")
        rt.status.logged_in = True

        res = await self.mesh.subscribe(contact, _eff_cfg(sc))
        rt.status.subscribed = True
        rt.status.scope = res.get("scope")
        self._set_lease(rt, time.time(), res)

        if self.ha:
            self.ha.publish_discovery(full_pub, rt.status.name, keys)
            self.ha.publish_sub_state(full_pub, True)
            self._publish_controls(full_pub, rt)
            self.ha.publish_diag(full_pub, rt.status)
        await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
        await self._emit_subscribed(rt)
        log.info("sensor %s subscribed (scope=%s)", rt.status.name, rt.status.scope)

    # ---- telemetry in ---- #
    async def _on_readings(self, pub_pre: str, readings: list[Reading]):
        rt = self._find(pub_pre)
        if not rt:
            return
        full = rt.contact.get("public_key")
        rt.status.last_heard = time.time()
        await self._mark_reachable(rt, True)   # we just heard from the node
        for r in readings:
            rt.status.last_source = r.source
            if r.source == "push":   # WI-3: a real push confirms the subscription is delivering
                rt.status.confirmed = True
                rt.status.last_push_at = rt.status.last_heard
            if r.hops is not None:
                rt.status.hops = r.hops
            if r.route:
                rt.status.route = r.route
            t = lpp.get(r.type_key)
            if r.type_key == "location" and isinstance(r.value, dict):
                lat = r.value.get("latitude"); lon = r.value.get("longitude")
                if lat is not None and lon is not None:
                    if lat == 0 and lon == 0:
                        rt.status.gps_fix = False
                    else:
                        rt.status.gps_fix = True
                        rt.last_fix_at = time.time()
                if lat is not None and lon is not None and not (lat == 0 and lon == 0):
                    rt.status.last_location = {"lat": lat, "lon": lon, "ts": rt.status.last_heard}
                    acc = None   # the telemetry packet carries no accuracy/HDOP — don't publish a fake gps_accuracy circle
                    extra = {"source": r.source, "scope": rt.status.scope}
                    alt = r.value.get("altitude")
                    if alt is not None:
                        extra["altitude"] = alt
                    if self.ha:
                        self.ha.publish_location(full, lat, lon, acc, extra)
            elif t and t.platform != lpp.PLATFORM_DEVICE_TRACKER:
                # Declare the HA entity the first time we actually see this reading
                # — the node reports its full telemetry, not just the watched keys.
                if self.ha:
                    if r.type_key not in rt.declared_keys:
                        self.ha.publish_reading_entity(full, rt.status.name, r.type_key)
                        rt.declared_keys.add(r.type_key)
                    self.ha.publish_value(full, r.type_key, r.value)
        pinfo = self.mesh.contact_path_now(full)
        rt.status.path_known = pinfo.get("path_known", False)
        lh = self.mesh.last_hop_for_push(pub_pre, time.time())
        if lh:
            rt.status.last_hop = {**lh, "src": "push"}
        # WI-1: this push's path from its OWN frame (observed) when we correlated
        # one — path_len is the real hop count, so a flood push reads "flood · N h"
        # instead of unknown. Fall back to the cached contact path only when no
        # frame correlated, and mark that as inferred (not a fact about this push).
        if lh and lh.get("hops") is not None:
            rt.status.route, rt.status.hops, path_src = lh["route"], lh["hops"], "observed"
        else:
            rt.status.route = "direct" if rt.status.path_known else "flood"
            rt.status.hops = pinfo.get("hops")
            path_src = "inferred"
        rt.status.path_src = path_src
        # persist now that the per-push path AND the correlated last-hop signal are
        # known: both ride with the reading row itself (one object), so the activity
        # log reads them off each row — no render-time stitching.
        self.history.record(full, readings, scope=rt.status.scope,
                            route=rt.status.route, hops=rt.status.hops, path_src=path_src,
                            snr=(lh or {}).get("snr"), rssi=(lh or {}).get("rssi"),
                            hop_src="push" if lh else None)
        rt.status.last_readings = [
            {"type_key": r.type_key, "value": r.value, "source": r.source, "at": r.at}
            for r in readings]
        if self.ha:
            self.ha.publish_diag(full, rt.status)
        await self._broadcast({"kind": "reading", "pubkey": full,
                               "readings": [r.__dict__ for r in readings],
                               "last_hop": rt.status.last_hop,
                               "status": self._sensor_dict(rt)})

    def _should_recover(self, rt: SensorRuntime, at: float) -> bool:
        """WI-4: we just heard an advert (so the node is alive and SOME path exists),
        but our commands are failing on the cached path. Force a re-subscribe if we
        believe it should be subscribed, it is command-unreachable, not paused, and we
        have not already tried within the window. (Pure decision — unit-tested.)"""
        return bool(rt.status.subscribed and rt.status.reachable is False
                    and not rt.cfg.paused
                    and (at - rt.last_recover_at) > RECOVER_THROTTLE_S)

    async def _recover(self, rt: SensorRuntime):
        """Re-login + re-subscribe NOW, over whatever path the advert taught, instead
        of waiting for the renewal timer (which can be hours out on a long lease). Marks
        the lease assumed again (expiry cleared) so the next real push re-confirms it."""
        if rt.cfg.paused or not rt.contact:
            return
        async with rt.lock:
            if rt.cfg.paused:
                return
            full = rt.contact.get("public_key")
            try:
                pw = cfgmod.resolve_secret(rt.cfg.password_ref)
                if not await self.mesh.login(rt.contact, pw or "", region=rt.cfg.region):
                    return
                rt.status.logged_in = True
                res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                rt.status.scope = res.get("scope")
                rt.status.expires_at = None          # treat as a fresh grant -> assumed (WI-3)
                self._set_lease(rt, time.time(), res)
                rt.status.subscribed = True
                rt.backoff, rt.next_retry = 60, 0.0
                if self.ha:
                    self.ha.publish_diag(full, rt.status)
                await self._mark_reachable(rt, True)
                await self._emit_subscribed(rt, "renewed")
                await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
                log.info("recovered subscription for %s over a heard path", rt.status.name)
            except Exception as e:
                log.debug("recover %s failed: %s", rt.status.name, e)

    async def _on_rx(self, e: dict):
        """RX-log firehose. No mesh lock / I/O here: read-only + broadcast."""
        snr, rssi, hops = e.get("snr"), e.get("rssi"), e.get("hops")
        route = e.get("route")
        full = ""
        adv = e.get("adv_key")
        if adv:
            rt = self._find(str(adv).lower()[:12])
            if rt:
                # The node announced itself: its key is IN the packet, so this is an
                # EXACT last-hop (identity-wise) — unlike the push ±3 s heuristic.
                full = rt.contact.get("public_key") or ""
                at = e.get("at") or time.time()
                # WI-2: an advert is inbound — proof of LIVENESS (we heard the node),
                # but NOT of command-reachability (the uplink may still fail). Update
                # last_heard/last_source only; never flip `reachable` from an advert.
                rt.status.last_heard = at
                rt.status.last_source = "advert"
                rt.status.last_hop = {"rssi": rssi, "snr": snr, "route": route,
                                      "hops": hops, "at": at, "src": "advert"}
                # One flood advert reaches us by several paths within seconds; persist
                # the first per window as a row, show later echoes live-only (no dup row).
                echo = (at - rt.last_advert_at) <= ADVERT_LOG_THROTTLE_S
                if not echo:
                    rt.last_advert_at = at
                    if self.ha:   # keep HA's last_heard (liveness) in step, once per window
                        self.ha.publish_diag(full, rt.status)
                # WI-4: the advert proves a path exists — if commands are failing, force a
                # re-subscribe over it now (no mesh I/O here; schedule it as a task).
                if self._should_recover(rt, at):
                    rt.last_recover_at = at
                    await self._broadcast({"kind": "event", "pubkey": full, "event": "recovering",
                                           "detail": "heard an advert — re-subscribing over it", "cat": "control"})
                    asyncio.create_task(self._recover(rt))
                await self._broadcast({"kind": "event", "pubkey": full, "event": "advert",
                                       "detail": "advertised" + (f" \u00b7 {hops}h" if hops is not None else ""),
                                       "cat": "signal", "live": echo, "hop_src": "advert",
                                       "snr": snr, "rssi": rssi, "route": route, "hops": hops})
                await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
        await self._broadcast({"kind": "event", "pubkey": full, "event": "rx",
                               "detail": f"{e.get('ptype')} \u00b7 SNR {snr} \u00b7 RSSI {rssi} \u00b7 {e.get('route')} {hops}h",
                               "cat": "signal", "live": True})

    # ---- commands (HA buttons + UI actions) ---- #
    async def _on_command(self, pub: str, action: str, payload: str = ""):
        rt = self._find(pub)
        if not rt or not rt.contact:
            return
        log.info("command %s for %s", action, rt.status.name)
        if action == "poll":
            await self.poll_sensor(pub)
        elif action == "discover_path":
            await self.discover_path(pub)
        elif action == "subscription":
            await self.set_paused(pub, paused=(payload or "").lower() != "on")
        elif action == "region":
            await self.set_region(pub, payload)
        elif action.startswith("thresh_"):
            try:
                await self.set_threshold(pub, action[len("thresh_"):], float(payload))
            except ValueError:
                log.warning("bad threshold payload %r for %s", payload, action)

    async def poll_sensor(self, pub: str) -> bool:
        rt = self._find(pub)
        if not rt or not rt.contact:
            return False
        # A poll works whether or not we hold a subscription (e.g. while paused),
        # but admin telemetry needs a login first. Announce the REQUEST up front;
        # the readings come back as their own incoming (down) events, source=poll.
        full = rt.contact.get("public_key")
        await self._broadcast({"kind": "event", "pubkey": full,
                               "event": "poll", "detail": "reading requested"})
        if not rt.status.logged_in:
            pw = cfgmod.resolve_secret(rt.cfg.password_ref)
            rt.status.logged_in = await self.mesh.login(rt.contact, pw or "", region=rt.cfg.region)
        readings = await self.mesh.poll(rt.contact, region=rt.cfg.region)
        if readings:
            await self._on_readings(full, readings)
        await self._mark_reachable(rt, bool(readings))
        return bool(readings)

    async def discover_path(self, pub: str) -> bool:
        rt = self._find(pub)
        if not rt or not rt.contact:
            return False
        ok = await self.mesh.discover_path(rt.contact, region=rt.cfg.region)
        await self._broadcast({"kind": "event", "pubkey": rt.contact.get("public_key"),
                               "event": "path", "detail": "path discovery sent" if ok else "failed"})
        return ok

    async def set_paused(self, pub: str, paused: bool) -> bool:
        """Turn a node's subscription off (stop the 24/7 push) or back on.
        Paused nodes keep their HA entities and still answer Request-reading
        polls; the renewal loop leaves them alone so they don't auto-revive."""
        rt = self._find(pub)
        if not rt:
            return False
        async with rt.lock:
            rt.cfg.paused = paused
            rt.status.paused = paused
            if paused:
                rt.next_retry, rt.backoff = 0.0, 60
            cfgmod.save_config(self.cfg)
            full = rt.contact.get("public_key") if rt.contact else rt.cfg.pubkey
            if paused:
                # Log the stop as a request -> reply pair, like subscribe/poll.
                await self._broadcast({"kind": "event", "pubkey": full,
                                       "event": "unsubscribe", "detail": "stop requested"})
                ack = None
                if rt.status.subscribed and rt.contact:
                    ack = await self.mesh.unsubscribe(rt.contact)
                rt.status.subscribed = False
                rt.status.expires_at = None
                rt.status.subscribed_at = None
                rt.status.next_renewal_at = None
                if self.ha:
                    self.ha.publish_sub_state(full, False)
                    self.ha.publish_diag(full, rt.status)
                # No last-hop: same as the subscribe confirmation, an encrypted ack's
                # frame can't be reliably told from other traffic (see _emit_subscribed).
                await self._broadcast({"kind": "event", "pubkey": full, "event": "unsubscribed",
                                       "detail": ("confirmed by node · paused" if ack
                                                  else "no reply · will lapse on its own · paused")})
            else:
                if self.ha:
                    self.ha.publish_sub_state(full, True)
                await self._broadcast({"kind": "event", "pubkey": full,
                                       "event": "resumed", "detail": "subscribing…"})
                if rt.contact:   # (re)subscribe now; the renewal loop also covers this
                    try:
                        if not rt.status.logged_in:
                            pw = cfgmod.resolve_secret(rt.cfg.password_ref)
                            rt.status.logged_in = await self.mesh.login(rt.contact, pw or "", region=rt.cfg.region)
                        if rt.status.logged_in:
                            res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                            rt.status.subscribed = True
                            rt.status.scope = res.get("scope")
                            self._set_lease(rt, time.time(), res)
                            if self.ha:
                                self.ha.publish_diag(full, rt.status)
                            await self._emit_subscribed(rt)
                    except Exception as e:
                        log.warning("resume subscribe failed for %s: %s (renewal will retry)",
                                    rt.status.name, e)
            await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
        return True

    # ---- renewal ---- #
    def _companion_configured(self) -> bool:
        c = self.cfg.companion
        return bool((c.transport == "tcp" and c.host)
                    or (c.transport == "serial" and c.serial_port) or c.transport == "ble")

    async def _try_reconnect_companion(self):
        try:
            await self._connect_companion()
            log.info("companion reconnected; re-establishing sensors")
            for sc in self.cfg.sensors:
                if sc.enabled:
                    self._spawn(self._safe_setup(sc))
        except Exception as e:
            self.companion = LinkStatus(False, str(e))
            log.debug("companion reconnect failed: %s", e)

    def _set_lease(self, rt: SensorRuntime, now: float, res: dict):
        """Record a granted/renewed subscription: subscribed_at, expires_at, next_renewal_at together."""
        st = rt.status
        # WI-3: a FRESH subscribe (expiry was cleared) is only ASSUMED active until a
        # push actually arrives on it; a renewal (expiry already set) keeps confirmed.
        if st.expires_at is None:
            st.confirmed = False
        st.subscribed_at = now
        st.expires_at = now + res.get("expiry_secs", effective_duration(rt.cfg.duration_secs))
        st.next_renewal_at = st.expires_at - renewal_lead(rt.cfg.duration_secs)

    def _schedule_retry(self, rt: SensorRuntime, now: float, deadline: Optional[float] = None):
        delay = rt.backoff
        if deadline is not None and deadline > now:
            # failed inside the renewal window: keep room for another attempt
            # before expiry (the loop ticks every 60 s, so never schedule below that).
            delay = max(60, min(delay, (deadline - now) / 2))
        rt.next_retry = now + delay
        rt.backoff = min(rt.backoff * 2, 900)   # exponential backoff, cap 15 min

    async def _renewal_loop(self):
        while True:
            await asyncio.sleep(60)
            # A crash here must not stop the loop (the done-callback restarts it,
            # but we also guard per-tick so one bad sensor never kills renewal).
            try:
                await self._renew_tick()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("renewal tick failed")

    async def _renew_tick(self):
        # Supervisor: if the companion is down but configured, reconnect and let
        # the re-setup tasks run; resume normal renewal next tick.
        if not self.companion.connected and self._companion_configured():
            await self._try_reconnect_companion()
            return
        now = time.time()
        for rt in list(self.sensors.values()):
            tu = rt.cfg.track_until
            if tu and not rt.cfg.paused and now >= tu:      # tracking window elapsed
                try:
                    full = rt.contact.get("public_key") if rt.contact else rt.cfg.pubkey
                    await self._broadcast({"kind": "event", "pubkey": full, "event": "tracking_ended",
                                           "detail": "tracking window elapsed · auto-paused", "cat": "control"})
                    await self.set_paused(full, True)       # takes rt.lock itself; we hold none
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    log.debug("auto-stop %s failed: %s", rt.status.name, e)
                continue
            try:
                await self._renew_one(rt, now)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.debug("renew %s failed: %s", rt.status.name, e)
        await self._refresh_radio_stats()
        if now - self._last_prune > 3600:      # trim history to 7 days, hourly
            self._last_prune = now
            try:
                self.history.prune()
            except Exception:
                pass

    async def _renew_one(self, rt: SensorRuntime, now: float):
        if not rt.contact or rt.cfg.paused:
            return
        if not rt.status.subscribed and now < rt.next_retry:
            return   # backing off a node that isn't answering
        async with rt.lock:                      # serialize vs set_* config changes
            if rt.cfg.paused:                    # user paused while we waited
                return
            full = rt.contact.get("public_key")
            if not rt.status.subscribed:
                try:
                    pw = cfgmod.resolve_secret(rt.cfg.password_ref)
                    if await self.mesh.login(rt.contact, pw or "", region=rt.cfg.region):
                        rt.status.logged_in = True
                        res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                        rt.status.subscribed = True
                        rt.status.scope = res.get("scope")
                        self._set_lease(rt, now, res)
                        if self.ha:
                            self.ha.publish_discovery(full, rt.status.name,
                                                      [w.type_key for w in rt.cfg.watches])
                            self._publish_controls(full, rt)
                        rt.backoff, rt.next_retry = 60, 0.0
                        log.info("sensor %s came online — subscribed", rt.status.name)
                        await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
                        await self._emit_subscribed(rt)
                        await self._mark_reachable(rt, True)
                    else:
                        self._schedule_retry(rt, now)
                        await self._mark_reachable(rt, False)
                except Exception as e:
                    log.debug("retry setup %s: %s", rt.status.name, e)
                    self._schedule_retry(rt, now)
                    await self._mark_reachable(rt, False)
                return
            # subscribed — renew before expiry
            if not rt.status.expires_at:
                return
            if now <= rt.status.expires_at - renewal_lead(rt.cfg.duration_secs):
                return
            try:
                res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                self._set_lease(rt, now, res)
                if self.ha:
                    self.ha.publish_diag(full, rt.status)
                log.info("renewed subscription for %s", rt.status.name)
                await self._emit_subscribed(rt, "renewed")
                await self._mark_reachable(rt, True)
            except Exception as e:
                log.warning("renew failed for %s: %s; re-login", rt.status.name, e)
                pw = cfgmod.resolve_secret(rt.cfg.password_ref)
                relogged = await self.mesh.login(rt.contact, pw or "", region=rt.cfg.region)
                if relogged:
                    try:
                        res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                        self._set_lease(rt, now, res)
                        if self.ha:
                            self.ha.publish_diag(full, rt.status)
                        await self._mark_reachable(rt, True)
                        return
                    except Exception:
                        pass
                # couldn't renew — drop to re-setup path with backoff
                rt.status.subscribed = False
                rt.backoff = 60    # renewal failure: retry soon, not at an inherited long backoff
                self._schedule_retry(rt, now, deadline=rt.status.expires_at)
                await self._mark_reachable(rt, False)

    # ---- API surface ---- #
    async def add_sensor(self, sc: SensorConfig):
        self.cfg.sensors = [s for s in self.cfg.sensors if s.pubkey != sc.pubkey] + [sc]
        cfgmod.save_config(self.cfg)
        await self._setup_sensor(sc)

    async def remove_sensor(self, pub: str) -> bool:
        p0 = (pub or "").lower()
        if len(p0) < 8 or len([s for s in self.cfg.sensors if s.pubkey.lower().startswith(p0) or p0.startswith(s.pubkey[:12].lower())]) != 1:
            return False        # too short / unknown / ambiguous -> refuse before touching anything
        rt = self._find(pub)
        if rt and rt.contact:
            await self.mesh.unsubscribe(rt.contact)
            keys = list({w.type_key for w in rt.cfg.watches} | rt.declared_keys)
            if self.ha:
                self.ha.remove_discovery(rt.contact.get("public_key"), keys)
            self.sensors.pop(rt.contact.get("public_key"), None)
        p = (pub or "").lower()
        hits = [s for s in self.cfg.sensors
                if s.pubkey.lower().startswith(p) or p.startswith(s.pubkey[:12].lower())]
        self.cfg.sensors = [s for s in self.cfg.sensors if s is not hits[0]]
        cfgmod.save_config(self.cfg)
        return True

    async def set_watches(self, pub: str, watches, region=None, duration_secs=None, track_until=_UNSET):
        rt = self._find(pub)
        if not rt:
            return
        async with rt.lock:
            old_keys = {w.type_key for w in rt.cfg.watches}
            rt.cfg.watches = watches
            if region is not None:
                rt.cfg.region = region.strip()
            if duration_secs is not None:
                rt.cfg.duration_secs = effective_duration(duration_secs)
            if track_until is not _UNSET:                  # None clears the window
                rt.cfg.track_until = track_until
            rt.status.budget_used = lpp.budget_used([w.type_key for w in watches])
            cfgmod.save_config(self.cfg)
            full = rt.contact.get("public_key") if rt.contact else rt.cfg.pubkey
            # Re-subscribe over the mesh unless paused (then just persist + refresh HA).
            if rt.contact and not rt.cfg.paused:
                res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                rt.status.subscribed = True
                rt.status.scope = res.get("scope")
                self._set_lease(rt, time.time(), res)
            if self.ha and rt.contact:
                self.ha.publish_discovery(full, rt.status.name, [w.type_key for w in watches])
                self._publish_controls(full, rt)
                for k in (old_keys - {w.type_key for w in watches}):   # drop stale controls
                    self.ha.remove_watch_control(full, k)
            trg = ", ".join(f"{w.type_key} {'move ≥' if w.type_key=='location' else 'Δ ≥'} {w.threshold:g}"
                            for w in watches) or "no triggers"
            resub = bool(rt.contact) and not rt.cfg.paused
            detail = (f"re-subscribed · {trg}" if resub else f"saved (paused) · {trg}")
            if region is not None:
                detail += f" · region {rt.cfg.region or 'default'}"
            if duration_secs is not None:
                detail += f" · lease {rt.cfg.duration_secs}s"
            if track_until is not _UNSET:
                detail += (" · tracking indefinitely" if track_until is None else
                           " · track until " + time.strftime("%Y-%m-%d %H:%M", time.localtime(track_until)))
            await self._broadcast({"kind": "event", "pubkey": full, "event": "subscribe", "detail": detail})
            if resub and rt.status.subscribed:
                await self._emit_subscribed(rt)
            await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})

    async def set_region(self, pub: str, region: str) -> bool:
        """Change the flood scope a node's traffic uses, and re-subscribe so the
        new scope takes effect (the subscribe is sent under it)."""
        rt = self._find(pub)
        if not rt:
            return False
        async with rt.lock:
            rt.cfg.region = (region or "").strip()
            cfgmod.save_config(self.cfg)
            full = rt.contact.get("public_key") if rt.contact else rt.cfg.pubkey
            if self.ha:
                self.ha.publish_region_state(full, rt.cfg.region)
            if rt.contact and not rt.cfg.paused:
                try:
                    res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                    rt.status.subscribed = True
                    rt.status.scope = res.get("scope")
                    self._set_lease(rt, time.time(), res)
                except Exception as e:
                    log.warning("re-subscribe after region change failed for %s: %s", rt.status.name, e)
            await self._broadcast({"kind": "event", "pubkey": full, "event": "region",
                                   "detail": f"region → {rt.cfg.region or 'default'}"})
            if rt.contact and not rt.cfg.paused and rt.status.subscribed:
                await self._emit_subscribed(rt)
            await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
        return True

    async def set_threshold(self, pub: str, key: str, value: float) -> bool:
        """Change one watch's push threshold and re-subscribe over the mesh."""
        rt = self._find(pub)
        if not rt:
            return False
        if not any(w.type_key == key for w in rt.cfg.watches):
            return False
        async with rt.lock:
            for w in rt.cfg.watches:
                if w.type_key == key:
                    w.threshold = value
            cfgmod.save_config(self.cfg)
            full = rt.contact.get("public_key") if rt.contact else rt.cfg.pubkey
            if self.ha:
                self.ha.publish_threshold_state(full, key, value)
            if rt.contact and not rt.cfg.paused:
                try:
                    res = await self.mesh.subscribe(rt.contact, _eff_cfg(rt.cfg))
                    self._set_lease(rt, time.time(), res)
                except Exception as e:
                    log.warning("re-subscribe after threshold change failed for %s: %s", rt.status.name, e)
            op = "move ≥" if key == "location" else "Δ ≥"
            resub = bool(rt.contact) and not rt.cfg.paused
            await self._broadcast({"kind": "event", "pubkey": full, "event": "threshold",
                                   "detail": f"{key} {op} {value:g}" + (" · re-subscribed" if resub else " · saved (paused)")})
            if resub and rt.status.subscribed:
                await self._emit_subscribed(rt)
            await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})
        return True

    def _publish_controls(self, full: str, rt: SensorRuntime):
        """Push the current region + threshold values to their HA control entities."""
        if not self.ha:
            return
        self.ha.publish_region_state(full, rt.cfg.region)
        self.ha.publish_reach(full, rt.status.reachable)
        for w in rt.cfg.watches:
            self.ha.publish_threshold_state(full, w.type_key, w.threshold)

    async def _emit_subscribed(self, rt: SensorRuntime, event: str = "subscribed"):
        """Emit the subscribe confirmation — the node's own reply (its
        telemetry_subscribe returned an expiry). Rendered as an incoming (down)
        event, so the log reads request -> reply, not just the request."""
        import datetime
        full = rt.contact.get("public_key") if rt.contact else rt.cfg.pubkey
        when = (datetime.datetime.fromtimestamp(rt.status.expires_at).strftime("%H:%M")
                if rt.status.expires_at else "?")
        # No last-hop here on purpose: a subscribe/renew reply is encrypted (no sender
        # id) and arrives after a round-trip, so the RX-log frame it maps to can't be
        # told apart from other mesh traffic — every attempt grabbed another node's
        # packet. Showing a wrong dBm is worse than none; signal stays on pushes
        # (simultaneous frame) and adverts (keyed), which ARE attributable.
        await self._broadcast({"kind": "event", "pubkey": full, "event": event,
                               "detail": f"confirmed by node · renews {when}"})

    async def _mark_reachable(self, rt: SensorRuntime, ok: bool):
        """Track reachability from mesh round-trips. Silence alone is normal in
        push mode, so this only flips on *failed* exchanges (or a fresh success),
        not on quiet — a node goes 'out of range' after repeated no-replies."""
        changed = False
        if ok:
            rt.fail_count = 0
            if not rt.status.reachable:
                rt.status.reachable = True
                rt.status.unreachable_since = None
                changed = True
        else:
            rt.fail_count += 1
            if rt.fail_count >= 2 and rt.status.reachable:
                rt.status.reachable = False
                rt.status.unreachable_since = time.time()
                changed = True
        if changed:
            full = rt.contact.get("public_key") if rt.contact else rt.cfg.pubkey
            if self.ha:
                self.ha.publish_reach(full, rt.status.reachable)
            # Report the observed fact (commands answering or not), not a guessed
            # cause like "out of range" — see reliability-plan principle 5.
            ev = ("online", "commands answering again") if rt.status.reachable else \
                 ("offline", "no reply to commands")
            await self._broadcast({"kind": "event", "pubkey": full, "event": ev[0], "detail": ev[1]})
            await self._broadcast({"kind": "sensor", "sensor": self._sensor_dict(rt)})

    async def list_contacts(self):
        if not self.companion.connected:
            return []
        return await self.mesh.list_contacts()

    async def test_companion(self, comp) -> dict:
        probe = MeshcoreClient()
        try:
            info = await asyncio.wait_for(probe.connect(comp), timeout=25)
            return {"ok": True, "detail": self._fmt_self_info(info), "self_info": info}
        except Exception as e:
            return {"ok": False, "detail": str(e)}
        finally:
            await probe.disconnect()

    async def test_mqtt(self, mcfg, password) -> dict:
        probe = HaMqtt(mcfg, password, self._loop)
        try:
            await asyncio.wait_for(probe.start(), timeout=20)
            ok = probe.connected.is_set()
            return {"ok": ok, "detail": f"{mcfg.host}:{mcfg.port}" if ok else "could not connect"}
        except Exception as e:
            return {"ok": False, "detail": str(e)}
        finally:
            probe.stop()

    async def apply_connections(self, comp, mcfg):
        """Persist new companion/mqtt settings and reconnect."""
        self.cfg.companion = comp
        self.cfg.mqtt = mcfg
        cfgmod.save_config(self.cfg)
        if self.ha:
            self.ha.stop()
        await self.mesh.disconnect()
        self.sensors.clear()
        await self.start()

    def status(self) -> dict:
        return {
            "companion": self.companion.__dict__,
            "mqtt": self.mqtt.__dict__,
            "radio": self.radio,
            "sensors": [self._sensor_dict(rt) for rt in self.sensors.values()],
        }

    # ---- ws bus ---- #
    def ws_subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=200)
        self._ws.add(q)
        return q

    def ws_unsubscribe(self, q):
        self._ws.discard(q)

    async def _broadcast(self, ev: dict):
        # Persist outgoing/control events (poll, subscribe, region, paused…) so the
        # per-node event log survives reloads — readings go to the readings table.
        if ev.get("kind") == "event":
            ev.setdefault("cat", "control")
        # never persisted: the raw firehose, and advert echoes already logged this window
        live = ev.get("live") or (ev.get("cat") == "signal" and ev.get("event") == "rx")
        if ev.get("kind") == "event" and ev.get("pubkey") and not live:
            try:
                self.history.record_event(ev["pubkey"], ev.get("event", ""), ev.get("detail", ""),
                                          snr=ev.get("snr"), rssi=ev.get("rssi"),
                                          route=ev.get("route"), hops=ev.get("hops"),
                                          hop_src=ev.get("hop_src"))
            except Exception:
                pass
        for q in list(self._ws):
            try:
                q.put_nowait(ev)
            except asyncio.QueueFull:
                pass

    # ---- helpers ---- #
    def _find(self, pub: str) -> Optional[SensorRuntime]:
        if pub in self.sensors:
            return self.sensors[pub]
        p = (pub or "").lower()
        if len(p) < 8:
            return None
        hits = [rt for full, rt in self.sensors.items()
                if full.lower().startswith(p) or p.startswith(full[:12].lower())]
        return hits[0] if len(hits) == 1 else None   # ambiguous -> refuse

    def _sensor_dict(self, rt: SensorRuntime) -> dict:
        d = rt.status.__dict__.copy()
        d["watches"] = [{"type_key": w.type_key, "threshold": w.threshold} for w in rt.cfg.watches]
        d["role"] = rt.cfg.role
        d["region"] = rt.cfg.region
        d["track_until"] = rt.cfg.track_until
        d["duration_secs"] = rt.cfg.duration_secs
        # a fix we haven't re-confirmed for ~2 read-cycles is "unknown", not "ok"
        if d.get("gps_fix") and rt.last_fix_at and time.time() - rt.last_fix_at > GPS_FIX_WINDOW:
            d["gps_fix"] = None
        return d

    @staticmethod
    def _fmt_self_info(info: dict, comp=None) -> str:
        info = info or {}
        endpoint = ""
        if comp is not None:
            if comp.transport == "tcp":
                endpoint = f"{comp.host}:{comp.port}"
            elif comp.transport == "serial":
                endpoint = comp.serial_port or "serial"
            elif comp.transport == "ble":
                endpoint = comp.ble_address or "BLE"
        parts = [info.get("name") or info.get("model") or "companion"]
        if endpoint:
            parts.append(endpoint)
        if info.get("radio_freq"):
            parts.append(f"{info['radio_freq']} MHz SF{info.get('radio_sf','?')}")
        ver = info.get("ver") or info.get("fw_build")
        if ver:
            parts.append(f"fw {ver}")
        return " · ".join(parts)
