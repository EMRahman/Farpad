# Farpad

<p align="center">
  <img src="docs/splash.svg" alt="Farpad: a private, temporary pad for two. Chat, sketch and shared text, end-to-end encrypted, gone when you close it." width="100%" />
</p>

A private, temporary pad for two people: **chat**, a **shared sketch board**
and a **shared text box**. Open it by link or QR code: no accounts and
nothing to install. Everything is end-to-end encrypted, and nothing is kept
once you both close it. It runs on
[Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/)
on the free plan.

Farpad is a sibling of [Farboard](https://github.com/EMRahman/Farboard) and
uses the same relay design, with chess replaced by a pad and a stronger
handshake.

**Use it:** <https://farpad.ehsanr-web.workers.dev> (Cloudflare), or
<https://emrahman.github.io/Farpad/> (GitHub Pages, using the same relay).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/EMRahman/Farpad)

## What it is for

- **Handing over a password, API key or recovery code** while you are on a
  call. Send it as a *secret*, compare the safety code, and it disappears a
  minute after it is opened. Nothing is left in email or Slack history.
- **Moving text between your own devices.** Show the QR code on your laptop,
  scan it with your phone, and paste across.
- **Talking to someone you just met** without swapping phone numbers or
  agreeing on an app.
- **Explaining with a sketch:** directions, a diagram, a floor plan, or tech
  support for a relative.
- **Working on a snippet together** with someone outside your workspace.
- **A stand-by channel** when your usual chat service is down (see the caveats
  below).

## How safe is it, honestly?

**Much safer than** email, SMS, Slack or any service that stores what you
paste, because the server can't read anything and keeps nothing. **Less safe
than Signal**, for reasons that are part of the design and can't be patched.
The app's [security page](public/security.html) explains all of this for
non-specialists. In short:

**What protects you**

1. **The invite secret never reaches a server.** It travels in the link's
   `#fragment`, which browsers do not send. The page wipes it from the address
   bar as soon as it has read it.
2. **Fresh keys every time the devices meet.** Both sides make new ECDH
   (P-256) key pairs and agree a session key. The handshake is sealed with a
   key from the link, and the link also salts the session keys. So the relay
   can't take part without the link, and the link alone can't decrypt
   recorded traffic (forward secrecy).
3. **A five-emoji safety code (30 bits)** is shown on both screens. The guest
   commits to its key before it sees the host's, so someone in the middle
   can't search for a key that makes the codes match. If the codes match
   when you compare them over a call, nobody is in the middle, not even
   someone who saw the link and controls the relay.
4. **AES-256-GCM** with a separate key for each direction, and counters that
   reject anything replayed or bounced back.
5. **Padding** to fixed sizes (256 B to 46 KB), so the relay can't tell a
   short password from a long one.
6. **No content is stored.** The relay keeps two hashed seat tokens and a
   message count for a day. The pad itself lives only in the two tabs.

**Why it is weaker than Signal**

1. **The code is served fresh on every visit.** Signal ships signed app
   builds, and its Android app can be rebuilt from source and checked. A web
   page is whatever the server sends that time. Whoever controls the
   deployment could serve a modified page that leaks keys, possibly to a
   single visitor. That includes the site owner, anyone who takes over their
   Cloudflare or GitHub account, and Cloudflare itself. End-to-end encryption
   protects you from a relay that only watches, not from one that changes the
   code. Self-hosting moves that trust to you.
2. **No lasting identity.** Signal remembers each contact's identity key and
   warns you if it changes. Every pad starts from zero; trust comes only from
   how the link travelled and whether you compared the code.
3. **The link is the invitation.** Whoever opens it first takes the seat. If
   that happens, the real guest is turned away and the codes won't match, but
   you only notice if you check.
4. **Metadata is visible.** The relay (and Cloudflare) sees both IP addresses,
   connection times and approximate traffic volume. Signal works hard to hide
   who talks to whom.
5. **A browser tab is a weaker sandbox than an app.** Extensions with access
   to all sites, screen sharing and clipboard history can all expose what you
   see.
6. **Simpler, unaudited cryptography.** Signal has a double ratchet that
   re-keys with every message, post-quantum protection in its key exchange,
   and years of formal analysis and audits. Farpad uses one ECDH exchange per
   meeting, with no ratchet and no post-quantum protection, and nobody
   independent has reviewed it. It was written recently, with AI help.

**How reliable is it?** Both people must be online at the same time; nothing
is stored for later. If both tabs close, the pad is gone. It depends on
Cloudflare: an outage, or a network that blocks `workers.dev`, takes it down,
so it is a reasonable stand-by for a chat outage but not a
censorship-resistant tool. The public site has daily limits to stay within
the free plan.

**Don't rely on it** where being found out could put someone in danger. Use
Signal for that.

## Using it

1. **Start a pad**, optionally with your name. You get a link and a QR code.
2. Send the link to one person, or let them scan the code.
3. When they join, you both see a **safety code** of five pictures (top
   right). Compare it over a call or side by side, then tap **They match**.
4. Chat, sketch or type. On a phone, chat, sketch and text are tabs; on a
   wide screen, chat sits beside the other two.
5. Tap 🔒 to send a **secret**. It stays hidden until they tap it, and is
   deleted from both screens a minute after it is opened.
6. **Leave** wipes the pad from your device and tells the other person. Once
   both have left, the pad is closed for good.

Reloading the page rejoins and fetches the content back from the other
device, if it is still open. It also makes new keys, so the safety code
changes and has to be compared again. Reopening the invite link on the same
browser within a day gets you your seat back.

## Running it

```sh
npm install
cp .dev.vars.example .dev.vars   # then put an OWNER_KEY in it
npm run dev                      # http://localhost:8787 (a private relay)
npx wrangler dev --var PUBLIC_HOSTING:true   # as a public relay
npm test
```

To try both sides on one machine, open the invite in another browser or a
private window. A second tab in the same window shares storage with the
first; changing `localhost` to `127.0.0.1` in the link also works.

## Deploying

The repository deploys as one Cloudflare Worker: the static site in
`public/`, plus the relay. On the Workers Free plan it cannot cost anything.

1. Cloudflare dashboard → **Workers & Pages → Create → Import a repository**,
   choose this repository, deploy command `npx wrangler deploy`. Every push
   to `main` then redeploys it.
2. Worker → **Settings → Variables and Secrets**:
   - `PUBLIC_HOSTING` = `true` lets anyone start pads, up to the limits below.
   - `DAILY_ROOM_LIMIT` = new pads per UTC day (default `50`).
   - `HOURLY_ROOMS_PER_NETWORK` = new pads per network per hour (default `10`).
   - `OWNER_KEY` (secret, 16 or more characters): lets you start pads beyond
     the limit. Enter it on the site under *Running your own copy?*.

Without `PUBLIC_HOSTING`, a copy is private: only the owner key can start
pads, though anyone with an invite can join. See
[`relay/README.md`](relay/README.md) for the limits and what they cost
against the free plan.

### GitHub Pages

The site can also be served from GitHub Pages, with a Cloudflare Worker as
its relay (GitHub only serves static files). `.github/workflows/pages.yml`
publishes `public/` on every push to `main`, pointing the page at
`https://farpad.ehsanr-web.workers.dev`, or at the repository variable
`FARPAD_RELAY` if set.

1. Repository → **Settings → Pages → Source: GitHub Actions**.
2. On the relay Worker, set `ALLOWED_ORIGINS` to the Pages address without a
   path, e.g. `https://emrahman.github.io`. Until then the home page says the
   relay does not accept pads from that address.

On Pages the page's code is served by GitHub, built from this repository,
and the relay by Cloudflare. GitHub ignores `public/_headers`, so the Pages
copy relies on the page's own Content-Security-Policy and refuses to run
inside a frame.

## Layout

```
public/                     the website, served as static files
  index.html                the app's single page
  security.html             how safe Farpad is, for non-specialists
  _headers                  security headers (CSP, no referrer, no framing)
  js/padcrypto.js           invite secret, handshake keys, sealing, safety code
  js/session.js             the secure channel: handshake state and counters
  js/padrules.js            cleaning, stroke checks, text box diffing, chunking
  js/relayclient.js         the connection to the relay, kept alive
  js/app.js                 screens, chat, secrets, sketch board, text box
  js/vendor/yjs.js          Yjs 13.6 (MIT), bundled once; see its header
  js/vendor/qrcode.js       QR code encoder (qrcode-generator, MIT)
relay/                      the Worker and its Durable Objects (Room, Budget)
test/                       encryption, handshake and pad rule tests
wrangler.jsonc              the Cloudflare Worker: site plus relay
.github/workflows/pages.yml the GitHub Pages copy of the site
```

There is no build step. The pages are plain scripts, and Yjs was bundled once
into `public/js/vendor/yjs.js` (the command is in that file's header).

## Licence

MIT. Yjs, lib0 and qrcode-generator are MIT-licensed by their authors.
