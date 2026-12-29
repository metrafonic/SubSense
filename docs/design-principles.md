# SubSense design principles

These are the rules SubSense is built to. They exist because MeshCore is a **shared,
low-bandwidth, duty-cycled RF mesh** — airtime is scarce and every transmission is paid for by
the whole network, not just you. Decisions should be re-checked against the ones below.

## 1. Push-first. Polling is the exception, never the model.

- **No background polling, ever.** The steady state is *subscribe and wait*. A poll loop is
  antisocial on a shared medium and does not scale — N subscribers polling M nodes is N×M airtime
  for data that mostly hasn't changed. A subscription moves the decision to the node, which sends
  only on a real, thresholded change (see `meshcore-sensor-push-protocol.md`).
- **A transmission (poll, re-subscribe, path reset) is allowed when it is deliberate and
  net-positive for the user or the network** — not only when a human clicks it. The test is not
  "did a person trigger it?" but *does this one action do more good than the airtime it costs?*
  Examples that pass:
  - **Request reading** — a user forces a fresh snapshot a stationary node won't send on its own.
  - **Path discovery** — establishes a *direct* route and **reduces future flood airtime** (it
    pays for itself).
  - **Recovering a lost subscription** — if a node has been out of range for, say, a couple of
    days, re-subscribing when it returns is net-positive: a working threshold-based subscription
    is far cheaper over time than leaving it dead (and relying on manual polls), and it restores
    the node to useful service. So the renewal/retry loop *is* allowed to transmit on its own —
    because the outcome helps the network, not because a human asked.
  What is **not** allowed is the opposite: **routine background polling on a timer** — repeatedly
  asking for data that probably hasn't changed. That spends airtime for no net gain and does not
  scale. If an automatic transmission can't articulate the net-positive outcome, it shouldn't fire.
- **It must always be obvious what polls and what doesn't.** Every on-demand/poll action is
  explicitly marked — the amber `poll` tag, the `network` tag on path discovery, the `↑` outbound
  arrow in the Live log — and is visually distinct from passive push data (`↓`). The user should
  never have to guess whether SubSense is quietly polling behind their back. (It isn't.)

## 2. Stay true to the MeshCore ethos.

Work *with* the firmware's design, not around it: region-scoped flood, per-subscriber encryption,
the 14-byte `min_deltas` budget, trigger-vs-payload. Surface those honestly in the UI (the
"push trigger" framing, the byte budget meter, "direct · N hops") rather than hiding or faking
them.

## 3. Honesty over feature-theater.

- **Only show data we actually have.** We removed per-push SNR/hops because the firmware doesn't
  provide them; the companion's radio health is shown but labelled "companion, not per-sensor."
- **Don't imply a capability we can't deliver.** Label the uncertain plainly ("outbound path",
  "likely out of range") instead of dressing it up as more than it is.
- **Empties and errors guide the user** (toasts, contextual recovery actions), they don't just
  fail silently.

## 4. KISS.

Vanilla JS with no build step; one companion connection behind one lock; minimal moving parts.
Prefer the simplest thing that is correct over the clever thing.

## 5. Controls must map to real intents in this domain.

Every button corresponds to a meaningful mesh action — nothing exists just to fill a toolbar. The
logical per-node set:

- **Request reading** (an explicit, labelled poll) — the one everyday on-demand action.
- **Edit watches / threshold / region** — reconfigure what triggers a push (re-subscribes over
  the mesh).
- **Subscription on/off** — a 24/7 subscription costs node airtime; it shouldn't run unless you
  want it. Pausing unsubscribes; the renewal loop respects it.
- **Remove** — lifecycle end.
- **Re-discover path** — *recovery only*, surfaced when a node is unreachable/flood-stuck; not a
  standing everyday button.

If a control doesn't answer a real "what would I actually do to this node?", it doesn't ship.

## 6. Companion-agnostic.

No coupling to any specific companion implementation. SubSense talks to *any* MeshCore companion
over TCP / serial / BLE; it must not assume a particular dashboard, API, or vendor.

## 7. Any telemetry type, not just GPS.

Location is the headline use case but nothing is GPS-specific. Any LPP reading a node reports is
handled and declared to Home Assistant on first sight (the node sends its full telemetry on every
push, so battery/temperature/etc. surface for free).

## 8. Fit Home Assistant natively.

MQTT Discovery, one HA **device** per node, correct availability (bridge LWT + per-node),
`has_entity_name`, retained config, clean removal. Controls (switch / number / text) round-trip
back to the mesh. A SubSense node should feel like a first-class HA device, not a bag of topics.

## 9. Optional, proxy-friendly auth.

Web auth is optional — off when SubSense sits behind an auth proxy — but when enabled it fails
**closed**, binds the session token to the password hash with an expiry, and the WebSocket is
origin-checked. Secrets never leave in API responses.

## 10. Treat airtime as the scarce resource it is.

Across all of the above, the throughline: **minimise transmissions, and justify each one** — it
is either a deliberate, visibly-marked user choice *or* a clearly net-positive automatic action
(recovering a dropped subscription, optimising a route). Routine timer polling is never justified.
When in doubt, do nothing on the air and wait for a push.
