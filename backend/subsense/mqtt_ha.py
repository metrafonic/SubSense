"""Home Assistant MQTT Discovery publisher.

Per node (one HA device) SubSense publishes:
  * device_tracker   — when location is watched (lat/lon/gps_accuracy via attrs)
  * sensor           — one per watched non-location reading (device_class/unit)
  * button           — "Request reading" (poll)
  * diagnostics      — route/hops/scope/last-heard/subscription (sensors,
                       entity_category=diagnostic)

Topic scheme (base_topic defaults to "subsense"):
  <disc>/<platform>/<obj>/config      retained discovery
  <base>/<pub>/tracker                device_tracker attributes (lat/lon/acc)
  <base>/<pub>/state/<key>            watched reading state
  <base>/<pub>/diag/<name>           diagnostic state
  <base>/<pub>/cmd/<action>          command topic SubSense SUBSCRIBES to

Availability is a single topic, <base>/bridge/status (the LWT): when SubSense
goes away every entity goes unavailable. A quiet-but-alive node stays available
— its reachability is the separate 'Reachable' binary_sensor.

The command subscribe is why the MQTT user needs read on "<base>/+/cmd/#".
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from typing import Awaitable, Callable, Optional

import paho.mqtt.client as mqtt

from . import lpp
from .models import MqttConfig, SensorStatus

log = logging.getLogger("subsense.mqtt")

CommandCb = Callable[[str, str, str], Awaitable[None]]   # (pubkey, action, payload)

_DIAG = [  # (name, device_class, unit)
    ("route", None, None),
    ("hops", None, None),
    ("scope", None, None),
    ("last_heard", "timestamp", None),
    ("subscription", None, None),
]


def _slug(s: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_]+", "_", (s or "")).strip("_").lower() or "node"


class HaMqtt:
    def __init__(self, cfg: MqttConfig, password: Optional[str],
                 loop: asyncio.AbstractEventLoop, on_command: Optional[CommandCb] = None):
        self.cfg = cfg
        self.loop = loop
        self.on_command = on_command
        self.base = cfg.base_topic.rstrip("/")
        self.disc = cfg.discovery_prefix.rstrip("/")
        self.connected = asyncio.Event()
        self.c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="subsense")
        if cfg.username:
            self.c.username_pw_set(cfg.username, password or None)
        if cfg.tls:
            self.c.tls_set()
        self.c.will_set(f"{self.base}/bridge/status", "offline", qos=1, retain=True)
        self.c.on_connect = self._on_connect
        self.c.on_message = self._on_message

    # ---- lifecycle ---- #
    def _on_connect(self, c, u, flags, reason, props=None):
        if reason == 0:
            log.info("MQTT connected %s:%s", self.cfg.host, self.cfg.port)
            c.publish(f"{self.base}/bridge/status", "online", qos=1, retain=True)
            c.subscribe(f"{self.base}/+/cmd/#", qos=1)
            self.loop.call_soon_threadsafe(self.connected.set)
        else:
            log.error("MQTT connect failed: %s", reason)

    def _on_message(self, c, u, msg):
        m = re.match(rf"^{re.escape(self.base)}/([^/]+)/cmd/([^/]+)$", msg.topic)
        if not m or not self.on_command:
            return
        pub, action = m.group(1), m.group(2)
        payload = msg.payload.decode(errors="replace").strip()
        asyncio.run_coroutine_threadsafe(self.on_command(pub, action, payload), self.loop)

    async def start(self):
        self.c.connect_async(self.cfg.host, int(self.cfg.port), 60)
        self.c.loop_start()
        try:
            await asyncio.wait_for(self.connected.wait(), timeout=30)
        except asyncio.TimeoutError:
            log.warning("MQTT not connected yet; retrying in background")

    def stop(self):
        try:
            info = self.c.publish(f"{self.base}/bridge/status", "offline", qos=1, retain=True)
            try:
                info.wait_for_publish(timeout=2)   # flush before we tear down
            except Exception:
                pass
            self.c.disconnect()                    # send DISCONNECT, then stop the loop
            self.c.loop_stop()
        except Exception:
            pass

    # ---- helpers ---- #
    def _obj(self, pub: str, suffix: str = "") -> str:
        # HA object-id prefix follows the base topic so the discovery object and
        # its state/command topics always share one namespace (default "subsense").
        o = f"{_slug(self.base)}_{pub[:12]}"
        return f"{o}_{suffix}" if suffix else o

    def _device(self, pub: str, name: str) -> dict:
        return {"identifiers": [self._obj(pub)], "name": name or f"MeshCore {pub[:8]}",
                "manufacturer": "MeshCore", "model": "SubSense node"}

    def _common(self, dev: dict) -> dict:
        """Fields every entity config shares: the device, has_entity_name (so HA
        builds entity_ids as <device>_<name> and avoids cross-node collisions),
        and availability tied to the bridge LWT so a SubSense crash (or clean
        shutdown) marks every entity unavailable. Per-node reachability is a
        separate 'Reachable' binary_sensor on purpose: in push mode silence is
        normal, so a quiet node must NOT pull its own last-known location/battery
        offline — only SubSense going away does that."""
        return {
            "device": dev,
            "has_entity_name": True,
            "availability_topic": f"{self.base}/bridge/status",
            "payload_available": "online",
            "payload_not_available": "offline",
        }

    def _pub(self, topic, payload, retain=True):
        if not isinstance(payload, str):
            payload = json.dumps(payload)
        self.c.publish(topic, payload, qos=1, retain=retain)

    # ---- discovery ---- #
    def publish_discovery(self, pub: str, name: str, watch_keys: list[str]):
        dev = self._device(pub, name)
        common = self._common(dev)

        # device_tracker (location)
        if "location" in watch_keys:
            self._pub(f"{self.disc}/device_tracker/{self._obj(pub,'location')}/config", {
                "name": "Location", "unique_id": self._obj(pub, "location"),
                "json_attributes_topic": f"{self.base}/{pub}/tracker",
                "source_type": "gps", **common})

        # one sensor per watched non-location reading
        for key in watch_keys:
            self._declare_reading(pub, common, key)

        # flood region (text) — which scope this node's traffic floods under
        self._pub(f"{self.disc}/text/{self._obj(pub,'region')}/config", {
            "name": "Flood region", "unique_id": self._obj(pub, "region"),
            "command_topic": f"{self.base}/{pub}/cmd/region",
            "state_topic": f"{self.base}/{pub}/region_state",
            "min": 0, "max": 30, "mode": "text", "entity_category": "config",
            "icon": "mdi:map-marker-radius", **common})

        # one number per watched reading — its push threshold (re-subscribes on change)
        for key in watch_keys:
            t = lpp.get(key)
            if not t:
                continue
            loc = key == "location"
            cfg = {"name": "Move threshold" if loc else f"{t.label.capitalize()} threshold",
                   "unique_id": self._obj(pub, f"thresh_{key}"),
                   "command_topic": f"{self.base}/{pub}/cmd/thresh_{key}",
                   "state_topic": f"{self.base}/{pub}/thresh_{key}_state",
                   "min": 0, "max": 100000 if loc else 10000, "step": 1 if loc else 0.1,
                   "mode": "box", "entity_category": "config",
                   "icon": "mdi:tune-variant", **common}
            unit = "m" if loc else t.unit
            if unit:
                cfg["unit_of_measurement"] = unit
            self._pub(f"{self.disc}/number/{self._obj(pub,'thresh_'+key)}/config", cfg)

        # subscription switch (turn the 24/7 push on/off)
        self._pub(f"{self.disc}/switch/{self._obj(pub,'subscription')}/config", {
            "name": "Subscription", "unique_id": self._obj(pub, "subscription"),
            "command_topic": f"{self.base}/{pub}/cmd/subscription",
            "state_topic": f"{self.base}/{pub}/sub_state",
            "payload_on": "on", "payload_off": "off", "state_on": "on", "state_off": "off",
            "icon": "mdi:cloud-sync", **common})

        # request-reading button (on-demand poll)
        self._pub(f"{self.disc}/button/{self._obj(pub,'poll')}/config", {
            "name": "Request reading", "unique_id": self._obj(pub, "poll"),
            "command_topic": f"{self.base}/{pub}/cmd/poll", "payload_press": "press",
            "icon": "mdi:radio-tower", **common})

        # diagnostics
        for dname, dclass, unit in _DIAG:
            cfg = {"name": dname.replace("_", " ").capitalize(),
                   "unique_id": self._obj(pub, f"diag_{dname}"),
                   "state_topic": f"{self.base}/{pub}/diag/{dname}",
                   "entity_category": "diagnostic", **common}
            if dclass:
                cfg["device_class"] = dclass
            if unit:
                cfg["unit_of_measurement"] = unit
            self._pub(f"{self.disc}/sensor/{self._obj(pub,'diag_'+dname)}/config", cfg)

        # reachability (connectivity) — ON while mesh round-trips succeed
        self._pub(f"{self.disc}/binary_sensor/{self._obj(pub,'reach')}/config", {
            "name": "Reachable", "unique_id": self._obj(pub, "reach"),
            "state_topic": f"{self.base}/{pub}/reach", "payload_on": "ON", "payload_off": "OFF",
            "device_class": "connectivity", "entity_category": "diagnostic", **common})

    def _declare_reading(self, pub, common, key):
        t = lpp.get(key)
        if not t or key == "location" or t.platform == lpp.PLATFORM_DEVICE_TRACKER:
            return
        cfg = {"name": t.label.capitalize(), "unique_id": self._obj(pub, key),
               "state_topic": f"{self.base}/{pub}/state/{key}", **common}
        if t.platform == "binary_sensor":          # match publish_value's ON/OFF
            cfg["payload_on"], cfg["payload_off"] = "ON", "OFF"
        if t.device_class:
            cfg["device_class"] = t.device_class
        if t.unit:
            cfg["unit_of_measurement"] = t.unit
        if t.state_class:
            cfg["state_class"] = t.state_class
        self._pub(f"{self.disc}/{t.platform}/{self._obj(pub,key)}/config", cfg)

    def publish_reading_entity(self, pub, name, key):
        """Declare a sensor entity for a reading the node actually reports, even
        when it isn't in the watch set — the node pushes its full telemetry, so
        voltage/temperature should surface in HA alongside the watched value."""
        self._declare_reading(pub, self._common(self._device(pub, name)), key)

    def remove_discovery(self, pub: str, keys: list[str]):
        """Publish empty configs to delete the device's entities. `keys` should
        cover every reading entity declared (watched + observed)."""
        objs = [("device_tracker", "location")] if "location" in keys else []
        for key in keys:
            t = lpp.get(key)
            if t and key != "location":
                objs.append((t.platform, key))
            objs.append(("number", f"thresh_{key}"))
        objs += [("text", "region"), ("switch", "subscription"),
                 ("button", "poll"), ("button", "discover_path"),
                 ("binary_sensor", "reach")]
        objs += [("sensor", f"diag_{d[0]}") for d in _DIAG]
        objs += [("sensor", "diag_signal"), ("sensor", "diag_snr")]   # legacy cleanup
        for platform, suffix in objs:
            self.c.publish(f"{self.disc}/{platform}/{self._obj(pub,suffix)}/config", "", qos=1, retain=True)
        # Clear the retained STATE topics too, so HA doesn't resurrect stale
        # values if the node is re-added later.
        states = [f"{self.base}/{pub}/{s}" for s in ("tracker", "avail", "sub_state",
                                                     "region_state", "reach")]
        for key in keys:
            states += [f"{self.base}/{pub}/state/{key}", f"{self.base}/{pub}/thresh_{key}_state"]
        states += [f"{self.base}/{pub}/diag/{d[0]}" for d in _DIAG]
        for tpc in states:
            self.c.publish(tpc, "", qos=1, retain=True)

    def remove_watch_control(self, pub: str, key: str):
        """Remove a watch's control + sensor entities when that watch is dropped."""
        self.c.publish(f"{self.disc}/number/{self._obj(pub,'thresh_'+key)}/config", "", qos=1, retain=True)
        self.c.publish(f"{self.base}/{pub}/thresh_{key}_state", "", qos=1, retain=True)
        if key == "location":
            self.c.publish(f"{self.disc}/device_tracker/{self._obj(pub,'location')}/config", "", qos=1, retain=True)
            self.c.publish(f"{self.base}/{pub}/tracker", "", qos=1, retain=True)

    # ---- state ---- #
    def publish_location(self, pub: str, lat: float, lon: float, acc, extra=None):
        attrs = {"latitude": round(lat, 6), "longitude": round(lon, 6)}
        if acc is not None:
            attrs["gps_accuracy"] = acc
        if extra:
            attrs.update(extra)
        self._pub(f"{self.base}/{pub}/tracker", attrs)

    def publish_value(self, pub: str, key: str, value):
        t = lpp.get(key)
        if t and t.platform == "binary_sensor":   # HA binary_sensor wants ON/OFF
            value = "ON" if value else "OFF"
        self._pub(f"{self.base}/{pub}/state/{key}", value)

    def publish_sub_state(self, pub: str, on: bool):
        """Reflect subscription on/off to the HA switch state topic."""
        self._pub(f"{self.base}/{pub}/sub_state", "on" if on else "off")

    def publish_region_state(self, pub: str, region: str):
        self._pub(f"{self.base}/{pub}/region_state", region or "")

    def publish_reach(self, pub: str, reachable: bool):
        self._pub(f"{self.base}/{pub}/reach", "ON" if reachable else "OFF")

    def publish_threshold_state(self, pub: str, key: str, value):
        self._pub(f"{self.base}/{pub}/thresh_{key}_state", value)

    def publish_diag(self, pub: str, status: SensorStatus):
        import datetime
        def iso(ts):
            return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat() if ts else ""
        vals = {
            "route": status.route or "",
            "hops": status.hops if status.hops is not None else "",
            "scope": status.scope or "",
            "last_heard": iso(status.last_heard),
            "subscription": (f"active, renews {iso(status.expires_at)}" if status.subscribed else "inactive"),
        }
        for k, v in vals.items():
            self._pub(f"{self.base}/{pub}/diag/{k}", str(v))
