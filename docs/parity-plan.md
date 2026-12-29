# SubSense ⇄ Link-Behaviour Doc — Parity Plan

Bring SubSense's behaviour **and** its UI into parity with
[`sensor-link-behavior-and-timeouts.md`](./sensor-link-behavior-and-timeouts.md) (hereafter
**the doc**). Two tracks:

- **Behavioural parity** — make the mesh logic match the doc's recommended timeouts /
  renewal / retry model.
- **Teaching parity** — SubSense should *teach the push model and its limits through the
  interface itself* (chosen scope: **"living model + honesty"**), not with paragraphs of help
  text. The two truths to make felt: **silence is ambiguous** (no-fix / no-movement / out-of-range)
  and **a subscription is a lease that expires**.

> **This file is the brief for the implementing subagents.** Each agent reads *its WP section
> here* + the cited doc sections + its target file(s) + `CLAUDE.md`. Do not re-brief agents in
> prose — point them at a WP id. Keep orchestrator tokens minimal.

## Scope

**In:** backend timeout/renewal/retry changes; web-UI teaching layer (lease timeline, silence
resolver, provenance labels, threshold guidance); tests.
**Out (explicit):** Home Assistant entity/provenance changes (web-UI only this round); a push
expected/gap timeline; a first-run guided tour. Do **not** reintroduce a flow/signal-chain
diagram or the green "signal desk" palette (see `CLAUDE.md` + project memory).

## Already compliant — no work

Flood-dup dedupe `(pubkey, node-ts)`; Null-Island guard; 14-byte `min_deltas` cap; humidity
flag; companion radio health via `get_stats_radio`; reachability only on failed round-trips.
Leave these; don't regress them.

## Current gaps (doc → SubSense)

| # | Gap | Doc § | Track |
|---|---|---|---|
| G1 | Flat 40 s timeouts; ignores companion `suggested_timeout` | §1,§4,§6 | backend |
| G2 | Dead-node subscribe burns ~135 s; retry backoff not duty-cycle aware | §2,§6 | backend |
| G3 | Renewal lead `max(120s,20%)` can be < the retry budget; no min duration | §3,§6 | backend |
| G4 | UI doesn't convey the subscription **lease/expiry** as a lived thing | §3 | teaching |
| G5 | UI doesn't resolve **silence ambiguity** (no-fix/no-move/out-of-range) | §3,§5 | teaching |
| G6 | No provenance: GPS ~11 m quantization, altitude low-confidence, flood/direct + stale-path caveat | §4,§5 | teaching |
| G7 | Companion radio reads as if per-sensor (it's last-packet, any node) | §1,§7 | teaching |
| G8 | Movement-threshold control gives no noise-floor (~25 m) guidance | §5 | teaching |

---

## Shared contracts (define once; both tracks depend on these)

### A. Status fields (backend adds; frontend consumes)
Add to `SensorStatus` (`models.py`), populate in `manager.py`, include in `_sensor_dict` + WS
`sensor` events:

- `subscribed_at: float|None` — epoch when the current subscription was granted.
- `next_renewal_at: float|None` — `expires_at - lead` (lead per §B of WP-B2).
- `gps_fix: bool|None` — `True` if a non-`0,0` location was seen within the last 2 read-cycles,
  `False` if the last location reading was `0,0`, `None` if location never observed.

No other field renames (frontend already reads `expires_at`, `reachable`, `last_heard`,
`unreachable_since`, `route`, `path_known`, `hops`, `scope`, `last_source`, `watches`).

### B. Design vocabulary (frontend; reuse existing CSS vars — no new palette)
- **States → colours:** live = `--ok` (green); in renewal window = `--accent` (blue);
  at-risk (unreachable *and* inside the renewal window) = amber (existing poll/warn amber);
  lapsed/expired = red/`--muted`. Quiet-but-live = neutral `--muted`, **not** red.
- **Badges/chips** reuse the existing `pchip`/chip styling. New chips: `~11 m · mesh`,
  `alt low-confidence`, `direct 0-hop`/`flood` (with a stale-path tooltip).
- Everything **reduced-motion-safe** (no essential info conveyed only by animation);
  escape every interpolated value with `esc()`/`cls()`; a11y per existing patterns.

---

## Work packages

Agent prompt template (fill `<WP>`): *"Read `docs/parity-plan.md` §`<WP>`, the doc sections it
cites, `CLAUDE.md`, and the listed file(s). Implement exactly that WP. Preserve all CLAUDE.md
invariants. Self-verify (syntax/import/targeted test). Report a <15-line diff summary, no file
dumps."*

### WP-B1 — Adaptive timeouts  · file: `backend/subsense/meshcore_client.py` · doc §1,§4,§6
- Capture the companion's `suggested_timeout` from the `MSG_SENT` event (see
  `reader.py` → `MSG_SENT.suggested_timeout`, ms). Subscribe a lightweight handler, or read it
  off the result path.
