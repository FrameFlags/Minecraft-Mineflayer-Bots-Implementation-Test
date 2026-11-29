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
