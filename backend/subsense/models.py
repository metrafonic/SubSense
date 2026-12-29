"""
Config and runtime models for SubSense.

Config is persisted to /data/config.json; secrets (sensor + mqtt passwords) are
kept out of it and injected from a secrets file or the environment. Runtime
models (status, readings) are never persisted — they describe live state for the
API/WebSocket.
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
from typing import Optional, Literal
import time

Transport = Literal["serial", "ble", "tcp"]
Role = Literal["admin", "readonly"]
Provenance = Literal["push", "poll", "path"]


# ----------------------------- config ------------------------------------- #
@dataclass
class CompanionConfig:
    transport: Transport = "tcp"
    host: Optional[str] = None            # tcp
    port: Optional[int] = None            # tcp
    serial_port: Optional[str] = None     # serial
    baud: int = 115200
    ble_address: Optional[str] = None     # ble
    ble_pin: Optional[str] = None


@dataclass
class MqttConfig:
    host: str = "localhost"
    port: int = 1883
    username: Optional[str] = None
    password_ref: str = "env:MQTT_PASSWORD"   # resolved at runtime, never stored raw
    tls: bool = False
    discovery_prefix: str = "homeassistant"
    base_topic: str = "subsense"               # our own namespace (state + cmd)


@dataclass
class Watch:
    """One reading the subscriber asks the node to push on change.
    `type_key` is an lpp.LppType key; `threshold` is in that reading's natural
    unit (metres for location, volts for voltage, ...)."""
    type_key: str
    threshold: float


@dataclass
class SensorConfig:
    pubkey: str                            # full or prefix; identity of the node
    name: str = ""
    role: Role = "admin"
    password_ref: str = ""                 # env:/secret: reference, never raw
    watches: list[Watch] = field(default_factory=list)
    duration_secs: int = 3600              # subscription lifetime; renewed before expiry
    enabled: bool = True
    paused: bool = False                   # user turned the subscription off (no 24/7 push)
    region: str = ""                       # flood scope for this node's traffic ("" = companion default)


@dataclass
class WebAuthConfig:
    enabled: bool = False                  # off until a password is set
    password_hash: Optional[str] = None    # pbkdf2; set when enabled


@dataclass
class AppConfig:
    companion: CompanionConfig = field(default_factory=CompanionConfig)
    mqtt: MqttConfig = field(default_factory=MqttConfig)
    sensors: list[SensorConfig] = field(default_factory=list)
    web_auth: WebAuthConfig = field(default_factory=WebAuthConfig)
    version: int = 1

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "AppConfig":
        comp = CompanionConfig(**d.get("companion", {}))
        mqtt = MqttConfig(**d.get("mqtt", {}))
        web = WebAuthConfig(**d.get("web_auth", {}))
        sensors = []
        for s in d.get("sensors", []):
            watches = [Watch(**w) for w in s.get("watches", [])]
            s = {**s, "watches": watches}
            sensors.append(SensorConfig(**s))
        return cls(companion=comp, mqtt=mqtt, sensors=sensors, web_auth=web,
                   version=d.get("version", 1))


# ----------------------------- runtime ------------------------------------ #
@dataclass
class LinkStatus:
    connected: bool = False
    detail: str = ""                       # self-info / broker string
    since: Optional[float] = None


@dataclass
class Reading:
    """A decoded value with full provenance — the UI never has to guess how it
    arrived."""
    channel: int
    type_key: str
    value: object
    source: Provenance                     # push | poll | path
    at: float = field(default_factory=time.time)
    rssi: Optional[int] = None
    snr: Optional[float] = None
    hops: Optional[int] = None
    route: Optional[str] = None            # direct | flood
    scope: Optional[str] = None            # region name


@dataclass
class SensorStatus:
    pubkey: str
    name: str
    logged_in: bool = False
    subscribed: bool = False
    paused: bool = False                    # subscription turned off by the user
    reachable: bool = True                  # last mesh round-trips succeeded (not out of range)
    unreachable_since: Optional[float] = None
    scope: Optional[str] = None
    expires_at: Optional[float] = None     # subscription expiry
    last_heard: Optional[float] = None
    last_source: Optional[Provenance] = None
    path_known: bool = False
    rssi: Optional[int] = None
    snr: Optional[float] = None
    hops: Optional[int] = None
    route: Optional[str] = None
    budget_used: int = 0                    # min_deltas bytes in use (of 14)
    last_readings: list = field(default_factory=list)   # decoded values for the UI
