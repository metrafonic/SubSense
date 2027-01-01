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
Provenance = Literal["push", "poll", "path", "advert"]

MAX_DURATION_SECS = 65535 # firmware timeout_secs is 2 bytes (~18.2 h)
MIN_DURATION_SECS = 600   # shortest subscription lease we will request (doc §3/§6)

# Map view basemap: MapLibre GL style URLs, per theme. Default to Carto's free,
# no-API-key vector styles (neutral grayscale, matches the app theme). User-
# overridable in Settings; "" = no basemap (markers on a plain background).
CARTO_LIGHT = "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json"
CARTO_DARK = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json"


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
    track_until: Optional[float] = None    # epoch s: auto-pause when this passes (None = indefinite)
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
    default_region: str = ""                             # pre-fill for new subscriptions
    default_duration_secs: int = 3600                    # default lease length
    default_track_window_hours: Optional[float] = None   # default tracking window (None = indefinite)
    map_style_light: str = CARTO_LIGHT                   # Map view basemap (light theme), MapLibre style URL
    map_style_dark: str = CARTO_DARK                     # Map view basemap (dark theme)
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
                   default_region=d.get("default_region", ""),
                   default_duration_secs=d.get("default_duration_secs", 3600),
                   default_track_window_hours=d.get("default_track_window_hours"),
                   map_style_light=d.get("map_style_light", CARTO_LIGHT),
                   map_style_dark=d.get("map_style_dark", CARTO_DARK),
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
    confirmed: bool = False                 # a push has actually arrived on the current subscription
    last_push_at: Optional[float] = None    # last push-source reading (subscription delivery evidence)
    paused: bool = False                    # subscription turned off by the user
    track_until: Optional[float] = None     # tracking window end (epoch s) or None
    duration_secs: int = 3600               # lease length
    reachable: bool = True                  # last mesh round-trips succeeded (not out of range)
    unreachable_since: Optional[float] = None
    scope: Optional[str] = None
    expires_at: Optional[float] = None     # subscription expiry
    subscribed_at: Optional[float] = None  # when the current lease was granted/renewed
    next_renewal_at: Optional[float] = None  # expires_at - renewal lead
    gps_fix: Optional[bool] = None         # True/False from location 0,0 check; None = never seen
    last_heard: Optional[float] = None
    last_source: Optional[Provenance] = None
    path_known: bool = False
    rssi: Optional[int] = None
    snr: Optional[float] = None
    hops: Optional[int] = None
    route: Optional[str] = None
    path_src: Optional[str] = None          # observed (this push's frame) | inferred (cached path)
    last_hop: Optional[dict] = None         # {rssi,snr,route,hops,at,src: advert|push}
    budget_used: int = 0                    # min_deltas bytes in use (of 14)
    last_readings: list = field(default_factory=list)   # decoded values for the UI
    last_location: Optional[dict] = None    # {lat,lon,ts} last known fix (live or seeded from history) — powers the Map view without per-node history fetches
