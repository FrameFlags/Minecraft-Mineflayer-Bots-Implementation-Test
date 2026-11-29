# Happyman — locator-bar player tracker

## What it does

- Connects at protocol 775 (`26.1.2`; also works on `1.21.11`) and listens to
  the server's `tracked_waypoint` packets. No screen, no dot-reading, no
  camera math — the server supplies player positions directly.
- Handles all waypoint kinds: `vec3i` (exact), `chunk` (centre ±11 blocks),
  `azimuth` (bearing; resolved by two-home triangulation).
- Persists homes, latest player positions, and triangulated fixes to
  `bus/happyman.json` every 10 seconds.
- Runs a tracking cycle every 10 minutes.
- On servers that have `/rtp` + `/sethome`: waits for the 10k funding, buys
  planks, RTPs to three overworld spots, digs a 3-deep shaft, caps it and sets
  homes `1`/`2`/`3`, then repeats per dimension. Enable with
  `HAPPYMAN_USE_HOMES=1`.

## Live-server limitations (fkas.online)

- The server has **no** `/rtp`, `/sethome`, `/home` or `/tp` (verified via
  `/help` and direct command probes). Happyman therefore defaults to
  **listen-only** mode: it tracks continuously from wherever it connects.
- Client-side entity positions are unreliable here — bots that appear
  co-located can be hundreds of blocks apart in server waypoint data. Do not
  use `bot.entity.position` as ground truth; use another client's waypoint
  observation of the same player.
- Waypoints are proximity-limited: a bot only sees players near it. Exact
  `vec3i` at close range, `chunk` at medium range, nothing beyond.
- Consequently, three-dimension verification is not possible on this server;
  the tracker logic itself is verified against real captured packets.

## Run / verify

```bash
node happyman.js bubblez99
node scripts/waypoint-test.js                       # pure tracker unit tests
node scripts/waypoint-probe.js                      # live packet capture
node scripts/verify-tracker-live.js -165 105 -409   # replay real capture
HAPPY_BOT=bubblez99 TEST_BOT=FimfyZog \
OBSERVER_BOT=lifeguard77 node scripts/happyman-verify.js
```

Commands (written to `bus/happyman-local/cmd.json`):
`cycle`, `save`, `goto <x> <y> <z>`, `stopgoto`.

## Result of live verification

- `scripts/waypoint-probe.js` captured **12,820** waypoint packets (23 track,
  10,481 update, 19 untrack) with exact `vec3i` coordinates for ~16 players.
- `scripts/verify-tracker-live.js` replays that real capture through the
  production tracker and finds the target player's exact position.
- `scripts/happyman-verify.js` confirms an independent observer client sees
  the test bot at `-165,105,-409`, but cannot complete the per-dimension
  comparison because `/rtp` does not exist and proximity cannot be forced.

## Always-invisible mode

`lib/invis.js` runs every 10s from `happyman.js`:

1. Reads the active invisibility effect from `bot.entity.effects[14]`
   (mineflayer's effect format).
2. If missing or about to expire, drinks an invisibility potion already in
   the inventory.
3. If none is held, opens the shop, finds the potion category and the item
   whose name/NBT/lore says "invisibility", buys one, then drinks it.

Shop slots are discovered dynamically; `HAPPYMAN_INVIS_CATEGORY` and
`HAPPYMAN_INVIS_SLOT` can override the discovery. Status and failures appear
in `bus/happyman-local/state.json` under `invis`. Force a check with the
`invis` command. On servers without a `/shop` command, it logs
"shop did not open" and retries — it cannot manufacture a potion there.

## Local map site

```bash
node happyman-map.js 3001     # http://127.0.0.1:3001/
```

`happyman.js` appends one sample every 15s to `bus/happyman-history.json`
(position per tracked player). The site reads that plus `bus/happyman.json`
and renders:

- current positions as labelled, colour-coded dots (colour = stable hash of
  the player's UUID)
- historical positions as small dots, with a heatmap of occupied cells
- dimension filters (all / overworld / nether / end)
- a timeline slider and play/pause for scrubbing recorded history
- a "dwell" panel ranking where each player spent the most samples/time
- mouse-wheel zoom and drag-to-pan

## RTP-first recording (important)

Lobby/spawn coordinates are not the real map. The tracker therefore starts
**empty** and ignores every waypoint packet until `rtp.rtp()` confirms a Warp
RTP teleport landed (`state.worldReady = true`). Nothing is written to
`bus/happyman-history.json` before that point — verified: a run that never
RTP'd produced zero tracks and zero samples.

Every history sample stores `{ id, name, dim, x, y, z, kind }` per player.
Names come from tab-list `player_info` packets, so they are present even for
players outside render distance.

## Known blocker on fkas

The compass "Select a Server" GUI is opened and closed by the shared join
workflow. Clicking the TNT entry during that window does not reliably switch
the bot to the lifesteal server (the command probe still sees `/rtp` as
unknown in the lobby). Until that selection is reliable, happyman correctly
refuses to record lobby coordinates. The picker hook is in `happyman.js`
(`windowOpen` → slot 7) and can be driven manually by re-opening the compass.

## Invisibility findings on fkas

- Correct server selector: TNT in the "Select a Server" GUI. The workflow's
  TNT loot selects it; `selectLifesteal()` also clicks slot 7 when a compass
  is available, and `alreadyInLifesteal()` detects `/rtp help` success.
- Invisibility effect id is **13** on protocol 775/26.1.x (not 14).
- The shop's potion category (slot 29) exposes 28 entries over 2 pages whose
  only data is a numeric `potionId` in the `potion_contents` component —
  no readable effect names. `HAPPYMAN_INVIS_TRY_SLOTS=1` buys each potion,
  drinks it and checks the live effect, but splash potions do not reliably
  self-apply from `bot.activateItem()`, so the probe cannot finish unaided.
- Set `HAPPYMAN_INVIS_SLOT=<n>` once the invisibility slot is known.

## Map interactions

- **Hover** a current-position dot: tooltip with the player's name, full
  `x, y, z`, dimension and short UUID.
- **Click** a dot (or a player row): pins that player in the "Pinned player"
  panel with full UUID, current coordinates, dimension, last-seen time,
  sample count and their favourite 16×16 cell. Click the same dot again (or
  the × in the panel) to unpin.
- **Filter** with the search box: matches names or UUIDs; switch between
  "only matching" and "hide matching". The × on each player row hides that
  player from the map and lists (saved in `localStorage`); clear it by
  toggling × again.
- Colours are a stable hash of the UUID; dimension tabs, heatmap, history
  dots, timeline and zoom/pan work as before.

## Home-based travel

Once a home exists for a dimension (`bus/happyman.json`), `rtpHome()` uses
`/home <name>` to return to that fixed observation point instead of a random
RTP. If the home command does not move the bot, it falls back to the Warp RTP
GUI. Position recording still starts only after a confirmed teleport.
