$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:NOD_REPO_URL) { $env:NOD_REPO_URL } else { "https://github.com/Erik755/nod-no-apikey.git" }
$InstallDir = if ($env:NOD_INSTALL_DIR) { $env:NOD_INSTALL_DIR } else { Join-Path $HOME "nod-no-apikey" }

Write-Host "==> Installing nod-no-apikey (+MCP) for Windows..."

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "Git is required. Install Git for Windows (winget install Git.Git) and re-run."
}

$needNode = $true
if (Get-Command node -ErrorAction SilentlyContinue) {
  $ver = (node -p 'const [maj, min] = process.versions.node.split(".").map(Number); (maj > 24 || (maj === 24 && min >= 21)) ? "ok" : "old"')
  if ($ver -eq "ok") { $needNode = $false }
}

if ($needNode) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host "==> Installing Node.js 24 via winget..."
    winget install --id OpenJS.NodeJS -e --accept-source-agreements --accept-package-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
  } else {
    throw "Node.js 24.21+ is required. Download it from https://nodejs.org/ and re-run."
  }
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Write-Host "==> Enabling pnpm 10.34.5..."
  corepack enable
  corepack prepare pnpm@10.34.5 --activate
}

if ((Test-Path ".\package.json") -and (Test-Path ".\desktop\package.json")) {
  $InstallDir = (Get-Location).Path
  Write-Host "==> Using current repository at $InstallDir"
} elseif (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "==> Updating existing repository at $InstallDir ..."
  git -C $InstallDir pull --ff-only
} else {
  Write-Host "==> Cloning $RepoUrl into $InstallDir ..."
  git clone $RepoUrl $InstallDir
}

Set-Location $InstallDir

Write-Host "==> Installing workspace & desktop dependencies..."
pnpm install --frozen-lockfile
pnpm --dir desktop install --frozen-lockfile

if (-not (Test-Path ".env")) {
  Copy-Item ".env.example" ".env"
}

$envContent = Get-Content ".env" -Raw
if ($envContent -notmatch "(?m)^NOD_MCP_TOKEN=[A-Za-z0-9_-]{32,}") {
  $token = node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
  if ($envContent -match "(?m)^NOD_MCP_TOKEN=") {
    $envContent = [regex]::Replace($envContent, "(?m)^NOD_MCP_TOKEN=.*$", "NOD_MCP_TOKEN=$token")
  } else {
    $envContent = $envContent.TrimEnd() + "`nNOD_MCP_TOKEN=$token`n"
  }
  Set-Content -Path ".env" -Value $envContent -Encoding UTF8
  icacls ".env" /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
  Write-Host "==> Generated a 256-bit NOD_MCP_TOKEN in .env (owner-only permissions)"
}

Write-Host "==> Building web UI, desktop UI, and preparing PostgreSQL binaries..."
pnpm exec vite build
node desktop/scripts/build-ui.mjs
node desktop/scripts/postgres-binaries.mjs

Write-Host ""
Write-Host "======================================================================"
Write-Host " nod-no-apikey (+MCP) is installed and ready on Windows!"
Write-Host "======================================================================"
Write-Host " Directory: $InstallDir"
Write-Host " Local API: http://127.0.0.1:4310/health"
Write-Host " Fixed HTTPS URL (recommended with Tailscale):"
Write-Host "   tailscale funnel --bg 4310"
Write-Host " Note for Instinct on Windows: Apple iMessage/Mail are macOS-only."
Write-Host " Set NOD_SMTP_USER and NOD_SMTP_PASS in .env for background Gmail alerts,"
Write-Host " or let your agent connect directly via MCP / HTTP."
Write-Host "======================================================================"

if ($env:NOD_SKIP_LAUNCH -ne "1") {
  Write-Host "==> Launching Nod Desktop App..."
  pnpm run desktop:dev
}
