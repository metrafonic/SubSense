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
            "source TEXT, scope TEXT, route TEXT, hops INTEGER, "
            "snr REAL, rssi INTEGER, hop_src TEXT, path_src TEXT)")
        for col in ("source TEXT", "scope TEXT", "route TEXT", "hops INTEGER",
                    "snr REAL", "rssi INTEGER", "hop_src TEXT", "path_src TEXT"):
            try:   # migrate older DBs that predate these columns
                self.db.execute(f"ALTER TABLE readings ADD COLUMN {col}")
            except Exception:
                pass
        self.db.execute(
            "CREATE INDEX IF NOT EXISTS ix_readings ON readings(pubkey,type_key,ts)")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS events("
            "pubkey TEXT NOT NULL, event TEXT, detail TEXT, ts REAL NOT NULL, "
            "snr REAL, rssi INTEGER, route TEXT, hops INTEGER, hop_src TEXT)")
        for col in ("snr REAL", "rssi INTEGER", "route TEXT", "hops INTEGER", "hop_src TEXT"):
            try:   # migrate older DBs that predate the per-event signal columns
                self.db.execute(f"ALTER TABLE events ADD COLUMN {col}")
            except Exception:
                pass
        self.db.execute("CREATE INDEX IF NOT EXISTS ix_events ON events(pubkey,ts)")
        self.db.commit()

    @staticmethod
    def _field(r, name):
        return r.get(name) if isinstance(r, dict) else getattr(r, name, None)

    def record(self, pubkey: str, readings, scope=None, route=None, hops=None,
               snr=None, rssi=None, hop_src=None, path_src=None) -> None:
        """Append the numeric + location readings of one push/poll, with the
        reading source (push|poll), the per-push path (route, hops) AND the
        correlated last-hop signal (snr/rssi + hop_src). path_src marks where the
        route/hops came from: 'observed' = read off this push's own frame,
        'inferred' = the cached contact path (no frame correlated). Every stored
        row carries its own signal — the activity and its radio measurement live
        in one object, with no render-time ring-buffer matching. ALL rows of one
        call share a single server receive-time `now` — so readings and control
        events sort on one clock (the node clock drifts)."""
        if not pubkey or not readings:
            return
        pubkey = str(pubkey).lower()
        now = time.time()
        rssi = int(rssi) if isinstance(rssi, (int, float)) and not isinstance(rssi, bool) else None
        rows = []
        for r in readings:
            key = self._field(r, "type_key")
            val = self._field(r, "value")
            src = self._field(r, "source")
            if key == "location" and isinstance(val, dict):
                lat, lon = val.get("latitude"), val.get("longitude")
                if lat is None or lon is None or (lat == 0 and lon == 0):
                    continue
                rows.append((pubkey, "location", None, lat, lon, val.get("altitude"), now, src, scope, route, hops, snr, rssi, hop_src, path_src))
            elif isinstance(val, (int, float)) and not isinstance(val, bool):
                rows.append((pubkey, key, float(val), None, None, None, now, src, scope, route, hops, snr, rssi, hop_src, path_src))
        if not rows:
            return
        with self._lock:
            self.db.executemany(
                "INSERT INTO readings(pubkey,type_key,value,lat,lon,alt,ts,source,scope,route,hops,snr,rssi,hop_src,path_src) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
            self.db.commit()

    def record_event(self, pubkey: str, event: str, detail: str = "", ts=None,
                     snr=None, rssi=None, route=None, hops=None, hop_src=None) -> None:
        """Persist one node event — a control action (poll, subscribe, region,
        paused…) or an on-air observation (advert heard, subscribe confirmed). An
        event that came back over the air carries its own last-hop signal
        (snr/rssi/route/hops) and hop_src: 'advert' = exact (key in packet),
        'push' = approx (time-matched to the reply). No separate lookup."""
        if not pubkey or not event:
            return
        rssi = int(rssi) if isinstance(rssi, (int, float)) and not isinstance(rssi, bool) else None
        with self._lock:
            self.db.execute(
                "INSERT INTO events(pubkey,event,detail,ts,snr,rssi,route,hops,hop_src) VALUES(?,?,?,?,?,?,?,?,?)",
                (str(pubkey).lower(), str(event), str(detail or ""),
                 float(ts) if ts else time.time(), snr, rssi, route, hops, hop_src))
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
                "SELECT type_key,value,lat,lon,alt,ts,source,scope,route,hops,snr,rssi,hop_src,path_src FROM readings "
                "WHERE pubkey LIKE ? AND ts>=? ORDER BY ts", (pref, since)).fetchall()
            evrows = self.db.execute(
                "SELECT ts,event,detail,snr,rssi,route,hops,hop_src FROM events "
                "WHERE pubkey LIKE ? AND ts>=? ORDER BY ts", (pref, since)).fetchall()
        out: dict = {}
        # per-push context + correlated last-hop signal, keyed by rounded ts
        # (compact, so the value series stay small):
        # [scope,route,hops,snr,rssi,hop_src,path_src]. Trailing fields are
        # appended, so an older client reading [0:3] still works.
        meta: dict = {}
        for type_key, value, lat, lon, alt, ts, source, scope, route, hops, snr, rssi, hop_src, path_src in rows:
            if type_key == "location":
                out.setdefault("location", []).append([ts, lat, lon, alt, source])
            else:
                out.setdefault(type_key, []).append([ts, value, source])
            if any(v is not None for v in (scope, route, hops, snr, rssi)):
                meta[str(round(ts))] = [scope, route, hops, snr, rssi, hop_src, path_src]
        for k in out:
            if len(out[k]) > limit:
                out[k] = out[k][-limit:]
        if meta:
            out["_meta"] = meta
        if evrows:
            # [ts,event,detail,snr,rssi,route,hops,hop_src]: signal fields are
            # appended, so an older client reading [0:3] still works.
            out["_events"] = [[ts, ev, dt, snr, rssi, route, hops, hs]
                              for ts, ev, dt, snr, rssi, route, hops, hs in evrows][-limit:]
        return out

    def last_location(self, pubkey: str) -> dict | None:
        """The most recent non-null, non-(0,0) GPS fix for a node, or None. Used to
        seed SensorStatus.last_location so the Map can place a quiet node without
        fetching its whole history. Prefix match (short UI key finds the full key)."""
        if not pubkey:
            return None
        with self._lock:
            row = self.db.execute(
                "SELECT ts,lat,lon FROM readings WHERE pubkey LIKE ? AND type_key='location' "
                "AND lat IS NOT NULL AND lon IS NOT NULL AND NOT (lat=0 AND lon=0) "
                "ORDER BY ts DESC LIMIT 1", (pubkey.lower() + "%",)).fetchone()
        return {"ts": row[0], "lat": row[1], "lon": row[2]} if row else None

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
