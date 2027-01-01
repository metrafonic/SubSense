"""SubSense FastAPI app: REST + WebSocket, optional auth, serves the web UI."""
from __future__ import annotations

import asyncio
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, Request, Response, HTTPException, WebSocket, WebSocketDisconnect, Depends
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import auth, config as cfgmod, lpp
from .manager import BridgeManager
from .models import (MAX_DURATION_SECS, MIN_DURATION_SECS, AppConfig, CompanionConfig, MqttConfig, SensorConfig, Watch)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("subsense")

manager = BridgeManager()
STATIC_DIR = Path(__file__).parent / "static"


@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        await manager.start()
    except Exception as e:  # pragma: no cover
        log.warning("startup: %s", e)
    yield
    await manager.stop()


app = FastAPI(title="SubSense", lifespan=lifespan)


# ---------------- auth ---------------- #
def _auth_on() -> bool:
    return bool(manager.cfg.web_auth.enabled)


def require_auth(request: Request):
    wa = manager.cfg.web_auth
    if not wa.enabled:
        return
    # Fail CLOSED: enabled but no password set means a misconfiguration, so deny
    # everything rather than silently serving the API wide open.
    if not wa.password_hash:
        raise HTTPException(503, "web auth is enabled but no password is set")
    if not auth.valid_token(request.cookies.get("subsense_session", ""), wa.password_hash):
        raise HTTPException(401, "authentication required")


class LoginBody(BaseModel):
    password: str


@app.post("/api/login")
def login(body: LoginBody, response: Response):
    wa = manager.cfg.web_auth
    if not wa.enabled:
        return {"ok": True}
    if not wa.password_hash or not auth.verify_password(body.password, wa.password_hash):
        raise HTTPException(401, "wrong password")
    response.set_cookie("subsense_session", auth.make_token(wa.password_hash),
                        httponly=True, samesite="lax", max_age=auth.TOKEN_TTL)
    return {"ok": True}


@app.get("/api/auth")
def auth_state():
    return {"required": _auth_on()}


# ---------------- status / meta ---------------- #
@app.get("/api/status", dependencies=[Depends(require_auth)])
def status():
    return manager.status()


@app.get("/api/lpp/types", dependencies=[Depends(require_auth)])
def lpp_types():
    return {"max_bytes": lpp.MIN_DELTAS_MAX, "types": [
        {"key": t.key, "label": t.label, "bytes": t.entry_bytes, "platform": t.platform,
         "unit": t.unit, "device_class": t.device_class, "unreliable": t.unreliable, "note": t.note}
        for t in lpp._TYPES]}


# ---------------- connections ---------------- #
class ConnBody(BaseModel):
    companion: dict
    mqtt: dict
    mqtt_password: Optional[str] = None


def _redact(cfg: AppConfig) -> dict:
    d = cfg.to_dict()
    d["mqtt"].pop("password_ref", None)
    d["companion"].pop("ble_pin", None)         # secret — never return it
    for s in d["sensors"]:
        s.pop("password_ref", None)
    d["web_auth"].pop("password_hash", None)
    return d


@app.get("/api/connections", dependencies=[Depends(require_auth)])
def get_connections():
    return _redact(manager.cfg)


@app.put("/api/connections", dependencies=[Depends(require_auth)])
async def put_connections(body: ConnBody):
    comp = CompanionConfig(**body.companion)
    mcfg = MqttConfig(**{k: v for k, v in body.mqtt.items() if k != "password"})
    if body.mqtt_password is not None:
        mcfg.password_ref = cfgmod.set_secret("mqtt_password", body.mqtt_password)
    else:
        # Carry the stored password forward ONLY if the broker endpoint and user
        # are unchanged — never hand existing creds to a different endpoint. A
        # changed port (same host, different service) or a TLS flip both count.
        old = manager.cfg.mqtt
        same_endpoint = (mcfg.host == old.host and mcfg.port == old.port
                         and mcfg.username == old.username and mcfg.tls == old.tls)
        mcfg.password_ref = old.password_ref if same_endpoint else ""
    await manager.apply_connections(comp, mcfg)
    return {"ok": True, "status": manager.status()}


