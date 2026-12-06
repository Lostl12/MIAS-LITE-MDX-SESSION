# ⚡ MIAS LITE MDX — Official Session Generator & Pairing Site

> High-performance, secure WhatsApp pairing site and short session identifier generator for **MIAS LITE MDX**. Supports **8-digit Pairing Code** and **Live QR Code**, and delivers your unique session ID straight to your private WhatsApp DM.

---

## 🌟 Key Features

- **Opaque Session IDs**: Generates high-entropy, compact bearer tokens. WhatsApp credentials stay on the session service and are not embedded in the ID.
- **Private DM Delivery**: The first message is `Keep this session safe`; the second message contains your session ID for easy copy/paste.
- **Dual Pairing Options**:
  - **Pairing Code**: Enter your phone number, receive an 8-digit code, and link directly in WhatsApp without needing a second device or camera.
  - **Live QR Code**: Instant dynamic QR code with live scanning.
- **Automated Bot Integration**: MIAS LITE MDX reads `SESSION_ID=MIAS_LITE_~XXXX` on startup and seamlessly connects without manual credential file copying.
- **Black & white UI**: Dark classic layout, responsive, one-click copy, and clear status while linking.
- **Weak-network safe**: Requests time out and retry with backoff, polling slows down when the connection is poor, and an offline banner shows when the device drops off.
- **Music header**: Random sad tracks with album art and time-synced lyrics, one line at a time (see Music below).
- **One-Click Deployment**: Ready for Railway, Render, Heroku, Koyeb, Docker, or any Linux VPS. For restarts/redeploys, mount persistent storage for `SESSION_STORE_DIR` and `AUTH_STORE_DIR`.

---

## 🚀 Quick Start (Local)

```bash
# 1. Clone repository
git clone https://github.com/Lostl12/MIAS-LITE-MDX-SESSION.git
cd MIAS-LITE-MDX-SESSION

# 2. Install dependencies
npm install

# 3. Start server
npm start
```

Visit `http://localhost:3000` in your browser.

---

## 🖥️ Panel / VPS (Pterodactyl, KermHosting and similar)

