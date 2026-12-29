# MeshCore Sensor Link — Behaviour, Failure Modes & Timeouts

**Authoritative, measured reference** for how telemetry gets to and from a MeshCore
sensor node, how the link behaves when signals are lost or the node is out of range,
and what timeouts a subscriber (SubSense, the Tier-2 bridge, or any `meshcore`-lib
client) should actually use.

This complements [`meshcore-sensor-push-protocol.md`](./meshcore-sensor-push-protocol.md)
(the wire protocol). That doc says *what the bytes mean*; this one says *how the link
behaves in time*, grounded in **live measurements on the bench** cross-checked against
the **MeshCore 1.19 firmware source**.

- **Firmware:** `MeshCore/examples/simple_sensor/{SensorMesh.cpp,main.cpp}`,
  `src/helpers/CommonCLI.cpp`, `examples/companion_radio/MyMesh.cpp`, `src/Dispatcher.cpp`.
- **Host lib:** `meshcore` 2.3.25 (`commands/binary.py`, `commands/base.py`, `reader.py`).
- **Test rig (29 Dec 2026):** Heltec T114 GPS tracker (`a1b2c3d4`, nRF52840+SX1262) over
  USB serial for ground truth; an openHop virtual companion at TCP `companion.lan:5000`
  as the mesh ingress. Radio: **EU868, 869.6179809 MHz, BW 62.5 kHz, SF8, CR 4/5**.
  Path T114 ⇄ (RAK repeater) ⇄ companion — observed both **direct 0-hop** (when close /
  path learned) and **flood** (no stored path).

> **How these numbers were produced.** A bare-metal `meshcore`-lib harness drove
> login / subscribe / poll / push against the node with per-exchange timing, logging the
> companion's own `MSG_SENT.suggested_timeout` for every request. "Offline / out of range"
> was simulated **without unplugging** by shifting the node's radio off-channel
> (`set freq 868.0` + `reboot` over USB serial) — powered and running but deaf to the
> 869.618 mesh, a symmetric range loss — then restored (`set freq 869.6179809` + `reboot`).

---

## 1. The three exchanges, and how long they take (node reachable)

Every subscriber operation is an **encrypted request → reply round-trip** over LoRa. A
request is first ACK'd **locally** by the companion (`MSG_SENT`, carrying `expected_ack`
and a firmware `suggested_timeout`); the host then waits for the **mesh reply**. The local
ACK is quick; the mesh reply is the part that costs airtime and can be lost.

Measured, node online (median of the bench runs):

| Exchange | Direct (0-hop) | Flood | Firmware `suggested_timeout` | Notes |
|---|---|---|---|---|
| **login** | 3.5 – 5.0 s | ~5 s | **4.59 s** direct / **11.26 s** flood | establishes the per-subscriber `shared_secret` |
| **subscribe** (0x08) | 5.5 – 7.8 s | ~7.8 s | **10.0 s** (fixed for binary telemetry reqs) | returns `expiry_secs`, `scope` |
| **poll** (0x03) | ~1.9 s | — | **10.0 s** | returns full telemetry immediately |

Key reads:

- **Direct is ~2–3× cheaper than flood** and its timeout **scales with hop count**;
  flood is flat (airtime-only). See §4 for the exact formula.
- **A warm poll is fast (~2 s).** Login is the expensive first step (key exchange).
- The companion's `suggested_timeout` is the **firmware's own estimate of how long the
  round-trip should take**. SubSense currently ignores it and hard-codes 40 s (see §6).

### Read cycle & the first push

The node runs its read/push cycle every **`SENSOR_READ_INTERVAL_SECS`** — **15 s on this
node** (confirmed: consecutive push node-timestamps were exactly 15 s apart;
`SensorMesh.cpp:1127`). The **first push after a subscribe is immediate** — `prev_telem`
starts zeroed, so the first evaluation always crosses any threshold (`protocol doc §4`).

A push is **flood-duplicated**: each push arrived **twice, ~20 ms apart**, same `tag` and
same node `timestamp` (two relay paths). **Dedupe on `(pubkey, node-timestamp)`** —
SubSense does this in `_on_push`.

