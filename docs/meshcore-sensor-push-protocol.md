# MeshCore Sensor Push Protocol

How a MeshCore sensor node publishes telemetry to a subscriber over the mesh. This is the
protocol SubSense speaks; it is documented from the firmware (`MeshCore 1.19`,
`examples/simple_sensor/SensorMesh.cpp` + `src/helpers/ClientACL.h` +
`src/helpers/sensors/LPPDataHelpers.h`) and the `meshcore` Python library's wire parser.

## 1. Model in one paragraph

A **subscriber** (e.g. a companion radio) logs in to a **sensor node** and registers a set of
**change thresholds** (`min_deltas`). Thereafter the node, on its own read cycle, **pushes its
full telemetry snapshot** whenever any *watched* value has changed by more than its threshold.
The push is **encrypted per-subscriber** and sent **direct** (if a path is known) or by
**region-scoped flood**. This is push-first: the subscriber does not poll on a timer, though an
explicit on-demand poll exists. **Key distinction: the `min_deltas` decide *when* a push
fires; the payload is always the node's *entire* telemetry set.**

## 2. Request types

Sent inside an encrypted `PAYLOAD_TYPE_REQ` to the node; the node answers with
`PAYLOAD_TYPE_RESPONSE`. First payload byte is the request type:

| Code | Name | Purpose |
|------|------|---------|
| `0x01` | `REQ_TYPE_GET_STATUS` | node/radio status |
| `0x03` | `REQ_TYPE_GET_TELEMETRY_DATA` | **on-demand poll** — return current telemetry now |
| `0x08` | `REQ_TYPE_SUBSCRIBE` | register `min_deltas`, start pushes |
| `0x09` | `REQ_TYPE_UNSUBSCRIBE` | stop pushes |

A **login** must happen first (establishes the per-subscriber `shared_secret` used to encrypt
everything). Login role matters: an **admin** login may watch/receive GPS; a **read-only**
(`shared_login`) login may not — the node refuses a GPS delta and strips GPS from its pushes.
Any role at `PERM_ACL_READ_ONLY` or above may subscribe.

## 3. Subscribe — `REQ_TYPE_SUBSCRIBE` (0x08)

### Request payload (after the `0x08` type byte handling)
```
offset  size  field
0       4     push_tag        (opaque id the node echoes on every push to this subscriber)
4       2     timeout_secs    (requested subscription lifetime, little-endian)
6       1     reserved
7       1     min_deltas_len  (3..14)
8       N     min_deltas[]     (packed LPP-style watch entries, N = min_deltas_len)
```

### `min_deltas` entry format
Each watched channel is one entry:
```
1 byte  channel      (TELEM_CHANNEL_SELF = 1 for the node's own readings)
1 byte  type         (an LPP type code, see §6)
k bytes threshold    (k = getDataSize(type); the change that triggers a push)
```
So each entry is `2 + getDataSize(type)` bytes. The whole set is capped at **14 bytes**
(`min_deltas[14]` in `ClientACL.h`).

**GPS is special.** To watch *movement* you use type `LPP_GPS` (136), but the threshold value is
a **4-byte `LPP_DISTANCE`** (metres × 1000) — a minimum move distance. The entry still occupies
`2 + getDataSize(LPP_GPS)=9 = 11` bytes in the array (the extra bytes are unused for the
threshold). This is why **a GPS watch is 11 bytes** and leaves only 3 of the 14 — enough for one
1-byte reading but **not** a 2-byte one (e.g. GPS + voltage = 11 + 4 = 15 > 14 is **rejected**).

### Entry-size / budget table
| Watch | LPP type | entry bytes | fits with GPS? |
|---|---|---|---|
| location (GPS move) | `LPP_GPS` 136 (+DISTANCE) | **11** | — |
| temperature, voltage, humidity*, pressure, current, power, altitude, luminosity, CO₂, direction | 2-byte types | **4** | no (15 > 14) |
| presence, switch, percentage, digital | 1-byte types | **3** | yes (14) |
| distance, energy, frequency, generic, unixtime | 4-byte types | **6** | no |

\*humidity has a firmware size quirk — see §8.

### Validation (node side)
- `min_deltas_len` must be `>= 3` and `<= 14`.
- A read-only (`shared_login`) subscriber that includes any GPS delta is **refused** (reply
  expiry = 0).
