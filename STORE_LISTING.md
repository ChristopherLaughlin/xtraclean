# Chrome Web Store — Listing Copy & Submission Answers

Copy/paste these into the Developer Dashboard fields.

---

## Name
XtraClean — Bulk Delete X / Twitter Activity

## Summary (132 chars max — matches `manifest.json` description: 123 chars)
Bulk-delete X/Twitter posts, replies, reposts, likes & DMs in 3 guided steps. Dry-run preview, privacy scan & local backup.

## Category
Productivity (alt: Social & Communication)

## Description
Take back control of your X/Twitter history — effortlessly, privately, and for free.

XtraClean bulk-deletes your posts, replies, reposts, quotes, likes, DM conversations, bookmarks, mutes, and blocks straight from your own browser. Unlike paid cloud deleters, there is no XtraClean server and no OAuth grant — everything runs 100% locally in your logged-in x.com tab.

★ Guided 3-Step Flow (Pick Goal → Review & Back Up → Clean) — tap a plain-English goal from anywhere on X and XtraClean automatically opens the right page, scans, and previews before deleting anything.
★ Safe Dry-Run Simulator & 1-Click Keep — test your cleanup with zero changes to X first, protect favorite posts (and your pinned post) in one tap, and save an offline backup before deleting.
★ Privacy & Regret Scanner — 100% on-device scanner highlights leaked emails, phone numbers, API keys/secrets, profanity, and risky old posts, with optional Chrome on-device AI refinement.
★ Streaming ZIP64 Archive Import — drop your official X archive .zip directly (no unzipping needed!) to delete every post past X's 3,200 live-scroll limit without freezing Chrome.
★ 3 Backup Formats — searchable offline HTML archive (light/dark, date filters), Excel/Sheets CSV, and re-importable JSON.
★ Auto-Clean, DMs & More — set automatic profile sweeps, wipe main & request DM conversations by age or handle, and clear bookmarks, mutes, and blocks in one click.
★ Built for Reliability — reads X's live rate-limit headers to pace smoothly before 429s, self-heals rotated X endpoints locally, and checkpoints progress so you can pause and resume after restarting your computer.

100% local. Zero external servers. No account. No subscription. Free and open source.

Not affiliated with or endorsed by X Corp.

---

## Single purpose (required field)
XtraClean has one purpose: to let a user privately bulk-delete and back up their own activity (posts, replies, reposts, quotes, likes, DM conversations, bookmarks, mutes, and blocks) on X / Twitter from within their own browser session.

## Permission justifications (required, per item)
- **storage**: Persist the user's filter rules, protected post IDs, deleted-item history, and compact job checkpoints locally so large cleanups can resume after closing Chrome or restarting.
- **alarms**: Schedule the optional Auto-Clean feature to check on an interval.
- **notifications**: Show a desktop notification when a long cleanup job finishes.
- **host permission — `https://x.com/*` and `https://twitter.com/*`**: Required to scan the user's own timeline and call X's delete/unrepost/unlike/DM/bookmark/mute/block endpoints inside the user's authenticated session. This is the core function.
- **host permission — `https://abs.twimg.com/*`**: Read X's public JavaScript bundles (read-only, never executed) to resolve X's current GraphQL operation IDs when X rotates them.

## Data usage disclosures (check these in the dashboard)
- Does your item collect user data? **No.**
- The extension does not transmit any user data off the device.
- It does not sell or transfer user data; no use for creditworthiness/lending.
- Certify compliance with the Developer Program Policies: **Yes.**

## Privacy policy URL
`https://christopherlaughlin.github.io/xtraclean/privacy.html`

---

## Assets checklist
- [x] Extension zip built via `bash build.sh` (`dist/xtraclean-v3.1.0.zip`)
- [x] Store icon 128×128 (`icons/icon128.png`)
- [x] Screenshots 1280×800 (`docs/shots/screenshot-*.png`)
- [x] Small promo tile 440×280 (`docs/shots/promo-tile-440x280.png`)
- [x] Privacy policy hosted at `https://christopherlaughlin.github.io/xtraclean/privacy.html`

## ⚠️ Review notes / risks to expect
- Tools that automate another website can draw extra review scrutiny. Keep the single-purpose description tight and the permission justifications specific.
- Automating X may conflict with **X's Terms of Service** (separate from Chrome's policies). X could file a complaint that leads to takedown. This is a real risk for any tool in this category, including paid ones.
- Because XtraClean has **zero external host permissions** (only `x.com`, `twitter.com`, and `abs.twimg.com`) and zero remote config/code, privacy review is as clean as possible.
