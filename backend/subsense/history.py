"""Reading history — a small SQLite store under /data, kept to 7 days.

Mesh pushes are infrequent, so synchronous writes straight from the asyncio
loop are fine; a lock guards the shared connection. Numeric readings are stored
as `value`; location is stored as lat/lon/alt. Rows are keyed by the node's full
public key, and queried by prefix (the UI often holds only a short key).
"""
from __future__ import annotations

import sqlite3
import threading
import time
from pathlib import Path

RETAIN_SECS = 7 * 24 * 3600


class History:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.db = sqlite3.connect(str(self.path), check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS readings("
            "pubkey TEXT NOT NULL, type_key TEXT NOT NULL, value REAL, "
            "lat REAL, lon REAL, alt REAL, ts REAL NOT NULL, "
            "source TEXT, scope TEXT, route TEXT, hops INTEGER)")
        for col in ("source TEXT", "scope TEXT", "route TEXT", "hops INTEGER"):
            try:   # migrate older DBs that predate these columns
                self.db.execute(f"ALTER TABLE readings ADD COLUMN {col}")
            except Exception:
                pass
        self.db.execute(
            "CREATE INDEX IF NOT EXISTS ix_readings ON readings(pubkey,type_key,ts)")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS events("
            "pubkey TEXT NOT NULL, event TEXT, detail TEXT, ts REAL NOT NULL)")
        self.db.execute("CREATE INDEX IF NOT EXISTS ix_events ON events(pubkey,ts)")
        self.db.commit()

    @staticmethod
    def _field(r, name):
        return r.get(name) if isinstance(r, dict) else getattr(r, name, None)

    def record(self, pubkey: str, readings, scope=None, route=None, hops=None) -> None:
        """Append the numeric + location readings of one push/poll, with the
        reading source (push|poll) and the per-push path context (scope, route,
        hops) so a reconstructed row carries the same info a live one does. ALL
        rows of one call share a single server receive-time `now` — so readings
        and control events sort on one clock (the node clock drifts)."""
        if not pubkey or not readings:
            return
        pubkey = str(pubkey).lower()
        now = time.time()
        rows = []
        for r in readings:
            key = self._field(r, "type_key")
            val = self._field(r, "value")
            src = self._field(r, "source")
            if key == "location" and isinstance(val, dict):
                lat, lon = val.get("latitude"), val.get("longitude")
                if lat is None or lon is None or (lat == 0 and lon == 0):
                    continue
                rows.append((pubkey, "location", None, lat, lon, val.get("altitude"), now, src, scope, route, hops))
            elif isinstance(val, (int, float)) and not isinstance(val, bool):
                rows.append((pubkey, key, float(val), None, None, None, now, src, scope, route, hops))
        if not rows:
            return
        with self._lock:
            self.db.executemany(
                "INSERT INTO readings(pubkey,type_key,value,lat,lon,alt,ts,source,scope,route,hops) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)", rows)
            self.db.commit()

    def record_event(self, pubkey: str, event: str, detail: str = "", ts=None) -> None:
        """Persist one outgoing/control event (poll, subscribe, region, paused…)."""
        if not pubkey or not event:
            return
        with self._lock:
            self.db.execute(
                "INSERT INTO events(pubkey,event,detail,ts) VALUES(?,?,?,?)",
                (str(pubkey).lower(), str(event), str(detail or ""), float(ts) if ts else time.time()))
            self.db.commit()

    def query(self, pubkey: str, since: float, limit: int = 1000) -> dict:
        """Series since `since`, keyed by type_key. location -> [ts,lat,lon,alt];
        other -> [ts,value]; control events under "_events" -> [ts,event,detail].
        Prefix match so a short UI key finds the full stored key."""
        if not pubkey:
            return {}
        pref = pubkey.lower() + "%"
        with self._lock:
            rows = self.db.execute(
                "SELECT type_key,value,lat,lon,alt,ts,source,scope,route,hops FROM readings "
                "WHERE pubkey LIKE ? AND ts>=? ORDER BY ts", (pref, since)).fetchall()
            evrows = self.db.execute(
                "SELECT ts,event,detail FROM events "
                "WHERE pubkey LIKE ? AND ts>=? ORDER BY ts", (pref, since)).fetchall()
        out: dict = {}
        meta: dict = {}   # per-push path context, keyed by rounded ts (compact, so series stay small)
        for type_key, value, lat, lon, alt, ts, source, scope, route, hops in rows:
            if type_key == "location":
                out.setdefault("location", []).append([ts, lat, lon, alt, source])
            else:
                out.setdefault(type_key, []).append([ts, value, source])
            if scope is not None or route is not None or hops is not None:
                meta[str(round(ts))] = [scope, route, hops]
        for k in out:
            if len(out[k]) > limit:
                out[k] = out[k][-limit:]
        if meta:
            out["_meta"] = meta
        if evrows:
            out["_events"] = [[ts, ev, dt] for ts, ev, dt in evrows][-limit:]
        return out

    def prune(self) -> None:
        cutoff = time.time() - RETAIN_SECS
        with self._lock:
            self.db.execute("DELETE FROM readings WHERE ts < ?", (cutoff,))
            self.db.execute("DELETE FROM events WHERE ts < ?", (cutoff,))
            self.db.commit()

    def close(self) -> None:
        try:
            self.db.close()
        except Exception:
            pass
