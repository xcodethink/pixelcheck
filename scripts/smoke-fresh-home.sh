#!/usr/bin/env bash
# Fresh-install smoke: install the packed tarball the way a user does, into an
# empty HOME, and let an MCP client see its first page.
#
#   scripts/smoke-fresh-home.sh <path/to/pixelcheck-x.y.z.tgz>
#
# Each step fails the run:
#   1. `npm install -g` into an empty HOME, with an empty npm cache and a
#      global prefix inside that HOME. CI is unset for this step only: GitHub
#      Actions sets CI=true, and the postinstall step skips itself under CI.
#   2. The Playwright cache in that HOME holds the headless browser and
#      ffmpeg, which audits need to record video.
#   3. The verify command from docs/INSTALLATION.md ("Verifying your install")
#      passes and reports this version. npm is offline for it, so npx cannot
#      fall back to a published copy.
#   4. scripts/smoke-mcp-calls.mjs: the handshake, `see` on a local page,
#      `pixelcheck install agent`, and `audit_url` with a fake key against a
#      local stand-in for the model API.
#
# Linux, macOS and Windows (Git Bash). Needs no API key and spends nothing.
# The work folder is printed and left in place.

set -euo pipefail

TARBALL="${1:?usage: scripts/smoke-fresh-home.sh <path/to/pixelcheck-x.y.z.tgz>}"
TARBALL="$(cd "$(dirname "$TARBALL")" && pwd)/$(basename "$TARBALL")"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() {
  echo "::error::$1"
  exit 1
}

VERSION="$(tar -xOzf "$TARBALL" package/package.json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>console.log(JSON.parse(s).version))')"

# Nothing from this machine's setup may leak in: no browser cache location,
# PixelCheck folder, key, model endpoint or npm configuration.
for v in $(env | awk -F= '/^(AUDIT|PIXELCHECK|PLAYWRIGHT|ANTHROPIC|npm_config)_/ {print $1}'); do
  unset "$v"
done
unset XDG_CACHE_HOME NODE_OPTIONS

WORK="$(mktemp -d)"
export HOME="$WORK/home"
mkdir -p "$HOME" "$WORK/verify" "$WORK/mcp"
case "$(uname -s)" in
  Darwin) BROWSERS="$HOME/Library/Caches/ms-playwright"; BIN="$HOME/.npm-global/bin" ;;
  MINGW* | MSYS* | CYGWIN*)
    # Windows programs read these instead of HOME, in Windows path form, and
    # npm puts global commands in the prefix itself.
    export USERPROFILE="$(cygpath -w "$HOME")"
    export LOCALAPPDATA="$USERPROFILE\\AppData\\Local" APPDATA="$USERPROFILE\\AppData\\Roaming"
    mkdir -p "$HOME/AppData/Local" "$HOME/AppData/Roaming"
    BROWSERS="$HOME/AppData/Local/ms-playwright"
    BIN="$HOME/.npm-global"
    ;;
  *) BROWSERS="$HOME/.cache/ms-playwright"; BIN="$HOME/.npm-global/bin" ;;
esac
export npm_config_cache="$HOME/.npm"
export npm_config_prefix="$HOME/.npm-global"
export PATH="$BIN:$PATH"
echo "Fresh-install smoke for pixelcheck $VERSION in $WORK"

echo "--- 1. npm install -g into the empty HOME"
if ! env -u CI npm install -g --foreground-scripts "$TARBALL" > "$WORK/install.log" 2>&1; then
  cat "$WORK/install.log"
  fail "npm install -g failed"
fi
grep "pixelcheck postinstall" "$WORK/install.log" || true
command -v pixelcheck-mcp > /dev/null || fail "pixelcheck-mcp is not on PATH after npm install -g"

echo "--- 2. the browser and ffmpeg are in the new HOME"
ls "$BROWSERS" 2> /dev/null || true
compgen -G "$BROWSERS/chromium_headless_shell-*" > /dev/null || fail "no headless browser in $BROWSERS after install"
compgen -G "$BROWSERS/ffmpeg-*" > /dev/null || fail "no ffmpeg in $BROWSERS after install: audits would record no video"

echo "--- 3. the verify command from docs/INSTALLATION.md"
VERIFY="$(awk '/^## Verifying your install/ {s = 1} s && /^```bash$/ {c = 1; next} c && /^```$/ {exit} c {print}' "$REPO/docs/INSTALLATION.md")"
[ -n "$VERIFY" ] || fail "docs/INSTALLATION.md has no bash block under \"Verifying your install\""
echo "$VERIFY"
if ! (cd "$WORK/verify" && npm_config_offline=true bash -euo pipefail -c "$VERIFY") > "$WORK/verify.log" 2>&1; then
  cat "$WORK/verify.log"
  fail "the verify command from docs/INSTALLATION.md failed"
fi
cat "$WORK/verify.log"
grep -q "Ready\." "$WORK/verify.log" || fail "the verify command did not report Ready."
grep -q "pixelcheck-mcp $VERSION answered" "$WORK/verify.log" || fail "the verify command did not run pixelcheck-mcp $VERSION"

echo "--- 4. an MCP client: handshake, see, install agent, audit_url with a fake key"
(cd "$WORK/mcp" && node "$REPO/scripts/smoke-mcp-calls.mjs" "$VERSION")

echo "Fresh-install smoke passed for pixelcheck $VERSION."