Pick **Panel / VPS** on the site, link your number, and download `MIAS-LITE-MDX-panel.zip` (it's also sent to your WhatsApp DM).

1. Upload the zip to your panel's **Files** page.
2. Tap it → **Unarchive**. Keep `index.js`, `package.json` and `tsconfig.json`.
3. **Startup** → main file: `index.js`.
4. Press **Start**.

The starter downloads the bot, writes your `SESSION_ID`, installs packages and starts the bot on the panel's port. Many panel eggs run every file through ts-node, which crashes with `Cannot read properties of undefined (reading 'fileExists')` when only TypeScript 7 is available. The bundled `package.json` installs TypeScript 5 first so that can't happen.

---

## 🌐 Deploy to Cloud

### 1. Railway
1. Click **New Project** &rarr; **Deploy from GitHub repo**.
2. Select `MIAS-LITE-MDX-SESSION`.
3. Set `PORT` (Railway usually supplies it automatically).
4. Attach a persistent volume and set `SESSION_STORE_DIR` to a path on it, for example `/data/sessions`. Set `AUTH_STORE_DIR` to another persistent path if temporary pairing auth should survive restarts; after a successful pairing the long-lived session record is stored in `SESSION_STORE_DIR`.
4. Generate a public domain!

### 2. Render / Koyeb / Heroku
- Build command: `npm install`
- Start command: `node index.js`

---

## 💓 Keep-Alive (Render free plan)

Render's free plan puts a site to sleep after about 15 minutes with no visitors. The site pings itself at `/api/ping` every 10 minutes so it stays awake.

- **Render**: nothing to set up. Render provides `RENDER_EXTERNAL_URL` and the pinger uses it.
- **Other hosts or a custom domain**: set `KEEP_ALIVE_URL=https://your-site.example`.
- `KEEP_ALIVE_MS` changes the interval (1 to 14 minutes). `KEEP_ALIVE=off` turns it off.
- Check it at `GET /api/ping` (shows last ping time and status).

Tip: if the service ever gets restarted while asleep, add a free external monitor too (UptimeRobot or cron-job.org hitting `/api/ping` every 5 minutes) as a backup.

---

## 🛡️ Stale Guard (always run the latest code)

The site checks which commit it is running and compares it with the newest commit on `main` every 5 minutes. When `main` is ahead, it redeploys itself, **but only when no pairing is in progress**, so nobody's link gets cut off. Open pages also reload onto the new version when they're idle, and pages/scripts are never served from a stale phone cache.

Set these variables on your host (Railway → service → Variables):

| Variable | What it does |
|---|---|
| `GITHUB_TOKEN` | GitHub token with read access to this repo (it's private), so the site can see new commits. |
| `RAILWAY_TOKEN` | Railway account/workspace token (or `RAILWAY_PROJECT_TOKEN`) so the site can deploy the new commit itself. |
| `DEPLOY_HOOK_URL` | For Render/Koyeb/others instead of Railway: the deploy hook URL. |
| `STALE_GUARD=off` | Turns the guard off. |

Check it any time at `GET /api/version` (`commit`, `latest`, `stale`, `state`). Without a token the guard still shows the running commit; it just can't auto-redeploy.

---

## 🔌 API Reference

### 1. Request Pairing Code
`POST /api/pair/request`
```json
{
  "number": "2348012345678"
}
```
**Response:**
```json
{
  "ok": true,
  "requestId": "req_1712345678_abc123",
  "code": "ABCD-1234",
  "message": "Pairing code generated!..."
}
```

### 2. Check Pairing Status
`GET /api/pair/status/:requestId`
**Response when linked:**
```json
{
  "ok": true,
  "linked": true,
  "sessionId": "JUST_X~<opaque-token>",
  "shortSessionId": "JUST_X~<opaque-token>"
}
```
The token is a secret bearer credential. Store it only in your bot's environment variable (`SESSION_ID`) and configure that bot's `SESSION_SERVER_URL` to this service's public URL.

### 3. Retrieve Credentials (Used by Bot)
`GET /session/:id`
```json
{
  "ok": true,
  "sessionId": "MIAS_LITE_~9kX2mP7q",
  "creds": { ... }
}
```

---

## 🛡️ Security

- Pairing codes and tokens are sensitive. Never share them or put them in public logs.
- Session credentials are stored server-side, not embedded in the session ID. The bot retrieves them from `/session/:id`, so protect the token and keep session storage private.
- The generated token is long and random to make guessing impractical, but a leaked token still grants access to the linked session.
- Do not expose the session service's data directory as a public static directory.
- Session IDs are strictly scoped for deployment with MIAS LITE MDX.

---

## Persistent storage and session lifetime

The service does not impose an application-level expiry on saved session records. Sessions can still be invalidated by WhatsApp, and tokens remain available only while the host's persistent storage remains intact. A platform with ephemeral filesystems will lose saved sessions on restart unless you attach a persistent disk/volume.

Example environment variables:

```env
PORT=3000
SESSION_STORE_DIR=/data/sessions
AUTH_STORE_DIR=/data/temp-auth
```

## 🎵 Music

The homepage plays random sad songs. Each visit picks from the curated list `SAD_SEEDS` in `lib/music-sources.js`, and a song never repeats within the last five plays.

- **Lyrics:** NexRay first, then Prexzy. Both return timestamped lyrics that fade in one line at a time. Unsynced lyrics are spread across the song length.
- **Audio:** Prexzy Spotify download, then NexRay Spotify downloader, then Prexzy YouTube download. A song that fails on every route is skipped automatically.
- **Endpoint:** `GET /api/music/next?exclude=Title|Artist` returns one resolved track as JSON.
- **Local fallback:** `public/music/tracks.json` plays only when the service cannot be reached. Entries need `"mood": "sad"`, `"src"` and `"title"`. Leave the file empty to rely on the service alone.

Check licensing before a public launch. The Spotify and YouTube routes are third-party downloaders, and their audio may not be licensed for public streaming.

## 🧪 Tests

```bash
npm test
```

Covers the disconnect policy, lyric parsing and sync, the no-repeat shuffler, and the HTTP endpoints.

## 👨‍💻 Author

Crafted with ❤️ by **Precious**.
