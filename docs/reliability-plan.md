# SubSense reliability plan — provenance, uncertainty, and no silent assumptions

Status: proposal. Grounded in a live field test (a GPS node carried out of direct range
and back over a multi-hop mesh) plus the firmware/timing work in
`sensor-link-behavior-and-timeouts.md`. The theme the whole plan serves: **never present
inferred, cached, or approximate data as current fact — and make every place a value
might be wrong visible at the point it's shown.**

## What the field test showed (evidence this plan is built on)

A subscribed GPS node was walked from beside the companion out to the edge of the mesh
and back. Signal and routing, as SubSense recorded them:

| Phase | Observed | What it proves |
|---|---|---|
| At companion | `direct 0-hop`, rssi ≈ −16 dBm, SNR ≈ 13, a push every ~15–30 s | strong direct link, per-push signal is reliable here |
| Walking out | rssi decays −16 → −27 → −50 → −63 → −78 → −94 → **−104**, still `direct 0-hop`; SNR 14 → −9 | signal degrades smoothly and **non-monotonically** (terrain/multipath), but routing stays direct to the last gasp |
| Dead zone | **22 min of total silence** after the −104 push; poll ×2 timed out; a `discover_path` returned "ok" but learned nothing | direct-routed **pushes just stop** when the link dies — they do **not** fall back to flood |
| Node still alive | adverts arrived at `hops=0` (−99…−101, faint direct LOS) and once at **`hops=7`** (−94, relayed) | the node was reachable **downlink** the whole time; "offline" was wrong |
| Recovery | a fresh multi-hop advert taught the path → a forced **re-subscribe flooded out and the node confirmed** → telemetry resumed as `route=flood`, steady −89/−90 dBm | recovery needs a **learned flood path + re-subscribe**, not the cached direct path |

Two more facts surfaced: a **power cycle silently dropped the node-side subscription**
while SubSense still showed `subscribed=true`; and the node reports its own flood **scope**,
which differed from the configured region.

## Principles

1. **Provenance on every datum.** Each surfaced value carries *source* (push / poll / advert /
   companion / cache), *confidence* (`exact` / `approx` / `stale` / `inferred` / `unknown`),
   and *age*. This already exists ad-hoc (the `≈` hop marker, `low-confidence` GPS chip,
   "last heard"); make it a consistent, enforced vocabulary — see WI‑8.
2. **Liveness ≠ reachability.** "We heard from the node" (any inbound: push, poll reply, or
   advert) is different from "a command round-trip succeeded." Never collapse them.
3. **Our bookkeeping ≠ the node's state.** A lease we are tracking, a cached path, a
   configured scope — each is an *assumption about the node* that can be stale or simply
   wrong. Show it as assumed, and reconcile against ground truth when it arrives.
