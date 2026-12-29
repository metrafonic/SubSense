<div align="center">

<img src="docs/img/logo.png" width="112" alt="SubSense logo">

# SubSense

**A client for MeshCore’s _sensor telemetry subscriptions_ — bridged to Home Assistant.**

[![MeshCore](https://img.shields.io/badge/MeshCore-sensor%20telemetry%20subscriptions-4788e6)](https://docs.meshcore.io)
[![Home Assistant](https://img.shields.io/badge/Home%20Assistant-MQTT%20Discovery-41bdf5)](https://www.home-assistant.io/)
[![Docker](https://img.shields.io/badge/Docker-compose-2496ed)](#quick-start-docker)
[![Python](https://img.shields.io/badge/Python-3.12-3776ab)](#without-docker)
[![UI](https://img.shields.io/badge/UI-vanilla%20JS%20%C2%B7%20no%20build-f7df1e)](#development)
![Push-first](https://img.shields.io/badge/push--first-no%20polling-46c88e)

</div>

SubSense subscribes to **[MeshCore](https://meshcore.io/) sensor telemetry** over a LoRa mesh and
republishes it to **[Home Assistant](https://www.home-assistant.io/)** via MQTT Discovery — configured and
monitored from one self-contained container. It is **push-first**: the sensor *node* decides when to
speak (it moved, a value crossed a threshold); SubSense listens, keeps 7 days of history, and surfaces
it on a map and a device page.

![Console](docs/img/console-dark.png)

```
 MeshCore sensor ──push──▶  companion  ──▶  SubSense  ──MQTT Discovery──▶  Home Assistant
   node          on change  (BLE/USB/TCP)  (this app)   device_tracker,         (map +
                                            + 7d history sensors, buttons        device page)
```

## The core — MeshCore sensor telemetry subscriptions

MeshCore (1.18+) added **sensor telemetry subscriptions**: a permitted client logs in to a sensor node,
registers a set of **change thresholds**, and the node then **pushes its full telemetry snapshot whenever a
watched value changes** — encrypted to that subscriber, and *without* anyone polling it on a timer. It’s the
right model for sensors that change rarely but matter when they do, and it keeps mesh airtime down.

**SubSense is a complete client for that feature.** It resolves the node, logs in, subscribes with a
budgeted watch set, receives the encrypted pushes, **renews the lease before it expires**, and bridges every
reading to Home Assistant — while being honest about the one hard truth of push-first systems: *silence is
ambiguous* (nothing changed? no GPS fix? out of range? subscription lapsed?). SubSense surfaces which.

- **Official MeshCore docs:** [docs.meshcore.io](https://docs.meshcore.io) ·
  [Companion Radio Protocol](https://docs.meshcore.io/companion_protocol/)
- **Firmware:** [github.com/meshcore-dev/MeshCore](https://github.com/meshcore-dev/MeshCore)
- **Background read:** [MeshCore 1.18 — sensor telemetry subscriptions](https://www.sdrstore.eu/meshcore-1-18-sensor-telemetry-subscriptions-update/)
- **This repo’s measured protocol notes:** the [wire protocol](docs/meshcore-sensor-push-protocol.md) and
  the [link-behaviour & timeouts](docs/sensor-link-behavior-and-timeouts.md) reference (round-trips, expiry,
  multi-hop, no-fix, recommended timeouts) — written from the firmware **and** bench measurement.

### Build your own sensor

Any MeshCore sensor node works. The firmware ships a ready template —
**[`examples/simple_sensor`](https://github.com/meshcore-dev/MeshCore/tree/main/examples/simple_sensor)** — a
remote node with telemetry + alerting, built with PlatformIO. MeshCore auto-detects common I²C environment
sensors (enable per-sensor build flags, e.g. `ENV_INCLUDE_BME280`), and a GPS on a serial port gives you a
tracker. Flash it, set an admin password and a flood region over the serial CLI, point SubSense at your
companion, and add the node. See the [MeshCore docs](https://docs.meshcore.io) for wiring and build details.

## Highlights

- **Push-first subscriptions, no polling.** Each node pushes its *full telemetry* when a watched value
  crosses its threshold; you only choose the trigger. On-demand actions (*Request reading*, *Re-discover
  path*) are explicit and labelled.
- **Subscription periods you control.** Set the **renewal/lease length** (10 min – 18.2 h, the firmware cap)
  and an optional **tracking window** — *“track for N hours/days, then auto-stop.”* The lease slider auto-sizes
  to the window so it can never outlast it. Repeat defaults once in **Settings**.
- **Per-node last-hop signal.** SubSense subscribes to the companion’s RX log for **RSSI / SNR / path**,
  attributed per node — *exact* from a node’s advert, *approximate (≈)* when time-matched to an encrypted
  push. (Telemetry pushes themselves carry no per-packet signal.)
- **Honest about silence.** A live **lease countdown**, a **silence resolver** that infers *no GPS fix /
  not moving / out of range*, and provenance on every value (GPS `~11 m` mesh-quantized, altitude
  low-confidence, `flood` vs `direct` path). A **Readings / Control / Signal** log filter keeps the RX
  firehose out of the way.
- **7-day history & trends.** Every reading and control event is stored in SQLite; each node gets smooth
  trend sparklines and a coherent, persisted event log with a consistent request → reply shape.
- **Home Assistant native.** One device per node via MQTT Discovery: `device_tracker`, a `sensor` per
  reading, control buttons, a *Subscription* switch, per-watch thresholds, reachability + diagnostics.
- **Self-contained, companion-agnostic, responsive.** FastAPI + a vanilla-JS UI (no build step),
  self-hosted fonts, SQLite — no CDN, no external services. Works on a phone. SubSense never mutates
  companion settings.

## Screenshots

**Node detail** — merged subscription panel (lease strip + controls), live readout with provenance,
7-day trends, and that node’s event log:

![Node detail](docs/img/detail-dark.png)

**Live** — everything on the mesh, filterable (Readings / Control / Signal), `↓` received vs `↑` sent:

![Live](docs/img/live-dark.png)

**Settings** — companion + MQTT, plus tracking defaults (region, window, lease):

![Settings](docs/img/settings-dark.png)

*(SubSense ships a light theme too — see `docs/img/*-light.png`.)*

## Quick start (Docker)

```bash
docker compose up -d          # then open http://localhost:8080
```

First run serves the UI with nothing configured. In **Settings**, point SubSense at a companion and your
MQTT broker (and optionally set tracking defaults); in **Nodes**, add a node — pick it from the companion’s
heard contacts, log in, choose what to watch, a region, and how long to track. Config, secrets and the
history DB live in `./data` (a mounted volume).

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
to its command topics for the buttons/switches. Allow the MQTT user `write homeassistant/#` and
`readwrite subsense/#` (it needs *read* on `subsense/+/cmd/#`). The base topic is configurable;
**changing it re-registers HA entities** under the new namespace.

## Subscription model & limits

SubSense honours the MeshCore telemetry-subscription rules (see the [wire protocol
notes](docs/meshcore-sensor-push-protocol.md)):

- **14-byte `min_deltas` cap.** Each watch costs `2 + getDataSize(type)` bytes; a GPS/location watch is 11 B,
  so it only pairs with one small reading. The watch editor shows the budget and blocks over-budget sets.
- **Lease length is a 2-byte field** → 600 s floor up to **~18.2 h** per subscription; longer “tracking”
  windows are chained renewals. SubSense renews before expiry and auto-stops at the tracking window.
- **Read-only logins can’t watch location** (the node withholds it) — enforced. **Humidity deltas are
  flagged unreliable** (a firmware sizing quirk).
- Telemetry pushes carry **no per-packet signal**; SubSense shows the companion’s radio health and the
  per-node **last-hop** RSSI/SNR from the separate RX log, each path tagged **flood** vs **direct**.

## Configuration & data

Everything persists under `$SUBSENSE_DATA` (default `/data`):

- `config.json` — companion + MQTT settings, the node list, and tracking defaults (secrets are references).
- `secrets/` — node/MQTT passwords and the session key, `0600`.
- `history.db` — 7-day SQLite reading/event history (pruned hourly).

Nothing about your setup is baked into the image or the repo — keep `data/` out of version control (the
included `.gitignore` already does).

## Development

Vanilla JS, **no build step** — the UI is plain `backend/subsense/static/{index.html,app.js,styles.css}`,
edited and served directly. Backend is FastAPI (`backend/subsense/`). See `CLAUDE.md` for the module map and
invariants, and `docs/` for the design principles and protocol references. Tests: `backend/test_parity.py`
(timeout/renewal math) and a Playwright smoke suite (`backend/test_subsense.py`) against a live instance.

## License

No license is set yet — add one before relying on it being open (e.g. MIT or Apache-2.0).