- Replace the flat `timeout=40`/`timeout=15` on **login, subscribe, poll** with
  `wait = clamp(suggested_timeout_s, floor, ceil)`: **floor 12 s**; **ceil 20 s direct /
  25 s flood** (decide direct vs flood from `contact.out_path_len`). Fall back to the floor when
  no `suggested_timeout` is available.
- Keep ≤3 attempts but shorten the inter-attempt backoff (≤2 s) so a dead-node subscribe drops
  from ~135 s to ~45–60 s. **Do not** hold the companion lock across the backoff (existing invariant).
- Acceptance: a reachable node still logs in/subscribes/polls (unchanged outcomes); a dead node
  now fails subscribe in ~45–60 s (measurable). `python -c "import subsense.meshcore_client"`.

### WP-B2 — Renewal safety + status contract  · files: `backend/subsense/manager.py`, `models.py`, `main.py` · doc §3,§6
- Renewal lead = `max(180, 0.3 * duration)` (was `max(120, 0.2*duration)`), in `_renew_one`.
- Enforce a **minimum effective subscription duration of 600 s** when subscribing (clamp in
  `manager` so even an existing config is safe) and **validate on input** in the add/edit path
  (`main.py`) with a clear error.
- Guarantee a failed renewal leaves room for another: if a renewal fails inside the window,
  schedule the retry so at least one more attempt precedes `expires_at` (tighten
  `_schedule_retry`/`next_retry` vs the window).
- Implement the §A status fields (`subscribed_at`, `next_renewal_at`, `gps_fix`): set
  `subscribed_at`/`expires_at` together on every successful subscribe/renew; compute
  `next_renewal_at` from the lead; derive `gps_fix` in `_on_readings`.
- Acceptance: unit test the lead/min-duration math; `/api/status` shows the three new fields;
  renewal still works against the live node. Keep the one-companion-lock + per-sensor `rt.lock`
  invariants.

> B1 and B2 touch **different files** (meshcore_client vs manager/models/main) → **run in
> parallel**. Shared only via the unchanged `mesh.subscribe/login/poll` call sites.

### WP-F — Teaching layer (living model + honesty)  · files: `backend/subsense/static/{app.js,styles.css}` · doc §3,§4,§5,§7
**One agent** (these share `app.js`/`styles.css` and must be visually coherent; do **not**
parallelise across the same files). Depends on WP-B2's status fields. Three features:

1. **Subscription-lease timeline** (node-detail; compact mirror on the Console node card):
   a slim bar from `subscribed_at` → `expires_at`, with the renewal window (`next_renewal_at`→
   `expires_at`) shaded and a "now" marker that advances on the existing stale-time ticker.
   Label: `subscription · renews HH:MM · expires HH:MM`. Colour by §B state (live/renewing/
   at-risk/lapsed). This makes "a subscription is a lease" visible without text.