class DefaultsBody(BaseModel):
    default_region: str = ""
    default_duration_secs: int = 3600
    default_track_window_hours: Optional[float] = None
    map_style_light: Optional[str] = None   # None = leave unchanged; "" = no basemap
    map_style_dark: Optional[str] = None


@app.get("/api/settings", dependencies=[Depends(require_auth)])
def get_settings():
    c = manager.cfg
    return {"default_region": c.default_region,
            "default_duration_secs": c.default_duration_secs,
            "default_track_window_hours": c.default_track_window_hours,
            "map_style_light": c.map_style_light,
            "map_style_dark": c.map_style_dark}


@app.put("/api/settings", dependencies=[Depends(require_auth)])
def put_settings(body: DefaultsBody):
    if not (MIN_DURATION_SECS <= body.default_duration_secs <= MAX_DURATION_SECS):
        raise HTTPException(400, f"default lease must be {MIN_DURATION_SECS} s–{MAX_DURATION_SECS} s (10 min–18.2 h)")
    if body.default_track_window_hours is not None and body.default_track_window_hours <= 0:
        raise HTTPException(400, "default tracking window must be positive hours, or null for indefinite")
    for url in (body.map_style_light, body.map_style_dark):
        if url and not (url.startswith("http://") or url.startswith("https://")):
            raise HTTPException(400, "map style must be an http(s) URL, or empty for no basemap")
    manager.cfg.default_region = body.default_region.strip()
    manager.cfg.default_duration_secs = body.default_duration_secs
    manager.cfg.default_track_window_hours = body.default_track_window_hours
    if body.map_style_light is not None:
        manager.cfg.map_style_light = body.map_style_light.strip()
    if body.map_style_dark is not None:
        manager.cfg.map_style_dark = body.map_style_dark.strip()
    cfgmod.save_config(manager.cfg)
    return {"ok": True}


@app.post("/api/connections/test/companion", dependencies=[Depends(require_auth)])
async def test_companion(body: dict):
    return await manager.test_companion(CompanionConfig(**body))


@app.post("/api/connections/test/mqtt", dependencies=[Depends(require_auth)])
async def test_mqtt(body: dict):
    pw = body.pop("password", None)
    mcfg = MqttConfig(**{k: v for k, v in body.items() if k != "password_ref"})
    return await manager.test_mqtt(mcfg, pw)


# ---------------- contacts / sensors ---------------- #
@app.get("/api/contacts", dependencies=[Depends(require_auth)])
async def contacts():
    return await manager.list_contacts()


def _check_lease(v):
    if v is not None and not (MIN_DURATION_SECS <= v <= MAX_DURATION_SECS):
        raise HTTPException(400, f"lease must be {MIN_DURATION_SECS} s–{MAX_DURATION_SECS} s (10 min–18.2 h)")


def _check_track_until(v):
    import time as _t
    if v is not None and v <= _t.time():
        raise HTTPException(400, "tracking window end must be in the future")


class SensorBody(BaseModel):
    pubkey: str
    name: str = ""
    role: str = "admin"
    password: str = ""
    duration_secs: int = 3600
    watches: list[dict] = []
    region: str = ""
    track_until: Optional[float] = None


@app.post("/api/sensors", dependencies=[Depends(require_auth)])
async def add_sensor(body: SensorBody):
    import re
    if not re.fullmatch(r"[0-9a-fA-F]{64}", (body.pubkey or "").strip()):
        raise HTTPException(400, "pubkey must be 64 hex characters")
    body.pubkey = body.pubkey.strip().lower()
    _check_lease(body.duration_secs)
    _check_track_until(body.track_until)
    watches = [Watch(**w) for w in body.watches]
    keys = [w.type_key for w in watches]
    if lpp.budget_used(keys) > lpp.MIN_DELTAS_MAX:
        raise HTTPException(400, f"watch set exceeds the {lpp.MIN_DELTAS_MAX}-byte subscription")
    if body.role == "readonly" and lpp.requires_location_access(keys):
        raise HTTPException(400, "a read-only login can't watch location")
    ref = cfgmod.set_secret(f"sensor_{body.pubkey[:12]}", body.password) if body.password else ""
    sc = SensorConfig(pubkey=body.pubkey, name=body.name, role=body.role,
                      password_ref=ref, watches=watches, duration_secs=body.duration_secs,
                      track_until=body.track_until, region=body.region.strip())
    try:
        await manager.add_sensor(sc)
    except Exception as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


