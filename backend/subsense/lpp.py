"""
LPP type registry, min_deltas byte-budget, and Home Assistant entity mapping.

This is the single source of truth for SubSense's protocol conformance. The sizes
and the 14-byte cap come straight from the MeshCore sensor firmware
(src/helpers/sensors/LPPDataHelpers.h -> getDataSize, and ClientACL.h ->
min_deltas[14]); the per-subscriber subscription can carry at most 14 bytes of
deltas, and each watch costs 2 + getDataSize(type).

We delegate the actual wire encoding of a subscription to meshcore_py
(telemetry_subscribe), but we own the *budget* and the *HA mapping* here so the
UI can validate a watch set before it ever hits the mesh.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

# Hard cap from the firmware: ClientInfo.extra.sensor.min_deltas[14].
MIN_DELTAS_MAX = 14

# Home Assistant platforms we publish to.
PLATFORM_DEVICE_TRACKER = "device_tracker"
PLATFORM_SENSOR = "sensor"
PLATFORM_BINARY_SENSOR = "binary_sensor"


@dataclass(frozen=True)
class LppType:
    code: int
    key: str               # stable slug used in topics / UI
    label: str             # human label
    data_size: int         # getDataSize(): value bytes on the wire
    platform: str          # HA platform
    device_class: Optional[str] = None
    unit: Optional[str] = None
    state_class: Optional[str] = None   # measurement / total / ...
    unreliable: bool = False            # known upstream bug; warn in UI
    note: Optional[str] = None

    @property
    def entry_bytes(self) -> int:
        """Bytes this watch consumes in min_deltas: channel + type + value."""
        return 2 + self.data_size


# Registry keyed by LPP code. Sizes mirror the firmware's getDataSize exactly.
# HA device_class / unit follow Home Assistant's sensor spec.
_TYPES: list[LppType] = [
    # location is special: a GPS watch's "value" is a *distance moved* threshold,
    # encoded into the 9-byte GPS slot (entry = 11 bytes). It maps to a tracker.
    LppType(136, "location", "location", 9, PLATFORM_DEVICE_TRACKER,
            note="movement threshold in metres; publishes a device_tracker"),

    LppType(103, "temperature", "temperature", 2, PLATFORM_SENSOR,
            "temperature", "\u00b0C", "measurement"),
    LppType(104, "humidity", "humidity", 2, PLATFORM_SENSOR,
            "humidity", "%", "measurement", unreliable=True,
            note="firmware sizes humidity delta as 2 bytes but packs 1 (1.19 bug)"),
    LppType(116, "voltage", "voltage", 2, PLATFORM_SENSOR,
            "voltage", "V", "measurement"),
    LppType(117, "current", "current", 2, PLATFORM_SENSOR,
            "current", "A", "measurement"),
    LppType(115, "pressure", "pressure", 2, PLATFORM_SENSOR,
            "atmospheric_pressure", "hPa", "measurement"),
    LppType(128, "power", "power", 2, PLATFORM_SENSOR,
            "power", "W", "measurement"),
    LppType(101, "luminosity", "illuminance", 2, PLATFORM_SENSOR,
            "illuminance", "lx", "measurement"),
    LppType(125, "concentration", "concentration", 2, PLATFORM_SENSOR,
            None, "ppm", "measurement"),
    LppType(132, "direction", "direction", 2, PLATFORM_SENSOR,
            None, "\u00b0", "measurement"),
    LppType(121, "altitude", "altitude", 2, PLATFORM_SENSOR,
            "distance", "m", "measurement"),

    LppType(130, "distance", "distance", 4, PLATFORM_SENSOR,
            "distance", "m", "measurement"),
    LppType(131, "energy", "energy", 4, PLATFORM_SENSOR,
            "energy", "kWh", "total_increasing"),
    LppType(118, "frequency", "frequency", 4, PLATFORM_SENSOR,
            "frequency", "Hz", "measurement"),
    LppType(100, "generic", "generic", 4, PLATFORM_SENSOR, None, None, "measurement"),

    LppType(120, "percentage", "percentage", 1, PLATFORM_SENSOR,
            None, "%", "measurement"),
    LppType(102, "presence", "presence", 1, PLATFORM_BINARY_SENSOR, "presence"),
    LppType(142, "switch", "switch", 1, PLATFORM_BINARY_SENSOR, None),
]

BY_CODE: dict[int, LppType] = {t.code: t for t in _TYPES}
BY_KEY: dict[str, LppType] = {t.key: t for t in _TYPES}

LPP_GPS = 136


def get(type_ref) -> Optional[LppType]:
    """Look up by LPP code (int) or key (str)."""
    if isinstance(type_ref, int):
        return BY_CODE.get(type_ref)
    return BY_KEY.get(type_ref)


def budget_used(type_refs) -> int:
    """Total min_deltas bytes a set of watched types consumes."""
    total = 0
    for ref in type_refs:
        t = get(ref)
        if t is not None:
            total += t.entry_bytes
    return total


def fits(type_refs) -> bool:
    return budget_used(type_refs) <= MIN_DELTAS_MAX


def budget_remaining(type_refs) -> int:
    return MIN_DELTAS_MAX - budget_used(type_refs)


def can_add(existing_refs, new_ref) -> tuple[bool, str]:
    """Would adding `new_ref` to `existing_refs` stay within the 14-byte cap?
    Returns (ok, reason)."""
    t = get(new_ref)
    if t is None:
        return False, f"unknown reading type {new_ref!r}"
    used = budget_used(existing_refs)
    if used + t.entry_bytes > MIN_DELTAS_MAX:
        left = MIN_DELTAS_MAX - used
        return False, (f"{t.label} needs {t.entry_bytes} B but only {left} B of "
                       f"the {MIN_DELTAS_MAX}-byte subscription is left")
    return True, "ok"


# meshcore_py names a few LPP types differently from our keys; map them back so
# a pushed/polled reading resolves to the right HA entity.
_MESHCORE_ALIAS = {"gps": "location", "illuminance": "luminosity", "barometer": "pressure"}


def from_meshcore_name(name: str) -> Optional[LppType]:
    return BY_KEY.get(_MESHCORE_ALIAS.get(name, name))


def requires_location_access(type_refs) -> bool:
    """True if the set includes a GPS/location watch — a read-only login is
    refused these by the firmware (hasGPSDelta guard)."""
    return any((get(r) or LppType(0, "", "", 0, "")).code == LPP_GPS for r in type_refs)
