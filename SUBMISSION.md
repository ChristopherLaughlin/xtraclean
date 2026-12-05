# XtraClean — Chrome Web Store submission checklist

Everything that can be prepared ahead of time is done and lives in this repo.
The remaining steps require your Google account / Developer Dashboard access, so only you can perform them.

## Assets (ready)
- **Extension package:** Run `bash build.sh` → generates `dist/xtraclean-v3.1.0.zip` (with automatic CWS manifest preflight checks) ← upload this
- **Store icon (128×128):** `icons/icon128.png`
- **Screenshots (1280×800):**
  - `docs/shots/screenshot-clean.png` (Guided 3-Step Clean flow)
  - `docs/shots/screenshot-triage.png` (Privacy & PII Scanner)
  - `docs/shots/screenshot-auto.png` (Auto-Clean schedule)
  - `docs/shots/screenshot-dm.png` (Direct Messages cleaner)
  - `docs/shots/screenshot-more.png` (Bookmarks, Mutes, Blocks & Health Check)
- **Small promo tile (440×280):** `docs/shots/promo-tile-440x280.png`
- **Privacy policy page:** `docs/privacy.html` → live at `https://christopherlaughlin.github.io/xtraclean/privacy.html`
- **Listing copy & permission justifications:** `STORE_LISTING.md`

## Steps only you can do
1. **Verify Privacy Policy URL** is live at `https://christopherlaughlin.github.io/xtraclean/privacy.html` (GitHub Pages deploys from `/docs`).
2. **Register / sign in** at https://chrome.google.com/webstore/devconsole (one-time $5 developer fee if new).
3. **Add new item** → upload `dist/xtraclean-v3.1.0.zip`.
4. **Fill the listing** using `STORE_LISTING.md` (name, 123-char summary, description, category). Upload the 5 screenshots + promo tile + 128×128 icon.
5. **Privacy tab** → paste `https://christopherlaughlin.github.io/xtraclean/privacy.html`, set the single-purpose text, add each permission justification (`storage`, `alarms`, `notifications`, `x.com`, `twitter.com`, `abs.twimg.com`), and complete the data-use disclosures (answer: does NOT collect user data). Certify policy compliance.
6. **Submit for review.** Expect a few days; the justifications in `STORE_LISTING.md` cover the standard reviewer questions.

## To rebuild the package after any code change
```bash
node test/xtraclean.test.js   # run full unit & integration test suite
bash build.sh                 # runs manifest preflight & builds dist/xtraclean-v<version>.zip
```

## Reminder
Automating X may conflict with X's own Terms of Service (independent of Chrome's policies). Distributing the release zip via GitHub Releases for "Load unpacked" is always available alongside or instead of the Chrome Web Store.
