#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${NOD_REPO_URL:-https://github.com/Erik755/nod-no-apikey.git}"
INSTALL_DIR="${NOD_INSTALL_DIR:-$HOME/nod-no-apikey}"
NODE_VERSION="24.24.0"

echo "==> Installing nod-no-apikey (no API key required)"

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required. On macOS run: xcode-select --install" >&2
  exit 1
fi

export PATH="$HOME/.local/node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

need_node=1
if command -v node >/dev/null 2>&1; then
  NODE_OK="$(node -p 'const [maj, min] = process.versions.node.split(".").map(Number); (maj > 24 || (maj === 24 && min >= 21)) ? 1 : 0' 2>/dev/null || echo 0)"
  if [ "$NODE_OK" = "1" ]; then
    need_node=0
  fi
fi

if [ "$need_node" -eq 1 ]; then
  OS="$(uname -s)"
  ARCH="$(uname -m)"
  if [ "$OS" = "Darwin" ] || [ "$OS" = "Linux" ]; then
    NODE_OS="$( [ "$OS" = "Darwin" ] && echo "darwin" || echo "linux" )"
    case "$ARCH" in
      arm64|aarch64) NODE_ARCH="arm64" ;;
      x86_64|amd64) NODE_ARCH="x64" ;;
      *)
        echo "Error: Unsupported CPU architecture: $ARCH. Install Node.js 24.21+ manually." >&2
        exit 1
        ;;
    esac
    NODE_DIST="node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}"
    echo "==> Downloading Node.js v${NODE_VERSION} into $HOME/.local/node ..."
    mkdir -p "$HOME/.local"
    TMP_TGZ="$(mktemp /tmp/nod-node.XXXXXX.tar.gz)"
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_DIST}.tar.gz" -o "$TMP_TGZ"
    rm -rf "$HOME/.local/node"
    tar -xzf "$TMP_TGZ" -C "$HOME/.local"
    mv "$HOME/.local/${NODE_DIST}" "$HOME/.local/node"
    rm -f "$TMP_TGZ"
    export PATH="$HOME/.local/node/bin:$PATH"
  else
    echo "Error: Node.js 24.21+ is required. Install Node 24.21+ and re-run this script." >&2
    exit 1
  fi
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "==> Installing pnpm 10..."
  if command -v corepack >/dev/null 2>&1; then
    corepack enable || true
    corepack prepare pnpm@10 --activate || npm install -g --prefix "$HOME/.local" pnpm@10
  else
    npm install -g --prefix "$HOME/.local" pnpm@10
  fi
fi

if [ -f "./package.json" ] && [ -f "./desktop/package.json" ] && grep -q '"name": "nod"' ./package.json; then
  INSTALL_DIR="$(pwd)"
  echo "==> Using current repository at $INSTALL_DIR"
elif [ -d "$INSTALL_DIR/.git" ]; then
  echo "==> Updating existing repository at $INSTALL_DIR ..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  echo "==> Cloning $REPO_URL into $INSTALL_DIR ..."
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"

echo "==> Installing workspace & desktop dependencies..."
pnpm install
pnpm --dir desktop install

if [ ! -f ".env" ]; then
  cp .env.example .env
fi

if ! grep -qE '^NOD_MCP_TOKEN=[A-Za-z0-9_-]{32,}' .env 2>/dev/null; then
  GENERATED_TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")"
  if grep -q '^NOD_MCP_TOKEN=' .env; then
    node -e '
      const fs = require("fs");
      const tok = process.argv[1];
      const txt = fs.readFileSync(".env", "utf8").replace(/^NOD_MCP_TOKEN=.*$/m, "NOD_MCP_TOKEN=" + tok);
      fs.writeFileSync(".env", txt, { mode: 0o600 });
    ' "$GENERATED_TOKEN"
  else
    printf '\nNOD_MCP_TOKEN=%s\n' "$GENERATED_TOKEN" >> .env
    chmod 600 .env
  fi
  echo "==> Generated a 256-bit NOD_MCP_TOKEN in .env"