@app.delete("/api/sensors/{pub}", dependencies=[Depends(require_auth)])
async def del_sensor(pub: str):
    if not await manager.remove_sensor(pub):
        raise HTTPException(404, "no unique sensor matches that key (need >= 8 chars)")
    return {"ok": True}


class WatchesBody(BaseModel):
    watches: list[dict]
    region: str | None = None
    duration_secs: Optional[int] = None
    track_until: Optional[float] = None


@app.put("/api/sensors/{pub}/watches", dependencies=[Depends(require_auth)])
async def set_watches(pub: str, body: WatchesBody):
    watches = [Watch(**w) for w in body.watches]
    if lpp.budget_used([w.type_key for w in watches]) > lpp.MIN_DELTAS_MAX:
        raise HTTPException(400, f"watch set exceeds the {lpp.MIN_DELTAS_MAX}-byte subscription")
    _check_lease(body.duration_secs)
    _check_track_until(body.track_until)
    from .manager import _UNSET
    tu = body.track_until if "track_until" in body.model_fields_set else _UNSET
    try:
        await manager.set_watches(pub, watches, region=body.region,
                                  duration_secs=body.duration_secs, track_until=tu)
    except Exception as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


class RegionBody(BaseModel):
    region: str = ""


@app.post("/api/sensors/{pub}/region", dependencies=[Depends(require_auth)])
async def set_region(pub: str, body: RegionBody):
    return {"ok": await manager.set_region(pub, body.region)}


@app.post("/api/sensors/{pub}/poll", dependencies=[Depends(require_auth)])
async def poll(pub: str):
    return {"ok": await manager.poll_sensor(pub)}


@app.post("/api/sensors/{pub}/discover_path", dependencies=[Depends(require_auth)])
async def discover_path(pub: str):
    return {"ok": await manager.discover_path(pub)}


@app.post("/api/sensors/{pub}/pause", dependencies=[Depends(require_auth)])
async def pause_sensor(pub: str):
    return {"ok": await manager.set_paused(pub, True)}


@app.post("/api/sensors/{pub}/resume", dependencies=[Depends(require_auth)])
async def resume_sensor(pub: str):
    return {"ok": await manager.set_paused(pub, False)}


@app.get("/api/sensors/{pub}/history", dependencies=[Depends(require_auth)])
def sensor_history(pub: str, since: float = 0.0, hours: float = 168.0):
    import time as _t
    start = since if since > 0 else _t.time() - max(0.0, hours) * 3600
    return manager.history.query(pub, start)


# ---------------- websocket ---------------- #
def _origin_ok(socket: WebSocket) -> bool:
    """Block cross-site WebSocket hijack: a browser page on another origin must
    not be able to open our live stream. Non-browser clients send no Origin."""
    origin = socket.headers.get("origin")
    if not origin:
        return True
    from urllib.parse import urlparse
    try:
        return urlparse(origin).netloc == socket.headers.get("host", "")
    except Exception:
        return False


@app.websocket("/ws")
async def ws(socket: WebSocket):
    if not _origin_ok(socket):
        await socket.close(code=4403)
        return
    wa = manager.cfg.web_auth
    if wa.enabled and (not wa.password_hash or
                       not auth.valid_token(socket.cookies.get("subsense_session", ""), wa.password_hash)):
        await socket.close(code=4401)
        return
    await socket.accept()
    q = manager.ws_subscribe()
    try:
        await socket.send_json({"kind": "status", **manager.status()})
        while True:
            ev = await q.get()
            await socket.send_json(ev)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        manager.ws_unsubscribe(q)


# ---------------- static UI ---------------- #
if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="ui")
