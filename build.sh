#!/usr/bin/env bash
# Build a Chrome Web Store-ready zip containing ONLY the files the extension ships.
# Excludes dev-only files (serve.js, docs/, test/, .github/, *.md, dist/).
set -euo pipefail
cd "$(dirname "$0")"

# Preflight CWS & MV3 manifest checks
node -e '
const fs = require("fs");
const m = JSON.parse(fs.readFileSync("./manifest.json", "utf8"));
if (m.manifest_version !== 3) throw new Error("manifest_version must be 3");
if (!m.description || m.description.length > 132) {
  throw new Error(`manifest.description is ${m.description?.length || 0} chars (CWS max is 132)`);
}
const hosts = m.host_permissions || [];
if (hosts.some((h) => h.includes("github.io"))) {
  throw new Error("Unexpected external github.io host_permission in manifest.json");
}
if (m.web_accessible_resources && m.web_accessible_resources.length) {
  throw new Error("Unused web_accessible_resources should not be present in manifest.json");
}
const files = [
  m.background?.service_worker,
  m.action?.default_popup,
  ...Object.values(m.icons || {}),
  ...Object.values(m.action?.default_icon || {}),
  ...(m.content_scripts || []).flatMap((cs) => cs.js || []),
].filter(Boolean);
for (const f of files) {
  if (!fs.existsSync(f)) throw new Error(`Missing manifest file: ${f}`);
}
console.log(`Manifest preflight OK: v${m.version} (description ${m.description.length}/132 chars)`);
'

VERSION=$(node -p "require('./manifest.json').version")
OUT="dist/xtraclean-v${VERSION}.zip"

mkdir -p dist
rm -f "$OUT"

zip -r "$OUT" \
  manifest.json \
  icons \
  popup \
  src \
  -x "*.DS_Store" "__MACOSX/*" "*.map" "*.swp" >/dev/null

echo "Built $OUT"
echo "Contents:"
unzip -l "$OUT"
