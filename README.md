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

## Features (v3.0 — Guided & Effortless)

- **🧭 Guided 3-Step Flow (Pick Goal → Review & Back Up → Clean)** — zero jargon, zero dead ends. Tap any plain-English goal from *anywhere* on X and XtraClean automatically navigates to the right page (Posts & Replies or Likes), scans for you, and opens a ready-to-review preview before anything is deleted.
- **🛡️ Safe Inline Confirmations & 🧪 Dry-Run Simulator** — sleek in-panel confirmation dialogs (never jarring browser popups), one-click **Keep** buttons on every post, a prominent 1-click backup step, and a **Safe test (Dry Run)** mode that simulates your full cleanup with **zero network calls to X**.
- **🔐 Privacy & Regret Scanner** — 100% on-device scanner automatically collects your posts and highlights leaked **emails, phone numbers, API keys/secrets, PII**, profanity, hostility, political takes, and promo spam — with category filters, one-click Keep, and optional on-device **Gemini Nano** AI refinement.
- **📦 Effortless Streaming ZIP64 Archive Import** — built-in 2-step guide with a direct link to X’s archive page plus a drag-and-drop dropzone for multi-GB `.zip` archives, `tweets.js`, `like.js`, and XtraClean `.json` backups (reaches every post past the 3,200 limit).
- **⤓ Backup in 3 Formats** — self-contained offline searchable **HTML archive** (stats, date filters, paginated load-more, dark/light toggle), **CSV** (Excel / Google Sheets), and re-importable **JSON**.
- **🤖 Auto-Clean (Set & Forget)** — live plain-English schedule preview, sweeps automatically when you visit your profile inside X’s SPA.
- **✉️ Direct Messages** — scans both main inbox & message requests, filters by `@handle`, 1:1/groups, and age (`30d+` / `1y+`), with automatic HTTP 429 retries.
- **🩺 Proactive Rate-Limit Engine & Plain-English Recovery** — reads `x-rate-limit-remaining` to pace smoothly *before* hitting 429, auto-discovers Webpack & `x-web` Relay query IDs, translates errors into plain English with 1-click fix buttons, compacts resumable jobs for PC restarts, remembers deleted IDs, and shows live badges on the minimized button and toolbar icon. Press `Alt+Shift+X` anytime (`Esc` to close).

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