- Scope: the node uses the **region of the incoming request packet** if it is a non-wildcard
  region, otherwise its **default region**. That region is what pushes will flood under.

### Response
`PAYLOAD_TYPE_RESPONSE` carrying:
```
expiry_secs   (granted lifetime; 0 means the subscribe was refused)
reserved (2)
scope name    (null-terminated string — the region the pushes will use, e.g. "eu-west")
```
The subscriber also keeps the `push_tag` it sent; every push echoes it so the subscriber can
match pushes to this subscription.

## 4. The push

Every `SENSOR_READ_INTERVAL_SECS` the node runs this cycle (`SensorMesh.cpp` loop):

1. **Build one full telemetry snapshot** — `telemetry.reset()`, add battery voltage
   (channel 1), `querySensors(0xFF, telemetry)` (GPS and any attached sensors), then MCU
   temperature. This is the complete current state, regardless of what anyone subscribed to.
2. **For each subscribed client**, skip if not subscribed / region unknown / expired, else call
   `telemHasChanged(client)`:
   - iterate the client's `min_deltas`;
   - for `LPP_GPS`: compute the great-arc distance between `prev_telem` GPS and the current GPS
     (`GPSLocHelper::calcGreatArcMeters`); trigger if `distance > min_distance`;
   - for any other type: trigger if `abs(current - prev) > min_delta`;
   - **OR across all watched channels** — any one exceeding its threshold triggers;
   - on a trigger, snapshot the **watched** channels into `prev_telem` as the new baseline.
