# Farpad relay

The part of Farpad that connects two devices. It runs in the same Cloudflare
Worker that serves the website (see `wrangler.jsonc` at the top of the
repository), on the free plan. It passes sealed frames between the two seats
of a room and cannot read them. It is adapted from
[Farboard](https://github.com/EMRahman/Farboard)'s relay.

A relay is **private** by default: only its owner can start pads, and anyone
they invite can join. With **public hosting** switched on, anyone using the
site can start pads, up to a daily limit.

## Settings

Set these in the Cloudflare dashboard under the Worker → **Settings →
Variables and Secrets**. They take effect straight away and survive
redeploys (`keep_vars`). None of them is in `wrangler.jsonc`, so every copy
starts out private.

| Name | Kind | What it is |
| --- | --- | --- |
| `OWNER_KEY` | secret | Starts pads on a private relay, and skips the daily limit on a public one. Never needed to join a pad. At least 16 characters. |
| `PUBLIC_HOSTING` | variable | `true` lets anyone start pads, within the limits below. Off unless set. |
| `DAILY_ROOM_LIMIT` | variable | With public hosting, new pads per UTC day. Default `50`; `0` pauses new pads. |
| `HOURLY_ROOMS_PER_NETWORK` | variable | With public hosting, new pads one network may start per hour. Default `10`. |
| `ALLOWED_ORIGINS` | variable | Other web addresses allowed to use this relay, comma-separated, e.g. `https://emrahman.github.io` for the GitHub Pages copy. The Worker's own address is always allowed. |

## What it does and does not do

- **One Durable Object per pad**, with two seats. Opening a pad needs the
  owner key, or public hosting within its limit. The invite fills the second
  seat, and after that the room is closed to anyone else. Each device keeps a
  seat token, so it can reconnect after a reload or a phone going to sleep.
- **Passes sealed frames along without reading them.** Frames are `h…`
  (handshake, sealed with a key from the invite link) or `s…` (session,
  sealed with keys only the two devices hold). The relay stores the two
  seat-token hashes, when the room was made, who has left, and the day's
  message count. Nothing else.
- **Limits sized for two people working together:** frames up to 64 KB,
  bursts of 60 frames and then 8 a second per connection, 20,000 frames per
  room per day, and six connections per room at most. Keep-alive pings count
  too. Chat, drawing, typing and secrets all look the same to the relay, so
  per-feature limits are enforced by the apps.
- **Forgets rooms** a day after anyone last spoke in them, or once both people
  have left, followed by the same one-day clean-up.
- **What it sees:** both people's IP addresses, when they connect, and how many
  frames of which padded size they send. For public hosting, it also keeps a
  count of new pads per network for the current hour, keyed by a hash of the
  day and the address.

## Cost on the free plan

The site's files are served free and without limit; only the relay uses the
Workers Free plan's allowance. WebSocket messages to a Durable Object are
billed at 20 per request, and hibernation means an idle pad uses nothing.

- A typical pad (a few minutes of chat, a sketch, a password) is a few hundred
  frames, well under 100 requests.
- The worst case is a pad at its 20,000-frame daily cap, about 1,000 requests.
  At the default 50 pads a day, even if every one of them hit the cap, that
  is about half of the free 100,000 daily requests.
- Long, busy sessions keep a Durable Object awake, which uses the free plan's
  duration allowance. If any daily allowance runs out, pads stop working
  until midnight UTC. The free plan never bills you; it stops instead.

## Watching it

- `GET /v1/stats` returns `{ publicHosting, dailyLimit, roomsToday, remaining, resetsAt }`.
- Workers Logs shows one line per attempt to open a pad:
  `{"event":"room-created","roomsToday":7,"dailyLimit":50}`, or
  `"room-refused"` with `"reason":"daily"` or `"network"`.

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /v1/info` | `{ app, proto, ownerKeySet, originAllowed, publicHosting }` |
| `GET /v1/stats` | With public hosting: the day's count and limit |
| `POST /v1/verify` | `{ key }` → `204` if it is the owner key, `401` if not |
| `GET /v1/rooms/:roomId` | WebSocket into a pad's room |

## Developing

From the top of the repository:

```sh
npm install
cp .dev.vars.example .dev.vars   # then put an OWNER_KEY in it
npm run dev                      # site and relay at http://localhost:8787
npx wrangler dev --var PUBLIC_HOSTING:true --var DAILY_ROOM_LIMIT:3
npm test                         # includes this folder's rule tests
```