---

## 2. What happens when the node is offline / out of range

"Offline" and "out of range" are **indistinguishable to the subscriber** — both are simply
*no reply*. The only local signal is that the companion still emits `MSG_SENT` (it
transmitted), but no mesh reply follows. Measured time for each op to **give up** against an
unreachable node, using **SubSense's retry parameters**:

| Op (SubSense params) | Time to conclude "unreachable" | Breakdown |
|---|---|---|
| **login** — 3× (timeout 15 s, 2 s backoff) | **~61 s** | 3 waits of ~15–22 s + 2× 2 s |
| **poll** — 1× (timeout 40 s) | **~41 s** | single 40 s wait, returns `None` |
| **subscribe** — 3× (timeout 40 s, 3 s backoff) | **~135 s** | 3 waits of ~42 s + 2× 3 s |

So a single HA "Request reading" on a dead node **blocks ~40 s**; the renewal loop trying
to re-establish a dropped node burns **~2 minutes per tick** on login+subscribe.

**Stale path trap (measured).** After the node went off-channel, the companion still
reported it as **`DIRECT 0-hop`** — the stored path persists until a round-trip actually
fails. `out_path_len` is a *cached belief*, not live reachability
(`meshcore_client.contact_path_now`). Conversely, a **flood login resets the node's stored
out-path** to `OUT_PATH_UNKNOWN` (`SensorMesh.cpp:484-486`), so after a flood login the
node **floods its pushes** until it re-learns a direct path from a pathed packet.

---

## 3. Subscription expiry — the headline weakness

