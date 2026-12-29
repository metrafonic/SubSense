# SubSense — project guide

SubSense subscribes to **MeshCore** mesh sensor telemetry (through a single "companion" radio) and
republishes it to **Home Assistant** over **MQTT Discovery**, configured from a web UI. It is
**push-first** (not a polling system): the UI must keep that distinction legible.

**Read the docs before changing behaviour:** `docs/design-principles.md` (the rules this project is
built to — push-first, polling-only-when-deliberate, honesty over feature-theater, companion-agnostic,
KISS), `docs/meshcore-sensor-push-protocol.md` (the wire protocol), and
`docs/sensor-link-behavior-and-timeouts.md` (measured round-trips, offline/out-of-range &
expiry behaviour, multi-hop timeout scaling, and the recommended timeouts — read this before
touching renewal/timeout logic).

## Layout
- `backend/subsense/`
  - `main.py` — FastAPI REST + WebSocket + optional auth; serves `static/`
  - `manager.py` — `BridgeManager` orchestrator: startup, renewal loop (`_renew_tick`/`_renew_one`),
    commands, reachability, companion radio stats, WS bus
  - `meshcore_client.py` — async wrapper over the `meshcore` pip lib; the **single owner** of the
    companion connection, serialized behind one `asyncio.Lock`
  - `mqtt_ha.py` — HA MQTT Discovery publisher (`_common()` builds the shared entity config)
  - `models.py` config+runtime dataclasses · `config.py` `/data/config.json` + secret refs ·
    `lpp.py` Cayenne-LPP registry + **14-byte min_deltas budget** · `auth.py` optional pbkdf2 gate
  - `history.py` — SQLite store at `/data/history.db`: `readings` (value/location + source + scope/route/hops)
    and `events` (control events), kept 7 days, pruned hourly. Powers the trend charts and the event log.
  - `static/{index.html,app.js,styles.css,fonts.css}` — **vanilla JS SPA, NO build step**, self-hosted IBM
    Plex. Views: Console, **Nodes** (a compact list → a node-detail page at `#node/<pub>`: full readout +
    controls + trend sparklines + that node's event log), Connections, Live. Light/dark theme (neutral
    grayscale + blue `--accent`; green `--ok` = liveness only).
- `data/` — runtime config + secrets + `history.db` (gitignored) · `screenshots/`

## Run / restart — run EXACTLY ONE instance (the companion accepts one client)
```bash
cd backend && source .venv/bin/activate
pkill -9 -f "uvicorn subsense.main"; sleep 1          # always kill existing first
SUBSENSE_DATA=../data \
  nohup uvicorn subsense.main:app --host 0.0.0.0 --port 8088 >> ../data/subsense.log 2>&1 & disown
```
A node can take ~1 min to subscribe after a restart (SubSense must first hear its advert).
Watch with `curl -s localhost:8088/api/status`. (Docker serves on 8080; this dev port is 8088.)

## Test
- Syntax: `node --check subsense/static/app.js`; `python -c "import ast; ast.parse(open('subsense/manager.py').read())"`
  and `python -c "import subsense.main"`.
- UI: Python Playwright (venv; Chromium preinstalled). Screenshot each view (`#console` / `#sensors`
  (labelled **Nodes**) / `#connections` / `#live`, plus a node detail `#node/<pub>`) and the
  Add/Edit/event-details modals, then Read the PNGs. The E2E suite is `backend/test_subsense.py`
  (runs against the live instance; **12 checks** — keep it green when the UI changes).
- API: `curl` the REST endpoints; `/api/status` shows live shapes; `/api/sensors/<pub>/history`
  returns per-metric series + `_meta` (scope/route/hops) + `_events` (control events).
- Editing `static/*` needs **no restart** (served from disk). Editing Python **does** — restart as above.

## Invariants — do not regress
- **One companion lock** in `meshcore_client`; never hold it across `sleep`; the FastAPI loop must not
  block long. Per-sensor `rt.lock` serializes every `set_*` against the renewal loop.
- **Push model**: the node pushes its **full telemetry snapshot** when a *watched* value (min_deltas)
  crosses its threshold. Watch set = **trigger**; payload = **everything**. 14-byte min_deltas cap
  (a GPS watch is 11B). The UI frames watches as "push triggers".
  Full wire-protocol reference: **`docs/meshcore-sensor-push-protocol.md`**.
- **Path**: `contact.out_path_len` is `-1` unknown/flood, `0` direct-neighbour, `N` direct-via-N-hops.
  Pushes carry no SNR/hops (firmware limit); companion radio health comes from `get_stats_radio`.
- **Flood scope is global + sticky** on the companion — `_apply_scope` sets `set_flood_scope(region or "")`
  before every outgoing op so a node's scope never leaks into another's.
- **HA Discovery**: one device per node; `_common()` provides device + `has_entity_name` + a single
  availability topic (the bridge LWT `subsense/bridge/status`) so SubSense going away marks every entity
  unavailable. A quiet-but-alive node stays available on purpose (push-first: silence is normal) — its
  reachability is the separate `Reachable` binary_sensor, which must NOT pull last-known values offline.
  Retained config under `homeassistant/<platform>/<obj>/config`; state under `subsense/<pub>/...`;
  command subscribe `subsense/+/cmd/#`.
- **Frontend**: vanilla template strings. Escape **every** interpolated server/mesh value with `esc()`
  (text) or `cls()` (CSS class tokens). Pubkeys are validated as 64-hex (client + server).
- **Event log = one shape, one builder.** `eventLog(pubs, limit)` is the single source for Console-recent,
  Live and node-detail: it reconstructs reading events from `history.py` + merges the live WS tail, deduped
  by `pub8|round(ts)|kind`, all rendered by one `feedRow`. Do NOT re-seed fabricated events into `S.events`
  (that caused an orphan row). Semantics are request→reply: `↑ poll "reading requested"` then `↓ poll
  <values>` (reading `source` is persisted, so poll results aren't mislabeled `push`); a subscribe reply
  emits `↓ subscribed` (`manager._emit_subscribed`); `IN_EVENTS` (subscribed/renewed/online/offline) renders
  ↓, the rest ↑. `history.record` stamps all rows of one push with a single server `time.time()` so readings
  and control events sort on one clock (the node clock drifts).
- **Theme**: neutral grayscale with a blue `--accent` for interactive/brand; green `--ok` is reserved for
  liveness (status dots, push/subscribed/online). Do NOT bring back the green-on-green ("signal desk") palette.
- **MQTT ACL** (broker side): the user needs `write homeassistant/#` and `readwrite subsense/#`;
  `acl_file` changes require a broker reload.

## Local testing
- Run the dev server (above, port 8088). In **Connections**, point SubSense at a MeshCore companion
  (serial / BLE / TCP) and your MQTT broker; in **Nodes**, add a node from the companion's heard contacts.
- A GPS node watching `location` (11 B) is the usual fixture. Keep real endpoints, keys and coordinates
  out of committed files — `data/` (config + secrets + `history.db`) is gitignored.