fi

echo "==> Building web UI, desktop UI, and preparing PostgreSQL binaries..."
pnpm exec vite build
node desktop/scripts/build-ui.mjs
node desktop/scripts/postgres-binaries.mjs

RUNTIME_RELEASE_DIR=".local/desktop-runtime-release"
RUNTIME_RELEASE_FILE="$RUNTIME_RELEASE_DIR/runtime-release.json"
if [ "$(uname -s)" = "Darwin" ] && [ ! -f "$RUNTIME_RELEASE_FILE" ]; then
  ARCH="$(uname -m)"
  if [ "$ARCH" = "arm64" ]; then
    RUNTIME_URL="https://github.com/n8n-io/nod/releases/download/nod-v0.10.12/runtime-release.json"
    RUNTIME_SHA="f27eeb6f6c5ecf479aa8a8b0c2afc19524b68169522db3141b22c40d55d98eaa"
  else
    RUNTIME_URL="https://github.com/n8n-io/nod/releases/download/nod-v0.10.12/runtime-release-darwin-x64.json"
    RUNTIME_SHA="f5833dfe3e31e3c65aca6905fc9f9a5e9c81ef7b308f33cd765e5605b69761ec"
  fi
  echo "==> Downloading verified macOS runtime descriptor (nod-v0.10.12, $ARCH)..."
  mkdir -p "$RUNTIME_RELEASE_DIR"
  curl -fsSL "$RUNTIME_URL" -o "$RUNTIME_RELEASE_FILE.tmp"
  ACTUAL_SHA="$(shasum -a 256 "$RUNTIME_RELEASE_FILE.tmp" | awk '{print $1}')"
  if [ "$ACTUAL_SHA" != "$RUNTIME_SHA" ]; then
    rm -f "$RUNTIME_RELEASE_FILE.tmp"
    echo "Error: runtime-release.json checksum mismatch (got $ACTUAL_SHA, expected $RUNTIME_SHA)." >&2
    exit 1
  fi
  mv "$RUNTIME_RELEASE_FILE.tmp" "$RUNTIME_RELEASE_FILE"
fi

echo ""
echo "======================================================================"
echo " nod-no-apikey is installed and ready!"
echo "======================================================================"
echo " Directory: $INSTALL_DIR"
echo " Local API: http://127.0.0.1:4310/health"
echo " Fixed HTTPS URL (recommended with Tailscale):"
echo "   tailscale funnel --bg 4310"
echo " Then open Settings -> MCP Agent inside Nod to copy your ready-to-paste"
echo " MCP/HTTP config and Bearer token for Muse, Instinct, or any AI agent."
echo "======================================================================"

if [ "${NOD_BUILD_ONLY:-0}" = "1" ] && [ "$(uname -s)" = "Darwin" ]; then
  echo "==> Packaging reproducible Nod.app & DMG in dist/desktop/ (without installing)..."
  node desktop/scripts/build-app.mjs --no-runtime-archive
elif [ "${NOD_SKIP_LAUNCH:-0}" != "1" ]; then
  if [ "$(uname -s)" = "Darwin" ] && [ -f "$RUNTIME_RELEASE_FILE" ]; then
    echo "==> Packaging and installing /Applications/Nod.app ..."
    node desktop/scripts/build-app.mjs --no-runtime-archive
    osascript -e 'tell application "Nod" to quit' 2>/dev/null || true
    sleep 2
    rm -rf /Applications/Nod.app
    ditto dist/desktop/Nod-darwin-*/Nod.app /Applications/Nod.app
    xattr -cr /Applications/Nod.app 2>/dev/null || true
    rm -rf dist/desktop-staging dist/desktop
    open -a /Applications/Nod.app
  else
    echo "==> Launching Nod Desktop App..."
    exec pnpm run desktop:dev </dev/null
  fi
fi
