<div align="center">

# 🧹 XtraClean

### Bulk-delete your X / Twitter activity — privately, completely, for free.

Delete your **posts, replies, reposts, quotes, likes, and DMs** in bulk, straight
from your own browser. **Nothing ever leaves your machine** — no account, no
servers, no subscription, no API key.

**[⬇ Download the latest release](../../releases/latest)** · **[🌐 Website](https://christopherlaughlin.github.io/xtraclean/)** · **[🔒 Privacy](https://christopherlaughlin.github.io/xtraclean/privacy.html)**

</div>

---

## Why XtraClean

Every other tool either charges $7–$94/month, makes you grant a third party
write-access to your account, or quietly stops at Twitter's 3,200-tweet limit.
XtraClean is a browser extension that runs entirely inside *your* logged-in
x.com session — it does exactly what you'd do by hand (click "Delete"), just in
bulk and intelligently. See [RESEARCH.md](RESEARCH.md) for the full competitive
breakdown.

| | Typical SaaS deleters | **XtraClean** |
|---|---|---|
| Price | $7–$94 / month | **Free** |
| Your data | Uploaded to their cloud / OAuth grant | **Stays in your browser** |
| Completeness | Often capped at 3,200 | **Everything** (live scan + archive import) |
| Undo safety | Usually none | **One-click backup before deleting** |
| Rate limits | Job stalls / fails | **Auto-pause + auto-resume, survives reloads** |
| Trust | Trust the vendor | **Only ever talks to x.com** |

---

## Features (v2.0)

- **⚡ Quick Actions & Context Bar** — one-click jumps to **Posts / Replies / Likes** plus one-tap presets (*Delete all posts*, *Delete replies*, *Unlike everything*, *Older than 1 year / 30 days*, or **Wipe EVERYTHING**).
- **🧪 Dry-Run Simulator** — test your exact filters, protections, and queue end-to-end with **zero requests to X** before deleting anything for real.
- **🧠 Smart Triage + Privacy / PII Leak Scanner** — 100% on-device heuristic scanner flags leaked **emails, phone numbers, API keys/secrets, PII**, profanity, hostility, political takes, and promo spam, with category filters and optional on-device **Gemini Nano** AI refinement.
- **🤖 Auto-Clean (set & forget)** — sweeps old content automatically when you navigate to your profile inside X's SPA or on a schedule, with a safety net to keep popular posts.
- **✉️ Direct Messages** — scans **both primary inbox & message requests**, filters by `@handle`/group, and wipes selected conversations in bulk with automatic HTTP 429 retries.
- **Two ways to find content**
  - **Live MutationObserver scan** — auto-scrolls your Profile / Replies / Likes and captures virtualized tweets as they render.
  - **Streaming ZIP64 archive import** — drag-and-drop your official multi-GB X `.zip` archive (no unzipping, no RAM spikes), `tweets.js` / `like.js`, or an XtraClean `.json` backup to reach **every post past the 3,200 limit**.
- **Interactive Preview & Real-Time Filters** — date range, keyword/regex include, **keep-if-contains** exclude rules, type, media, engagement threshold, pinned protection, live breakdown pills, preview search, and one-click **🛡️ Protect** per post.
- **Backup in 3 formats before you burn** — self-contained offline searchable **HTML archive** (with stats, date range, pagination, and light/dark toggle), **CSV** (Excel / Google Sheets), and re-importable **JSON**.
- **Proactive Rate-Limit Engine & Self-Healing X Endpoints** — reads X's live `x-rate-limit-remaining` / `x-rate-limit-reset` headers to pace smoothly *before* hitting 429, auto-discovers live Webpack & `x-web` Relay query IDs, and rotates on 404.
- **Restart-Safe & Remembered History** — compacts large queues to fit cleanly in local storage, remembers deleted IDs so re-imported archives skip already-deleted posts, and displays a live remaining count badge on the minimized button and toolbar icon.
- **🩺 Built-in Diagnostics & Rule Portability** — inspect session/endpoint health, force-refresh X query IDs, export redacted diagnostics, and export/import your filter rules & protected IDs. Press `Alt+Shift+X` to toggle the panel (`Esc` to close).

---

## Install (Chrome / Edge / Brave / Arc — any Chromium browser)

1. Download / clone this folder.
2. Go to `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode** (top-right).
4. Click **Load unpacked** and select the `XtraClean` folder.
5. Pin the **XtraClean** icon to your toolbar (optional).

> Firefox: it's MV3-compatible; load via `about:debugging` → *This Firefox* →
> *Load Temporary Add-on* → pick `manifest.json`.

---

## How to use

1. Go to **[x.com](https://x.com)** and make sure you're logged in.
2. Open the page with what you want to clean:
   - Your **Profile** → *Posts* or *Replies* tab, or
   - Your **Likes** page (`x.com/<you>/likes`).
3. Click the **XtraClean button** (bottom-right) to open the panel.
4. **What to clean:** click **Scan this page** *(or* **Import archive** *and drop
   your `tweets.js` / `like.js`)*.
5. **Filters:** pick types, dates, keywords, protections.
6. **Preview:** click *Apply filters & preview*. Optionally **back up** to JSON.
7. **Delete:** set the speed, hit **Start deleting**, confirm. Walk away — it
   auto-handles rate limits and resumes itself.

### The three tabs

- **Clean** — Quick Actions + manual filters for one-off bulk deletes.
- **Auto-Clean** — flip it on, pick "older than N days," choose what it applies
  to. It runs on its own whenever you're on X (open your profile to let it
  sweep), at most once per your chosen interval.
- **DMs** — *Scan my inbox* → select conversations (or *Select all*) → *Delete*.

### Getting your X archive (for a complete wipe)
On X: **Settings → Your account → Download an archive of your data**. X emails a
link (can take a day). Unzip it; inside the `data/` folder you'll find
`tweets.js` and `like.js` (and possibly `tweets-part1.js`, etc.). Drop those
into XtraClean's **Import archive**.

---

## Privacy

- **No backend.** There is no XtraClean server. There is nothing to log or leak.
- **No third-party auth.** It uses your existing x.com session cookies, exactly
  like the X website does. You never paste a password or grant OAuth.
- **The only network requests** XtraClean makes are to **x.com** (the same
  `DeleteTweet` / `UnfavoriteTweet` calls the site makes when you click Delete).
- **Local only.** Settings and resume-state are stored with the browser's
  extension storage on your device.

---

## How it works (technical)

XtraClean calls X's own internal GraphQL mutations in your authenticated session:

- `DeleteTweet` — removes posts, replies, reposts, and quotes (anything you authored).
- `UnfavoriteTweet` — removes likes.

Auth uses the public web **bearer token** plus your **`ct0`** cookie sent as
`x-csrf-token` — the standard X web-app pattern. Content is enumerated either by
scraping the rendered timeline (live scan) or by parsing your data archive
(`window.YTD.tweets.part0 = [...]`). The queue runner respects
`x-rate-limit-remaining` / `x-rate-limit-reset`, backs off on `429`, treats `404`
as already-deleted, and checkpoints progress so it can resume.

---

## Notes & limits

- **Deletion is permanent.** X cannot undo it. Use the backup button if unsure.
- X's deletion rate limits mean very large accounts can take hours or days — but
  XtraClean runs unattended and resumes itself, so just leave the tab open.
- XtraClean depends on X's current web endpoints. If X changes them, the GraphQL
  query IDs in `src/content.js` (`QUERY`) may need updating.
- This is an independent tool, not affiliated with or endorsed by X Corp.

## License

MIT — free to use, modify, and share.
