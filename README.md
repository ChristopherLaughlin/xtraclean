<div align="center">

# 🧹 XtraClean

### Bulk-delete your X / Twitter activity — privately, effortlessly, for free.

Delete your **posts, replies, reposts, quotes, likes, DMs, bookmarks, mutes, and blocks** in bulk, straight from your own browser. **Nothing ever leaves your machine** — no account, no servers, no subscription, no API key.

**[⬇ Download the latest release](../../releases/latest)** · **[🌐 Website](https://christopherlaughlin.github.io/xtraclean/)** · **[🔒 Privacy](https://christopherlaughlin.github.io/xtraclean/privacy.html)**

</div>

---

## Why XtraClean

Every other tool either charges $7–$94/month, makes you grant a third party write-access to your account, or quietly stops at X's 3,200-tweet limit. XtraClean is a browser extension that runs entirely inside *your* logged-in `x.com` session — it does exactly what you'd do by hand (click "Delete"), just in bulk and safely. See [RESEARCH.md](RESEARCH.md) for the full competitive breakdown.

| | Typical SaaS deleters | **XtraClean** |
|---|---|---|
| Price | $7–$94 / month | **Free** |
| Your data | Uploaded to their cloud / OAuth grant | **Stays 100% in your browser** |
| Completeness | Often capped at 3,200 | **Everything** (live scan + streaming ZIP64 archive import) |
| Undo safety | Usually none | **Dry-run simulator + 1-click Keep + offline HTML/CSV/JSON backup** |
| Rate limits | Job stalls / fails | **Proactive quota pacing + auto-pause/resume across reloads** |
| Trust | Trust the vendor | **Zero external servers — only ever talks to X** |

---

## Features (v3.1 — Hardened, Guided & Effortless)

- **🧭 Guided 3-Step Flow (`1 Pick goal` → `2 Review` → `3 Clean`)** — tap any plain-English goal from *anywhere* on X (even `/home`) and XtraClean automatically opens the right X page (`Posts & Replies` or `Likes`), scans for you, and shows a review preview before anything can be deleted.
- **🛡️ Safe Inline Confirmations & 🧪 Dry-Run Simulator** — accessible in-panel confirmation dialogs (never jarring native popups), one-click **Keep** (with Undo) on every post, a prominent backup card, and **Safe test mode (Dry Run)** that simulates the full run with **zero network calls to X**.
- **🔐 Privacy & Regret Scanner** — 100% on-device scanner highlights leaked **emails, phone numbers, API keys/secrets, PII**, profanity, hostility, political takes, and promo spam — respecting your protected & pinned posts, with category filters, direct `↗` links to X, and optional on-device **Gemini Nano (`LanguageModel`)** AI refinement.
- **📦 Streaming ZIP64 Archive Import** — drop your official X `.zip` download directly (no unzipping required!) or individual `tweets.js` / `like.js` / XtraClean `.json` backups. Uses `Blob.slice()` so multi-GB archives with videos never freeze Chrome.
- **⤓ Backup in 3 Formats** — self-contained offline searchable **HTML archive** (stats, `@author`, date filters, debounced search, paginated load-more, dark/light toggle), **CSV** (UTF-8 BOM + formula-injection safe), and re-importable **JSON**.
- **🤖 Auto-Clean (Set & Forget)** — live plain-English schedule preview, sweeps old posts automatically when you visit your profile, with explicit confirmation when triggered manually.
- **✉️ Direct Messages & More** — scans both main inbox and message requests, filters by `@handle`, 1:1/groups, and age (`30d+` / `1y+`), plus one-click **Bookmarks**, **Mutes**, and **Blocks** cleanup.
- **🩺 Self-Healing Local Engine** — reads `x-rate-limit-remaining` to pace smoothly *before* hitting HTTP 429, auto-discovers rotated GraphQL query IDs and X's public web bearer directly from X's own `abs.twimg.com` bundles (zero external servers), translates errors into plain English with 1-click recovery actions, compacts resumable jobs for PC restarts, remembers deleted IDs, and works on macOS/Windows/Linux via `Alt+Shift+X` (`Option+Shift+X` on macOS) and `Esc`.

---

## Install (Chrome / Edge / Brave / Arc — any Chromium browser)

1. Download the latest `xtraclean-v*.zip` from [Releases](../../releases/latest) and unzip it (or clone this repo).
2. Open `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode** (top-right).
4. Click **Load unpacked** and select the unzipped folder.
5. Pin the **XtraClean** icon to your toolbar (optional).

> Firefox: MV3-compatible; load via `about:debugging` → *This Firefox* → *Load Temporary Add-on* → pick `manifest.json`.

---

## How to use (3 steps)

1. Go to **[x.com](https://x.com)** (signed in) and click the **XtraClean** toolbar icon or floating bottom-right button (or press `Alt+Shift+X` / `Option+Shift+X`).
2. **Step 1 — Pick a goal:** Tap a plain-English goal (*Fresh start 30d+*, *Clear old history 1y+*, *Find embarrassing or private posts*, *Delete all posts*, *Delete all replies*, *Unlike everything*, or *Wipe everything*). XtraClean opens the right X page and scans automatically. Have 3,200+ posts? Expand **Import your X Archive** and drop your `.zip` directly (no unzipping needed).
3. **Step 2 — Review & back up:** Inspect matched posts, click **Keep** on anything to protect forever, optionally expand **Fine-tune what's included**, and download an offline **HTML / CSV / JSON** backup in one click.
4. **Step 3 — Clean safely:** Pick your speed (*Gentle / Balanced / Fast*, or **Custom** to set your own Min–Max seconds, 0.3–60s). Delays are always randomized, so actions don't happen at a fixed rhythm, and XtraClean still slows down automatically if X rate limits you. Optionally run **🧪 Safe test mode (Dry Run)** first, then start. Click **Pause** anytime to close Chrome and resume later.

### The five tabs

- **Clean** — Guided 3-step cleanup flow + archive import + fine-grained filters.
- **Privacy** — Local PII/regret scanner with optional Chrome on-device AI (`LanguageModel`).
- **Auto** — Set-and-forget Auto-Clean rules that sweep old posts when you visit your profile.
- **DMs** — Scan main inbox + message requests, filter by type/age/handle, and delete selected conversations.
- **More** — Clear all bookmarks, unmute everyone, unblock everyone, Quick Help & FAQ, Health Check diagnostics, wipe receipts, and settings export/import.

---

## Privacy

- **Zero external servers.** There is no XtraClean backend and no remote config fetch.
- **No third-party auth.** Uses your existing `x.com` session cookies, just like the X website does. You never paste a password or grant OAuth.
- **Strict host scope.** The only network requests XtraClean makes are to `x.com`, `twitter.com`, and `abs.twimg.com`.
- **100% local storage.** Settings, resumable checkpoints, and deleted-ID history live strictly in `chrome.storage.local` on your device. See [PRIVACY.md](PRIVACY.md).

---

## How it works (technical)

Modular zero-dependency MV3 architecture under `src/core/`:
- `src/core/xapi.js` — GraphQL (`DeleteTweet`, `DeleteRetweet`, `UnfavoriteTweet`, `BookmarksAllDelete`) & v1.1 DM/mutes/blocks client, live local bundle query-ID & public bearer discovery from `abs.twimg.com`, candidate rotation, and proactive `x-rate-limit-remaining` pacing.
- `src/core/zip.js` — Streaming `Blob.slice()` ZIP/ZIP64 reader with strict header & decompression limits plus X archive (`tweets*.js`, `like*.js`) & XtraClean JSON parsers.
- `src/core/filters.js` — Local-timezone date bounds, fail-closed ReDoS-guarded regex matcher, presets, and protections.
- `src/core/triage.js` — Local PII/privacy/regret heuristic scorer + optional on-device `LanguageModel` refinement.
- `src/core/export.js` — Offline HTML archive, formula-safe CSV, JSON backup, and wipe receipts.
- `src/core/ux.js` — Guided goal definitions, page routing, plain-English summaries, and error translator.

Run the full test suite and build a CWS-validated release zip:
```bash
node test/xtraclean.test.js
bash build.sh
```

---

## Notes & limits

- **Deletion is permanent.** X cannot undo it. Use **Safe test mode (Dry Run)** and the built-in backup if unsure.
- X's deletion rate limits mean very large accounts can take hours or days — XtraClean auto-pauses and resumes cleanly across reloads.
- If X changes its web endpoints, XtraClean automatically discovers fresh operation IDs from X's loaded `abs.twimg.com` scripts (see `src/core/xapi.js` for bundled fallbacks).
- This is an independent tool, not affiliated with or endorsed by X Corp.

## Changelog

### v3.2.0
- New **Custom** speed in Step 3: set your own Min/Max seconds (0.3–60s) for the random delay between actions. Gentle / Balanced / Fast are unchanged. Rate-limit pacing still applies on top.

### v3.1.1
- Fixed live scan collecting 0 items on X's current frontend (`div[role="article"]` posts; time derived from the post ID, text/repost/pinned fallbacks). Thanks to @LocalITPro for the report and analysis (#12).
- Fixed Remove Likes looping: Likes now open at `/i/history/likes`.
- `/<handle>/all` is recognised as your Posts page.
- Long timelines are no longer cut off (no scroll cap; scan waits ~40 scrolls × 1.5 s before concluding it hit the end). The scan log now reports collected count, scrolls and stop reason.

## License

MIT — free to use, modify, and share.
