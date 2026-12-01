# 🎶 Jam

A free, private "jam" web app for two people: one Spotify Premium account plays the music,
both of you search and add songs to one shared, live queue, and the Apple Music user can
add songs from the Apple Music catalog, from pasted links, and from their own playlists
(sent over by an iPhone Shortcut).

## Architecture

```
 Browser (you)      Browser (friend)        iPhone Shortcut
      │  ▲               │  ▲                     │ POST /api/playlists/import
      │  │ WebSocket     │  │ (live state)        │ (x-passcode header)
      ▼  │               ▼  │                     ▼
 ┌──────────────────────────────────────────────────────────┐
 │ Cloudflare Worker (free plan)                            │
 │   public/  → static UI (HTML/CSS/JS, no build step)      │
 │   /api/*   → the "room" Durable Object (one instance):   │
 │      • SQLite: queue, playlists, matches, Spotify token  │
 │      • WebSockets: pushes state to every open page       │
 │      • Alarm loop ("driver"): polls Spotify playback and │
 │        hands the next song to Spotify ~15 s before the   │
 │        current one ends                                  │
 └──────────────────────────────────────────────────────────┘
                 │ host's OAuth token only
                 ▼
          Spotify Web API (Development Mode)
          player/*, search (10 results), tracks/{id}

 Apple Music catalog search + link lookups: free iTunes Search API,
 called directly from the browser (no key, CORS allowed).
```

**Why Cloudflare instead of Vercel + Supabase?** The driver has to wake up shortly before
each song ends, even when both phones are locked. Vercel's free cron runs once a day, and a
browser tab gets throttled in the background. A Durable Object **alarm** can fire at any
millisecond and is on the Workers free plan, together with SQLite storage and WebSockets.
So it's one free account, one deploy, and no separate database.

### How playback works

- **Our queue is the source of truth.** Songs sit in our database (`queued`), fully reorderable and removable.
- About **15 s before the current song ends**, the driver calls Spotify's *Add to queue* with the
  first song (`sent`, shown with 🔒). From then on Spotify owns it, so it can't be removed, only skipped.
  Only one song is handed over at a time, so everything else stays editable.
- When Spotify reports that song as playing it becomes `playing`, and later `played` (history).
- **Play** with nothing playing starts the queue on the chosen device. **Skip** hands over the next
  song first, so Spotify's "next" is ours. **▶ on a queue item** plays it immediately.
- If the host plays something straight from Spotify, Jam shows it ("from Spotify") and carries on
  with the queue after it. When our queue is empty, Spotify's own autoplay takes over.
- Poll rate: every 5 s while someone has the page open; otherwise only around song boundaries.

### Apple Music → Spotify matching

Spotify is searched by title + main artist (`track:"…" artist:"…"`, then a plain query),
results are scored on title similarity (ignoring "Remastered", "feat." and similar), artist
similarity, and duration (±3 s). "Live", "Remix" and similar mismatches are penalised. Confident matches
are added straight away; otherwise you get a **"Did you mean this one?"** dialog. Your choice is
remembered, so the same song (e.g. from a playlist) matches instantly next time.

### Files

```
wrangler.jsonc        Cloudflare config (assets, Durable Object, SQLite migration)
src/index.ts          Worker entry: /api/* → room, everything else → static files
src/room.ts           The room Durable Object: routes, queue, WebSockets, driver, playlists
src/spotify.ts        Spotify OAuth, token refresh, API client, diagnostics helpers
src/match.ts          Apple → Spotify matching (pure, unit-tested)
src/parse.ts          Shortcut payload, durations, Apple/Spotify link parsing (pure, unit-tested)
src/auth.ts           Shared passcode → signed HttpOnly cookie
public/               index.html, style.css, app.js (the whole UI)
test/                 vitest unit tests
docs/SHORTCUT.md      Exact iPhone Shortcut steps
```

## Setup (one time, about 20 minutes)

### 1. Spotify app (your friend does this, since the owner needs Premium)

As of Feb 2026, a Development Mode app needs its **owner** to have Premium, allows 5 users, and gets a
reduced endpoint set. Every endpoint Jam uses is still available.

1. Friend goes to <https://developer.spotify.com/dashboard>, logs in with their Premium account, and accepts the developer terms.
2. **Create app**
   - Name: `Jam` · Description: anything
   - **Redirect URIs** (add both; they must match exactly):
     - `http://127.0.0.1:8787/api/spotify/callback` (local testing)
     - `https://jam.<your-subdomain>.workers.dev/api/spotify/callback` (add after step 2 below gives you the URL)
   - APIs used: **Web API**
3. Open the app's **Settings** and copy the **Client ID** and **Client secret**. Send them to whoever deploys, privately.
4. If the Spotify check later shows `403`, add the friend's Spotify email under **User Management**.

### 2. Cloudflare (free, no card needed)

```bash
npm install
```

```bash
npx wrangler login
```

```bash
npx wrangler secret put SPOTIFY_CLIENT_ID
```

```bash
npx wrangler secret put SPOTIFY_CLIENT_SECRET
```

```bash
npx wrangler secret put ROOM_PASSCODE
```

```bash
npm run deploy
```

`wrangler login` opens a browser to create or sign in to a free Cloudflare account. On first
deploy it may ask you to pick a `workers.dev` subdomain. Deploy prints your URL, e.g.
`https://jam.<your-subdomain>.workers.dev`. Add `<that URL>/api/spotify/callback` to the
Spotify app's Redirect URIs (step 1.2).

Pick a passcode that's long and not guessable (a short phrase is fine). Changing it later logs everyone out.

### 3. First run

1. Open your Jam URL, enter the passcode and your name. Share the URL and passcode with your friend.
2. The friend taps **Connect Spotify (host)** and logs in to Spotify.
3. ⚙︎ **Settings → Run Spotify check** calls every endpoint Jam relies on and shows ✅/❌.
   Tick "also test Add to queue" to check the write path too (it adds one song to Spotify's queue).
4. Open Spotify on the speaker/phone/laptop, add songs in Jam, press **Play**.
5. Set up the iPhone Shortcut: [docs/SHORTCUT.md](docs/SHORTCUT.md).

### Local development

```bash
cp .dev.vars.example .dev.vars
```

```bash
npm run dev
```

Fill in `.dev.vars`, then open **http://127.0.0.1:8787** (not `localhost`: Spotify only allows
the `127.0.0.1` loopback address as an http redirect).

```bash
npm test
```

```bash
npm run typecheck
```

## Limits and known gaps

- Free plan: 100,000 Durable Object requests/day. Jam uses roughly 720/hour while a page is open, and far fewer otherwise.
- The iTunes Search API is rate-limited (~20 searches/minute per device). Searches are debounced.
- Apple Music **playlist links** can't be read without MusicKit (paid). Use the Shortcut instead.
- A song already handed to Spotify (🔒) can't be removed or reordered. Skip it when it starts.
- Spotify Connect speakers only show up as devices while the Spotify app is open somewhere on the host account.