4. **Prefer an honest blank or an explicit "unknown" to a confident wrong value.** (Already
   applied once: last-hop signal on subscribe/unsubscribe confirmations was removed because
   it could not be attributed — it grabbed other nodes' packets.)
5. **Report observed facts; never infer the *cause* of an absence.** SubSense sees only what
   crosses the mesh. "Last heard *N* min ago," the signal/path of frames we *did* receive, and
   "commands are not getting a reply" are facts. *Why* a node is quiet — not moving, out of
   range, asleep, duty-throttled — is not observable from here, so SubSense must not guess it.
   Cautionary tale from the field test: with the **firmware source and direct serial access**
   we confidently diagnosed a 12-min silence as an airtime/duty-cycle throttle and worked out
   the token-bucket math — then read the node's own stats and found it at **50% duty with 91 s
   of transmit time**, nowhere near throttled. Full access still misdiagnosed it; SubSense,
   seeing far less, has no business asserting a cause. A **design-time** estimate from fixed
   radio parameters (WI‑9) and a **measured** sliding-window rate (WI‑10) are fine — they are
   computed or observed, not guessed about node state.

## Work items

Priority: **P1** = correctness/honesty gaps the field test hit directly. **P2** = resilience.
**P3** = nice-to-have.

### WI‑1 (P1) — Record each push's *own* path (hops/route), not the contact cache
- **Problem.** Flood pushes logged `hops=None`: the push's route/hops come from the cached
  contact path (`contact_path_now`), not the packet. So a push that demonstrably rode a
  multi-hop path shows "flood, unknown hops," while an advert on the same mesh showed `7h`.
- **Change.** The push is already correlated to its RX-log frame for signal; read that
  frame's `path_len`/`route_type` and store them as the push's route/hops. Fall back to the
  contact cache only when no frame correlates, and mark that fallback as `inferred`.
- **Assumption removed:** "the cached path is this push's path."

### WI‑2 (P1) — Split reachability into *liveness* and *command-reachability*; never assert "out of range"
- **Problem.** SubSense logged `offline — likely out of range` while the node was alive and
  adverting three minutes later. The flag was driven only by failed command round-trips.
- **Change.** Track `last_inbound_at` (push **or** advert **or** poll reply) = liveness, and
  `last_command_ok/fail` = the uplink path, separately. The `Reachable` signal reflects
  command-reachability only. Copy becomes "not answering commands · last heard *N*m ago"
  instead of "out of range." **Any inbound advert immediately clears the alarm.** Expose both
  in HA (a `last_heard` attribute distinct from reachability) so automations don't treat a
  quiet-but-alive node as gone.
- **Assumption removed:** "commands failing ⇒ node is gone." (The uplink can fail while the
  downlink is fine — we saw exactly this at −100 dBm.)

### WI‑3 (P1) — Show the subscription as *assumed vs confirmed*; let renewal self-heal
- **Problem.** A power cycle made the node forget its subscription; SubSense kept showing
  `subscribed=true` and waited for pushes that would never come.
- **Change.** (a) Show the subscription as **assumed vs confirmed**, not a flat boolean:
  "subscription assumed active (lease → HH:MM) · last push *N*m ago"; mark it *confirmed* only
  while recent pushes back it up. Do **not** assert a reason when pushes stop. (b) Keep the
  existing renewal retry running (it already re-subscribes when a round-trip succeeds) so a
  node that forgot its subscription recovers on its own — an **action**, not a displayed
  guess about why it stopped.
- **Assumption removed:** "our lease record reflects the node's actual subscription."

### WI‑4 (P2) — Auto-recover routing when the direct link dies but the node is reachable multi-hop
- **Problem.** The companion clung to the stale `direct 0-hop` path; polls and `discover_path`
  kept routing into the dead link. Recovery was manual: a fresh multi-hop advert, then a
  forced re-subscribe over flood.
- **Change.** When command round-trips fail repeatedly on a direct path **and** a multi-hop
  advert for that node has been heard, reset the contact path (to flood / adopt the advert's
  path) and retry — then re-subscribe so telemetry resumes over the mesh. Essentially automate
  the manual recovery the field test required.
- **Assumption removed:** "the cached direct path is still usable."

### WI‑5 (P2) — Report silence as an observed fact, never a diagnosis
- **Problem.** The 22-min gap had several possible causes (not moving / out of range / asleep /
  duty-throttled) and SubSense cannot tell them apart — nor can anyone from the mesh alone
  (see principle 5). Any label it picks is a guess dressed as a diagnosis.
- **Change.** Surface only what is observed: "last heard *N*m ago," the signal/path of the
  last frames actually received, and — separately — "last command got no reply." Keep framing
  push-model quiet as normal. **Do not** classify the silence ("out of range," "stationary,"
  "throttled") anywhere in the UI, HA, or logs. KISS: fewer states, all of them true.
- **Assumption removed:** "we can tell *why* it went quiet."

### WI‑6 (P2) — Show the node's *actual* scope and flag any mismatch with config
- **Problem.** The UI shows the configured region while the node floods with its own scope;
  the two differed for the entire test.
- **Change.** Treat the node-reported scope as the source of truth for display; when it
  differs from the configured region, show "configured *X* · node reports *Y*" rather than
  silently showing the config value.
- **Assumption removed:** "configured scope = the scope the node actually uses."

### WI‑7 (P2) — Validate the push/last-hop correlation and label its confidence
- **Problem.** Push signal is a ±3 s "nearest frame" heuristic. It was reliable in the field
  test (steady −89/−90), but the identical heuristic on confirmations grabbed the wrong node's
  packet (−98 for a −16 node) and had to be removed.
- **Change.** Restrict the correlation to a plausible frame (a telemetry/response payload
  type within the window); if the only candidates are a type/strength mismatch, mark the
  signal lower-confidence or omit it rather than assert it. Keep the `≈` marker on anything
  time-matched.
- **Assumption removed:** "the nearest packet in time is this push's packet."

### WI‑8 (P1, umbrella) — One provenance/confidence vocabulary across UI and HA
- Every surfaced datum — signal, path/hops, position, scope, reachability, subscription,
  battery/temperature — gets a consistent `{source, confidence, age}` and a consistent way of
  showing it (the existing `≈`, `low-confidence`, "last heard," and "unconfirmed" patterns,
  unified). HA entities carry the provenance as attributes so downstream automations can gate
  on confidence instead of trusting a bare value. This is the frame the rest of the plan
  hangs on.

### WI‑9 (P2) — Design-time airtime hint on the subscription dialog
- **Why.** Signal/GPS blind spots are a real operational problem: if the chosen GPS threshold
  is too tight for how fast the node moves, pushes outrun the radio's airtime budget and the
  track loses resolution. This is computable up front from fixed radio parameters — **no
  runtime assumption about the node.**
- **The number.** One push's airtime at **SF8 / BW 62.5 kHz / CR 4/8** is ≈ **0.28 s** (20 B)
  to **0.44 s** (40 B) — call it ~**0.38 s** for a typical GPS frame. Sustainable push interval
  = `airtime / duty_cycle`; the fastest speed a threshold *D* can keep up with is
  **`v_max = D × duty_cycle / airtime`**:

  | GPS threshold | 50% duty (fw default) | 10% duty | 1% duty |
  |---|---|---|---|
  | 10 m | ~13 m/s (47 km/h) | ~2.6 m/s (9.5 km/h) | ~0.26 m/s (0.9 km/h) |
  | 25 m | ~33 m/s (119 km/h) | ~6.6 m/s (24 km/h) | ~0.66 m/s (2.4 km/h) |

- **Change.** In the subscribe dialog, show a static line for the chosen threshold, e.g.
  "≈ 0.38 s airtime per push · keeps up to ~X m/s before the airtime budget throttles." The
  duty cycle is a node setting SubSense may not know at design time; present the common bands
  (or let the user pick), and note the firmware default is 50%. Framed as guidance, not a
  prediction of node state.
- **Field note.** The test node read **50% duty**, so its real ceiling at a 10 m threshold is
  ~47 km/h — i.e. airtime was never the walk's constraint. The hint would have said so.

### WI‑10 (P2) — Runtime *observed* sustainable-rate signal
- **Why.** Complements WI‑9 with measured reality: a sliding window over the airtime of the
  pushes we **actually received** (we have per-frame sizes/timestamps). If observed push
  airtime over the window exceeds the sustainable fraction, surface "pushing above a
  sustainable rate for this radio" — honest because it is **measured from real frames**, not
  inferred node state. It says nothing about *why*; only that the rate we are seeing is high.
- **Assumption avoided:** this is explicitly *not* WI‑5 territory — it reports a measured rate,
  never a cause for silence.

## Non-goals / don't regress
- Do **not** reinstate last-hop signal on subscribe/renew/unsubscribe confirmations — it is
  not attributable (see WI‑7's evidence).
- Keep adverts' signal as `exact` (the node's key is in the packet) and push/poll signal as
  `approx` — never relabel one as the other.
- Keep "quiet but alive" nodes *available* in HA; silence is normal in a push model.
- Do **not** classify *why* a node is quiet (out of range / stationary / asleep / throttled)
  anywhere — not in the UI, HA, or logs. Report observed facts only (principle 5, WI‑5).

## Suggested order
WI‑8 (vocabulary) → WI‑1, WI‑2, WI‑3 (the P1 honesty gaps) → WI‑4, WI‑7 → WI‑9 (static hint) →
WI‑6, WI‑5, WI‑10.