3. **If triggered, send the push** as a `PAYLOAD_TYPE_RESPONSE` datagram:
   ```
   4 bytes  push_tag        (this subscriber's tag)
   4 bytes  timestamp       (node's getCurrentTimeUnique() — unique per push)
   N bytes  telemetry       (the FULL LPP buffer; read-only subscribers get it with GPS stripped)
   ```
   - **Encrypted with the subscriber's `shared_secret`** (`createDatagram(PAYLOAD_TYPE_RESPONSE,
     client.id, shared_secret, ...)`), so only that subscriber can read it — pushes are **not**
     decodable by everyone.
   - **Routing**: `sendDirect(out_path)` if a direct path to the subscriber is known, otherwise
     `sendFloodScoped(scope)` under the subscription's region.

**First push is immediate.** `prev_telem` starts zeroed, so on the first evaluation after a
subscribe the GPS great-arc from (0,0) to the real position is enormous (or a numeric delta from
0 is large) and the node pushes right away, seeding the baseline.

**Trigger vs payload (the important part):** the `min_deltas` only choose *when* the node sends.
Every push carries the node's **entire** telemetry snapshot — so readings that are *not* watched
(e.g. battery/temperature when only location is watched) still arrive on every push; they simply
have no trigger of their own and go stale between pushes (or until an on-demand poll).

## 5. Poll — `REQ_TYPE_GET_TELEMETRY_DATA` (0x03)

An explicit, on-demand request that returns the node's **current full telemetry immediately**,
independent of any subscription (and even while the node is otherwise quiet). Same LPP encoding
as a push, but no `push_tag`/timestamp framing. Used to force a fresh snapshot.

## 6. Telemetry encoding (Cayenne LPP)

Telemetry (in pushes, polls, and `min_deltas` values) is Cayenne-LPP: a packed stream of
`channel(1) · type(1) · data(k)` records. `data` is the value × multiplier, big-endian, signed
where noted.

| Type | Code | Bytes | Multiplier | Signed | Unit |
|---|---|---|---|---|---|
| Digital input/output | 0 / 1 | 1 | 1 | no | 0/1 |
| Analog in/out | 2 / 3 | 2 | 100 | yes | — |
| Generic sensor | 100 | 4 | 1 | no | — |
| Luminosity | 101 | 2 | 1 | no | lux |
| Presence | 102 | 1 | 1 | no | bool |
| Temperature | 103 | 2 | 10 | yes | °C |
| Relative humidity | 104 | 1* | 2 | no | % |
| Barometric pressure | 115 | 2 | 10 | no | hPa |
| Voltage | 116 | 2 | 100 | no | V |
| Current | 117 | 2 | 1000 | no | A |
| Frequency | 118 | 4 | 1 | no | Hz |
| Percentage | 120 | 1 | 1 | no | % |
| Altitude | 121 | 2 | 1 | yes | m |
| Concentration | 125 | 2 | 1 | no | ppm |
| Power | 128 | 2 | 1 | no | W |
| Distance | 130 | 4 | 1000 | no | m |
| Energy | 131 | 4 | 1000 | no | kWh |
| Direction | 132 | 2 | 1 | no | ° |
| **GPS** | **136** | **9** | lat/lon ×10000, alt ×100 | — | 3B lat + 3B lon + 3B alt |
| Switch | 142 | 1 | 1 | no | 0/1 |

\* **Humidity size quirk:** the type comment says 1 byte, but `getDataSize(LPP_RELATIVE_HUMIDITY)`
returns **2** in `1.19`. So its `min_deltas`/`prev_telem` slot is sized 2 bytes while the encoded
value is 1 byte — humidity deltas are unreliable; avoid watching humidity.

## 7. What the host (meshcore_py) actually receives

The Python lib parses a push (`PacketType.BINARY_RESPONSE` → `BinaryReqType.PUSHED_TELEMETRY`,
`reader.py`) into an event payload of **exactly**:
```
{ tag, pubkey_pre, timestamp, lpp:[ {channel, type, value}, … ] }
```
There is **no SNR, RSSI, path length, or hop count** in a telemetry push or poll — the firmware
does not attach radio metadata to these frames. Per-packet signal lives only in the separate
RX-data log stream (`PUSH_CODE_LOG_RX_DATA`, must be enabled, last hop only); the companion's own
radio health is available via `get_stats_radio()` (noise floor, last RSSI/SNR, air time).

**Flood duplicates:** a flood push can reach the companion by several paths, delivered as several
identical `PUSHED_TELEMETRY` events sharing the same node `timestamp`. Dedupe on
`(pubkey, timestamp)`.

## 8. Subscription lifetime & renewal

The subscription expires at `expiry_timestamp = now + timeout_secs`. The node silently stops
pushing once expired. The subscriber must **re-subscribe before expiry** to keep the stream
alive (SubSense renews at ~`max(120s, 20% of duration)` before expiry). `REQ_TYPE_UNSUBSCRIBE`
(0x09) clears the subscription immediately.

## 9. Privacy / scope summary

- Pushes are **encrypted per-subscriber** (login `shared_secret`) — not readable by the wider mesh.
- Pushes flood under a **region scope** (transport keys derived from the region name), so only
  nodes in that region relay/observe the ciphertext.
- A **read-only** subscriber never receives GPS (the node strips it with `copyTelemWithoutGPS`).

## 10. Quick reference — gotchas

- **Watch = trigger, not filter.** You always receive the full telemetry; you only pick what makes
  the node send.
- **14-byte `min_deltas` cap.** GPS(11) + any 2-byte reading(4) = 15 → refused. GPS + one 1-byte
  reading(3) = 14 → OK.
- **First push is immediate** (zeroed baseline); thereafter only on a real threshold crossing.
- **Stationary GPS node = silence.** If location is the only watch and the node doesn't move, no
  push fires at all; battery/temp go stale until it moves or you poll.
- **Read-only can't watch or receive location.**
- **No per-push SNR/hops.** Use the RX log or companion radio stats instead.
- **Humidity deltas are unreliable** in 1.19 (size mismatch).

## Source references
- `MeshCore/examples/simple_sensor/SensorMesh.cpp` — `handleRequest` (subscribe/unsubscribe),
  the read-cycle push loop, `telemHasChanged`, `copyTelemWithoutGPS`, `hasGPSDelta`.
- `MeshCore/src/helpers/ClientACL.h` — per-subscriber state (`push_tag`, `scope_region_id`,
  `expiry_timestamp`, `min_deltas[14]`, `prev_telem[14]`).
- `MeshCore/src/helpers/sensors/LPPDataHelpers.h` — LPP type codes, sizes, multipliers.
- `MeshCore/src/Packet.h` / `BaseChatMesh.*` — `PAYLOAD_TYPE_RESPONSE`, `REQ_TYPE_*`.
- `meshcore` (pip) `reader.py` — host-side parse of `PUSHED_TELEMETRY` / telemetry responses.