2. **Silence resolver** (node card + detail): when a node is quiet (no reading for > ~2×
   read-cycle, reuse the stale ticker), the "last heard" line offers a one-liner *"Quiet —
   normal in push mode"* and an inline disclosure of the causes it can infer from state:
   **no GPS fix** (`gps_fix===false` / last loc `0,0`), **no movement** (location is the only
   watch and `reachable`), **out of range** (`reachable===false` / recent failed round-trip) —
   plus a prominent **Poll to find out** action (reuse the existing Request-reading command;
   surface it here). Teaches silence ≠ offline, and that polling is how you disambiguate.
3. **Provenance labels** (reuse chip styles): on location → `~11 m · mesh` + the `direct N-hop`/
   `flood` path chip with a tooltip *"last-known path, not live reachability"*; on altitude →
   `low-confidence`; relabel the companion-radio tile heading (Console/Connections) to
   **"Companion radio — last packet (any node)"** with a tooltip *"the mesh carries no
   per-push signal; this is companion-level, not per-sensor"*; on the movement-threshold control
   add helper text + a visual noise-floor marker for `< ~25 m` (*"below ~25 m, GPS jitter alone
   triggers pushes"*).
- Acceptance: `node --check static/app.js`; both themes verified; 0 JS errors; a stationary
  no-fix node shows the silence resolver with "no GPS fix"; a live node shows the lease timeline
  counting down. Keep the **one event-log builder** (`eventLog`/`feedRow`), `esc()`/`cls()`,
  pubkey-validation and palette invariants.

### WP-T — Tests + verification  · files: `backend/test_subsense.py`, new backend unit tests · (runs last)
- Extend E2E: assert the lease-timeline element, the silence resolver, and the provenance chips
  render; keep the suite green (currently 12 checks). Add backend unit tests for the timeout
  clamp (B1) and the renewal-lead/min-duration math (B2).
- Restart the backend (editing Python needs it; static edits don't). Orchestrator does the final
  Playwright screenshot read of `#console`, a node `#node/<pub>`, and the silence-resolver state.

---

## Execution order (for the orchestrator)

1. **Phase 1 (parallel):** spawn **WP-B1** and **WP-B2** (different files). Wait for both.
2. **Phase 2 (single agent):** spawn **WP-F** once B2's status fields exist. (If WP-F proves too
   large for one agent, split sequentially: F-a = lease timeline + silence resolver on node-detail;
   F-b = provenance chips + relabels + threshold guidance, rebased on F-a. Never two agents on
   `app.js` at once.)
3. **Phase 3:** spawn **WP-T**; then orchestrator restarts the backend and does the screenshot pass.

**Token discipline:** agents read this file + cited doc §§ + their files only; no code in prompts;
agents return short diff summaries, not file contents. Backend accepts one companion TCP client —
tests/screenshots run against the single live dev instance (port 8088); never start a second.

## Global invariants (every agent)

From `CLAUDE.md`: one companion lock (never across sleep); per-sensor `rt.lock`; push-first framing
(silence is normal — the new UI must *reinforce* this, not cry "offline" on quiet); one event-log
builder; `esc()`/`cls()` on all interpolated values; 64-hex pubkeys; neutral+blue palette with green
reserved for liveness; HA discovery/topic shapes unchanged (we're not touching HA this round).

## Definition of done

Behavioural: dead-node subscribe ~45–60 s (from ~135 s); timeouts driven by `suggested_timeout`
clamped 12–25 s; renewal lead `max(180, 30%)` with a 600 s min duration and a guaranteed
second attempt before expiry. Teaching: a user watching one node can *see* its subscription
lease count toward renewal/expiry, and when it goes quiet is told — in the UI, by state — whether
it's likely no-fix, no-movement, or out of range, with a one-click poll to resolve it; location,
altitude, path and companion-signal all carry honest provenance. Tests green; backend restarted.
