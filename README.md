# SubSense

**Subscribe to [MeshCore](https://meshcore.co.uk/) sensor telemetry and publish it to
[Home Assistant](https://www.home-assistant.io/) over MQTT** — configured and monitored from a web UI,
in one self-contained container. SubSense is **push-first**: the mesh *node* decides when to speak
(movement, a value crossing a threshold); SubSense listens, keeps 7 days of history, and republishes to
Home Assistant via MQTT Discovery.

![Console](docs/img/console-dark.png)

```
 MeshCore nodes ──push──▶ companion ──▶  SubSense  ──MQTT Discovery──▶ Home Assistant
   (sensors)   on change  (BLE/USB/TCP)  (this app)   device_tracker, sensors,        (map +
                                          + history    buttons, diagnostics            device page)
```

## Highlights

- **Push-first, no polling.** Each node pushes its *full telemetry* when a watched value changes; you only
  choose the trigger. Deliberate on-demand actions (*Request reading*, *Re-discover path*) are explicit and
  labelled `poll` / `path`.
- **7-day history & trends.** Every reading and control event is stored in SQLite; each node gets smooth
  trend sparklines and a coherent, persisted event log.
- **A clear request → reply log.** `↑ poll "reading requested"` → `↓ poll <values>`; a subscribe shows its
  `↓ subscribed` confirmation. Readings are tagged `push` vs `poll`, with flood/direct path + scope.
- **Home Assistant native.** One device per node via MQTT Discovery: `device_tracker`, a `sensor` per
  reading, control buttons, a *Subscription* switch, per-watch thresholds, and diagnostics.
- **Self-contained & offline.** FastAPI + a vanilla-JS web UI (no build step), self-hosted fonts, SQLite —
  no CDN, no external services. Light/dark theme.
- **Companion-agnostic.** Any MeshCore companion (hardware over serial/BLE, or a virtual companion over TCP).
  SubSense never mutates companion settings.

## Screenshots

**Node detail** — live readout, controls, 7-day trends, and that node's event log:

![Node detail](docs/img/detail-dark.png)

**Live** — everything on the mesh, `↓` received vs `↑` sent, backed by history:

![Live](docs/img/live-dark.png)

*(SubSense also ships a light theme — see `docs/img/*-light.png`.)*

## Quick start (Docker)

```bash
docker compose up -d          # then open http://localhost:8080
```

First run serves the UI with nothing configured. In **Connections**, point SubSense at a companion and
your MQTT broker; in **Nodes**, add a node (pick it from the companion's heard contacts, log in, choose
what to watch). Config, secrets and the history DB live in `./data` (a mounted volume).

### Without Docker

```bash
cd backend && python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
SUBSENSE_DATA=../data uvicorn subsense.main:app --host 0.0.0.0 --port 8080
```

## In Home Assistant

Each node becomes one device with:

- `device_tracker` (location) and a `sensor` per reading it reports,
- **buttons** — *Request reading* (poll) and *Re-discover path* — pressable from the HA device page,
- a **Subscription** switch, a **Flood region** text field, and a **threshold** per watched value,
- **Reachable** connectivity + **Diagnostics** (route, hops, scope, last heard, subscription).

**MQTT ACL.** SubSense publishes discovery/state under `homeassistant/#` and `subsense/#`, and *subscribes*
to its command topics for the buttons/switches. Allow the MQTT user: `write homeassistant/#` and
`readwrite subsense/#` (it needs *read* on `subsense/+/cmd/#`). The base topic is configurable in
Connections; **changing it re-registers HA entities** under the new namespace.

## How it works (subscribe / push spec)

SubSense honours the MeshCore telemetry-subscription limits:

- **14-byte `min_deltas` cap.** Each watch costs `2 + getDataSize(type)` bytes; a GPS/location watch is 11 B,
  so it only pairs with one small reading. The watch editor shows the budget and blocks over-budget sets.
- **Read-only logins can't watch location** (the node withholds it) — enforced.
- **Humidity deltas are flagged unreliable** (a known firmware sizing quirk).
- Subscriptions are **renewed before expiry**; removing a node unsubscribes and deletes its HA entities.
- Telemetry pushes carry no per-packet signal; SubSense surfaces the *companion's* radio health instead,
  and shows each reading's path as **flood** vs a known **direct** route.

## Configuration & data

Everything persists under `$SUBSENSE_DATA` (default `/data`):

- `config.json` — companion + MQTT settings and the node list (secrets are stored as references).
- `secrets/` — node/MQTT passwords and the session key, `0600`.
- `history.db` — 7-day SQLite reading/event history (pruned hourly).

Nothing about your setup is baked into the image or the repo — keep `data/` out of version control
(the included `.gitignore` already does).

## Development

Vanilla JS, **no build step** — the UI is plain `backend/subsense/static/{index.html,app.js,styles.css}`,
edited and served directly. Backend is FastAPI (`backend/subsense/`). See `CLAUDE.md` for the module map
and invariants. A Playwright smoke test (`backend/test_subsense.py`) runs against a live instance.

## License

No license is set yet — add one before publishing (e.g. MIT or Apache-2.0) if you intend others to use it.