**A subscription is a hard, node-side deadline with no renewal signal and no expiry
notice.** On subscribe the node stores `expiry_timestamp = node_RTC_now + granted_duration`
(`SensorMesh.cpp:296`) and grants exactly what you asked (`:300`, "we could impose a
restriction" — it doesn't). On every read cycle it checks
`if (curr > expiry_timestamp) continue;` (`SensorMesh.cpp:1144`) — **expired subscribers are
silently skipped. No "your subscription ended" message is ever sent.**

**Measured, node online and strong-signal the whole time** (subscribe for 90 s, temperature
watch, *deliberately not renewed*):

```
+101.9 s  PUSH (node ts …472)      ┐ pushes every 15 s
+116.9 s  PUSH (node ts …487)      │ while the subscription is live
+131.9 s  PUSH (node ts …502)      ┘
            … expiry_timestamp here (≈ +140 s) …
  (silence — the +146.9 s cycle and all after it: NO push)
```

Pushes **stopped dead at the deadline** even though the node was healthy, in range, and
still reading its sensors every 15 s. Recovery required an explicit **re-subscribe**
(a fresh login+subscribe round-trip then restored pushes within one read cycle).

**Why "out of range" turns this into a *permanent* lapse (the case to design around):**

1. In push mode the subscriber is **blind to a quiet node** — silence is the normal state,
   so nothing flags a problem between renewals.
2. The subscriber only re-subscribes during its **renewal window**
   (SubSense: `max(120 s, 20% of duration)` before expiry, `manager.py:428`).
3. If the node is **unreachable across that whole window**, every re-subscribe attempt
   fails — and a failed subscribe costs **~135 s** (§2). One or two of those can consume
   the entire remaining window.
4. The subscription then lapses on the node's clock. When the node comes back **it does
   not resume** — it has no live subscription. Pushes return only after a *successful*
   re-subscribe.
5. Meanwhile reachability (SubSense's `Reachable` binary_sensor) only flips to "offline"
   after **≥2 failed round-trips** (`manager._mark_reachable`), and only renewals/polls
   generate round-trips — so a node can be gone for most of a renewal period before HA
   even marks it unreachable.

**Design implications → §6.** The renewal lead time must comfortably exceed the realistic
retry budget, and short subscription durations are dangerous (thin margin vs a 135 s
subscribe failure).

### Lease length — what you can ask for

The subscription lifetime (`timeout_secs` in the subscribe request, `protocol doc §3`) is a
**2-byte little-endian field**, so one subscription can run from SubSense's **600 s (10 min)
floor up to 65535 s ≈ 18.2 h** — you cannot lease longer than that in a single request. The
node grants **exactly what you ask**: `expiry_timestamp = node_RTC_now + timeout_secs`,
reflected back verbatim (`SensorMesh.cpp:296,300` — the firmware has a hook to impose a shorter
limit but doesn't use it).

- **Longer lease** → fewer renewals, less airtime — but a **longer blind-spot** if the node
  drops (nothing re-establishes it until the next renewal window).
- **Shorter lease** → a lapse is noticed sooner, but more renewal airtime and a thinner margin
  against the ~45–135 s subscribe-retry budget (§2/§6); keep it well above that.
- **"Track for hours/days"** is *not* one long lease — it is **chained renewals**. SubSense
  re-subscribes before each ≤18 h lease expires, so continuous multi-day tracking is the renewal
  loop doing its job, bounded only by the node staying reachable at each renewal (and battery).
  A *tracking window* that auto-stops after a wall-clock duration is therefore a client-side
  policy on top of renewals, not a firmware setting.

---

## 4. Multi-hop / path length — how timeout should scale

The companion derives each request's timeout from LoRa **airtime** and the **path**
(`examples/companion_radio/MyMesh.cpp:875-882`):

```
flood_timeout_ms  = 500 + 16 × airtime_ms
direct_timeout_ms = 500 + (6 × airtime_ms + 250) × (hops + 1)
```
(`SEND_TIMEOUT_BASE_MILLIS=500`, `FLOOD_SEND_TIMEOUT_FACTOR=16`,
`DIRECT_SEND_PERHOP_FACTOR=6`, `DIRECT_SEND_PERHOP_EXTRA_MILLIS=250`.)

Back-solving from the **measured** `suggested_timeout` (flood login 11.26 s, direct-0hop
4.59 s) gives a per-packet **airtime ≈ 0.65 s** at SF8/BW62.5 — and the two formulas agree
on that number, so they predict multi-hop well:

| Path to node | Predicted direct timeout | vs flood (flat) |
|---|---|---|
| 0 hops (neighbour) | ~4.6 s | |
| 1 hop | ~8.8 s | **flood ≈ 11.3 s** |
| 2 hops | ~13.0 s | sits between 1- and 2-hop direct |
| 3 hops | ~17.2 s | |

Takeaways:
- **Each extra hop adds ~4.2 s** to the direct round-trip budget (at this SF/BW).
- **Flood ≈ a 1½-hop direct** in cost, *regardless of actual distance* — it has no hop
  term because the sender doesn't know the hop count. A node 4 hops away reached by flood
  can legitimately need **longer** than flood's flat 11.3 s, which is why flood pushes to a
  distant node are the least reliable traffic on the mesh.
- **Narrow bandwidth dominates.** BW 62.5 kHz (¼ of the 250 kHz default) quadruples
  airtime and therefore every timeout. Moving to a wider BW or lower SF is the biggest
  lever on round-trip time (at the cost of range/sensitivity).

---

## 5. No GPS fix — effects (distinct from "offline")

Captured live (the node lost its fix after a reboot, indoors): a node **with no fix is not
offline** — it boots, logs in (~4.5 s), subscribes, answers polls, and pushes
battery+temperature every 15 s normally. The only difference is the **GPS record**:

- The LPP stream still carries a GPS field, but it reads **`0,0,0` (Null Island)**.
  SubSense's Null-Island guard (`manager._on_readings`, `lat==0 and lon==0`) drops it, so
  the `device_tracker` **stays blank / keeps its last value** while battery and temp flow.
- A **location-only subscription never fires a movement push** with no fix: the great-arc
  distance from `0,0` to `0,0` is 0 m, always below the threshold
  (`telemHasChanged`, `SensorMesh.cpp:152-167`). So a GPS tracker watching only `location`
  with no fix produces **total silence** — a healthy node that *looks* exactly like an
  out-of-range one. This is the ambiguity to watch for: **silence ≠ offline**; it can be
  no-fix, no-movement, or genuinely gone, and the protocol gives no way to tell them apart
  from pushes alone. (A poll disambiguates — it returns the live `0,0` and current
  battery/temp — at the cost of airtime.)
**With a real fix (measured outdoors→indoors, 6 satellites):** the node's own GPS read
`46.820139, 8.231205`; the **same position over the mesh** read `46.8201, 8.2312`.
Two things to budget for:
- **Mesh GPS is quantised to 4 decimal places** — LPP encodes lat/lon as `×10000`
  (`protocol doc §6`), i.e. ~**11 m** resolution at this latitude. Sub-11 m movement is
  invisible; a movement threshold near or below that sits **in the quantisation + jitter
  noise floor**. Observed: with a **15 m** watch, a *stationary* node pushed every 15 s
  because jitter alone crossed it (one read-to-read hop was ~45 m). **Keep movement
  thresholds ≥ ~25 m** or a stationary tracker floods you with "movement."
- **GPS altitude is very noisy** — successive stationary reads gave 163 m then 149 m (true
  ≈ 84 m). Treat altitude as low-confidence; don't drive logic off it.

**Clock side-effect.** On reboot with no fix the node's RTC resets to a hard-coded
**2024-05-15** (`CommonCLI.cpp:200`) until a GPS fix or `clock sync`/`time` sets it. Adverts
and packet timestamps then carry that wrong clock (seen as a stale `last_advert`).
Subscription expiry still works (it's `node_now + duration`, relative), but cross-reboot
freshness/dedup logic that assumes a sane node clock can misbehave. Keep the node
clock-synced (GPS, or `clock sync` from an admin).

---

## 6. Recommended timeouts & harness settings

SubSense currently uses **flat 40 s** waits (login 3×15 s; subscribe 3×40 s; poll 40 s).
That is *safe* (never too short) but wasteful: a dead-node poll hangs 40 s and a dead-node
subscribe burns 135 s. The firmware already computes a better per-request number.

1. **Adopt the companion's `suggested_timeout`** (it's in the `MSG_SENT` event the lib
   already receives) as the base wait, instead of a flat 40 s. Clamp it:
   `wait = clamp(suggested_timeout, floor, ceil)` with **floor ~12 s** (covers the fixed
   10 s binary-req estimate + slack) and **ceil ~20 s direct / ~25 s flood** (covers a few
   hops). This roughly halves worst-case dead-node detection without truncating a real
   in-flight reply. **Exception — the poll (telemetry data reply):** it carries the full LPP
   snapshot, is larger and slower to relay than a login/subscribe ack, and the companion's
   `suggested_timeout` *underestimates* it. Give the poll its own budget — **floor ~25 s,
   ceil ~50 s** — matching field experience (a flood poll reply can take 25–50 s; a 12 s wait
   silently drops it). SubSense regressed here once by sharing the 12 s floor with poll, and a
   live poll timed out at ~13 s even though the node was healthy and had a fix.
2. **Keep ≤3 attempts**, but shorten backoff on the *subscribe* path — 3× plus 40 s waits
   is the single biggest stall. With suggested-timeout-based waits, a 3× subscribe to a
   dead node drops from ~135 s to **~45–60 s**.
3. **Renewal lead time must exceed the retry budget.** With a ~45–60 s worst-case subscribe
   failure, the renewal window needs to leave room for **at least two** attempts before
   expiry. SubSense's `max(120 s, 20%×duration)` is fine for long durations (3600 s → 720 s
   lead) but **thin for short ones** — enforce a **minimum effective duration (≈600 s)** or
   widen the lead (e.g. `max(180 s, 30%×duration)`), so one out-of-range renewal doesn't
   doom the subscription.
4. **Don't trust `out_path_len` as liveness** (§2). Treat "direct" as a cost hint, not a
   reachability signal; only a failed round-trip proves a node is gone.
5. **Mind the duty cycle.** EU868 is ~1% (36 s TX per hour). Bursts of flood retries
   (login+subscribe+poll, each ×3) can exhaust the companion/repeater's airtime budget and
   **stall further sends** — observed as a re-subscribe that got **no `MSG_SENT` for 30 s**
   while both node and companion were otherwise healthy. Rate-limit retries and prefer
   direct paths to conserve airtime.
6. **If you need faster "is it gone?" than the renewal window gives**, add an *occasional*
   liveness poll (push mode alone can't tell quiet from dead), accepting the airtime cost —
   don't poll on a tight timer (that defeats push-first).

---

## 7. Protocol weaknesses — summary

| # | Weakness | Evidence | Mitigation |
|---|---|---|---|
| 1 | **Subscription expires silently**, no node notice; out-of-range across the renewal window = permanent lapse until a re-subscribe succeeds | §3, `SensorMesh.cpp:1144`; measured push stop at deadline | Lead time > retry budget; min duration; §6 |
| 2 | **Pushes are unacknowledged and never retransmitted** (unlike alerts, which retry 4× with ACK tracking) — a lost push is gone until the next trigger | `SensorMesh.cpp:1159-1166` (push, fire-and-forget) vs `:1177-1200` (alert retry queue) | Poll after an expected-but-missing push; keep thresholds sane |
| 3 | **Lost-reply ambiguity**: the node can register a subscribe but its *reply* be lost → subscriber retries, creating a redundant re-subscribe | measured — first subscribe timed out at 41.8 s yet pushes were already arriving under its tag | Idempotent re-subscribe (node overwrites — harmless); don't treat a timeout as "didn't happen" |
| 4 | **Stale path belief**: companion reports `DIRECT` after the route is dead; flood login resets the node's out-path so pushes flood (costlier, less reliable) | §2, `SensorMesh.cpp:484` | Re-learn paths; don't gate on `out_path_len` |
| 5 | **No per-push signal** (SNR/RSSI/hops). Companion radio stats are **global last-packet**, not per-sensor (saw −32/+12 dB during our exchange, −101/−8 a moment later) | protocol doc §7; `get_stats_radio` | Show companion health honestly as companion-level, not per-node |
| 6 | **Push-mode blindness**: an offline node is invisible until the renewal window; reachability only flips after ≥2 failed round-trips | §3, `manager._mark_reachable` | Optional liveness poll; surface "last heard" prominently |
| 7 | **Duty-cycle / airtime exhaustion** can stall the companion's sends (no `MSG_SENT`) under retry bursts | §6, observed 30 s send stalls | Rate-limit retries; prefer direct |
| 8 | **Flood duplicates** waste airtime and arrive 2×+ | §1, measured | Dedupe `(pubkey, node-ts)` |
| 9 | **14-byte `min_deltas` cap**: GPS (11 B) + any 2-byte reading (4 B) = 15 → refused | protocol doc §3; `ClientACL.h` | Watch GPS + one 1-byte reading, or split subscribers |
| 10 | **One subscription slot per subscriber** — a second subscribe overwrites the first (tag, deltas, expiry) | `SensorMesh.cpp:281-298` (`from->extra.sensor.*`) | One watch set per login; use separate logins for independent watches |
| 11 | **Humidity delta unreliable** in 1.19 (`getDataSize` returns 2 for a 1-byte value) | protocol doc §6/§8 | Don't watch humidity |

---

## 8. Reproducing / extending these measurements

Bench harness lives in the scratchpad (not committed): a serial-CLI helper and a
`meshcore`-lib probe with scenarios `info | baseline | poll | subscribe | unreachable |
expiry` and a `WATCH=gps|temp` selector. To re-run, **stop SubSense first** (the companion
accepts a single TCP client) and point the probe at the companion. The off-channel
technique (`set freq 868.0` + `reboot`, restore with `set freq 869.6179809` + `reboot`) is
a clean, reversible, no-unplug way to simulate out-of-range, because the USB CLI stays
reachable regardless of RF frequency.

> All timings are for **SF8 / BW 62.5 kHz** over a 0-hop-or-flood path. Wider BW, lower SF,
> or more hops shift the absolute numbers — but the **shapes** (direct scales per hop,
> flood is flat, expiry is a silent node-side deadline, pushes are unacked) hold.
