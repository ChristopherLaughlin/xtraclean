# XtraClean — Privacy Policy

_Last updated: 2026-12-06_

XtraClean is a browser extension that helps you bulk-delete your own X / Twitter
posts, replies, reposts, quotes, likes, direct-message conversations, bookmarks,
mutes, and blocks.

## The short version

**XtraClean does not collect, transmit, sell, or share any of your data.**
There is no XtraClean server. Everything runs 100% locally inside your own
browser, using your existing logged-in X session.

## What data XtraClean handles, and where it goes

- **Your X content and session** (posts, likes, DM list, and the session cookies
  your browser already holds for `x.com`) are read **only within your browser**
  to perform the deletions you request. This data is **never sent to us or any
  third party** — the only network requests XtraClean makes are to **`x.com`**,
  **`twitter.com`**, and **`abs.twimg.com`** (X's own servers and public client
  scripts), which is the same set of hosts the X website itself uses.
- **Local browser storage (`chrome.storage.local`)**: XtraClean stores only
  local extension state on your device, including:
  - `xtraclean_settings_v1` — your filter preferences, protected post IDs, and
    Auto-Clean schedule rules.
  - `xtraclean_state_v2` — compact job checkpoints so large cleanups can resume
    after closing Chrome or restarting your computer.
  - `xtraclean_deleted_v1` — IDs of items you already deleted so re-imported X
    archives skip them automatically (can be cleared anytime via **Reset**).
  - Small UI/navigation flags (`xc_fab_seen`, `xc_open_on_load`,
    `xc_pending_goal`, `xc_autorun_req`, `xtraclean_autoclean_pending`).
  None of this data ever leaves your device.
- **Optional on-device AI (`LanguageModel` / Gemini Nano)**: If you explicitly
  click the **AI** button in the Privacy tab and your Chrome browser has
  Chrome's built-in local AI model installed, post text is evaluated strictly
  **on-device** via Chrome's local `LanguageModel` API. No post text is sent to
  any external AI server.
- **Backups & receipts** you choose to export (HTML archive, CSV, JSON, wipe
  receipt, or redacted diagnostics) are written directly to your computer's
  Downloads folder and never uploaded anywhere.

## What XtraClean does NOT do

- No analytics, no telemetry, no tracking, no advertising.
- No remote code execution or external configuration servers.
- No accounts, no sign-up, no third-party OAuth grant.
- No transmission of your content to any server operated by XtraClean (none exists).

## Permissions, and why they're needed

- **`storage`** — save your settings, protected IDs, deleted-item history, and
  resumable job checkpoints locally.
- **`alarms`** — schedule optional Auto-Clean sweeps.
- **`notifications`** — show a desktop notification when a cleanup finishes.
- **Host access to `https://x.com/*`, `https://twitter.com/*`, and
  `https://abs.twimg.com/*`** — required to scan your timeline, discover X's
  current public GraphQL operation IDs from X's own loaded JS bundles (read-only,
  never executed), and call X's delete endpoints inside your authenticated
  session. **No other sites are accessed.**

## Data retention & deletion

XtraClean stores nothing remotely, so there is nothing for us to retain or
delete. To remove all local data, uninstall the extension (or clear its storage
from your browser's extension settings).

## Contact

For questions about this policy, please open an issue on GitHub:
https://github.com/ChristopherLaughlin/xtraclean/issues
