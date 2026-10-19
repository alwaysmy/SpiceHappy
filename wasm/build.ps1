# Build the WASM sparse solver (Eigen SparseLU) with emsdk, using wasm/PINS.json.
#
# Usage:
#   pwsh -File wasm/build.ps1                 # full build (requires emsdk + git/network for Eigen)
#   pwsh -File wasm/build.ps1 -VerifyOnly     # verify committed artifacts against PINS (no emsdk needed)
#   pwsh -File wasm/build.ps1 -ForceCheckout  # re-checkout Eigen if the tree is not at the pinned commit
#   pwsh -File wasm/build.ps1 -AllowToolchainMismatch  # local experiments with a different emsdk
#
# PINS.json is the single source of truth: emsdk version, Eigen release/commit,
# compiler flags, and the byte size + sha256 of each committed artifact.
# Rebuilding with different versions intentionally requires updating PINS.json
# (and CI will then verify the new hashes from that file).

param(
    [switch]$VerifyOnly,
    [switch]$ForceCheckout,
    [switch]$AllowToolchainMismatch
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$pinsPath = Join-Path $PSScriptRoot 'PINS.json'
if (-not (Test-Path $pinsPath)) { throw "pins file not found: $pinsPath" }
$pins = Get-Content $pinsPath -Raw | ConvertFrom-Json

$cpp = Join-Path $root $pins.build.source
$dist = Join-Path $PSScriptRoot 'dist'
$out = Join-Path $dist 'sparse_solver.mjs'

function Assert-Artifacts {
    foreach ($artifact in $pins.artifacts) {
        $file = Join-Path $root $artifact.path
        if (-not (Test-Path $file -PathType Leaf)) {
            throw "missing artifact $($artifact.path) - build it with this script, or update PINS.json"
        }
        $size = (Get-Item $file).Length
        if ($size -ne [int64]$artifact.bytes) {
            throw "artifact $($artifact.path) size $size != pinned $($artifact.bytes) - intentional rebuild? update wasm/PINS.json"
        }
        $hash = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($hash -ne $artifact.sha256.ToLowerInvariant()) {
            throw "artifact $($artifact.path) sha256 $hash != pinned $($artifact.sha256) - intentional rebuild? update wasm/PINS.json"
        }
        Write-Host "pinned ok: $($artifact.path) ($size bytes, sha256 $($hash.Substring(0, 12))...)"
    }
}

# Artifacts are always verified first: it makes -VerifyOnly useful without emsdk,
# and it catches a stale build before compiling anything.
Assert-Artifacts
if ($VerifyOnly) {
    Write-Host "verify-only: pinned artifacts match wasm/PINS.json (emsdk not required)"
    exit 0
}

$emsdk = if ($env:EMSDK) { $env:EMSDK } else { 'D:\MyPrograms\emsdk' }
$emsdkEnv = Join-Path $emsdk 'emsdk_env.bat'
if (-not (Test-Path $emsdkEnv)) {
    throw "emsdk not found at $emsdk (set EMSDK or install emsdk $($pins.toolchain.emsdk.version))"
}

# --- emsdk version check ---------------------------------------------------
$pinnedEmsdk = [string]$pins.toolchain.emsdk.version
$emcc = Join-Path $emsdk 'upstream\emscripten\emcc.bat'
$detectedEmsdk = $null
if (Test-Path $emcc) {
    $firstLine = (& $emcc --version 2>&1 | Select-Object -First 1)
    $m = [regex]::Match([string]$firstLine, '(\d+\.\d+\.\d+)')
    if ($m.Success) { $detectedEmsdk = $m.Groups[1].Value }
} else {
    $versionFile = Join-Path $emsdk 'upstream\emscripten\emscripten-version.txt'
    if (Test-Path $versionFile) {
        $raw = (Get-Content $versionFile -Raw).Trim()
        if ($raw -match '(\d+\.\d+\.\d+)') { $detectedEmsdk = $Matches[1] }
    }
}
if (-not $detectedEmsdk) {
    throw "cannot determine emsdk version under $emsdk (expected upstream/emscripten/emcc.bat)"
}
if ($detectedEmsdk -ne $pinnedEmsdk) {
    $msg = "emsdk version $detectedEmsdk != pinned $pinnedEmsdk (wasm/PINS.json)"
    if ($AllowToolchainMismatch) { Write-Warning "$msg - continuing because -AllowToolchainMismatch was passed" }
    else { throw "$msg - install the pinned emsdk, or pass -AllowToolchainMismatch for a local experiment" }
}
Write-Host "emsdk ok: $detectedEmsdk (pinned $pinnedEmsdk)"

# --- Eigen checkout at the pinned commit -----------------------------------
$eigenRel = if ($pins.eigen.checkoutDir) { [string]$pins.eigen.checkoutDir } else { 'wasm/third_party/eigen' }
$eigen = Join-Path $root $eigenRel
$pinnedCommit = [string]$pins.eigen.commit
$eigenVersion = [string]$pins.eigen.version

function Get-EigenHead {
    param([string]$Dir)
    if (-not (Test-Path (Join-Path $Dir '.git'))) { return $null }
    $head = (& git -C $Dir rev-parse HEAD 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $head) { return $null }
    return ([string]$head).Trim().ToLowerInvariant()
}

if (-not (Test-Path (Join-Path $eigen 'Eigen\Sparse'))) {
    if (Test-Path $eigen) {
        throw "Eigen dir exists but looks incomplete: $eigen - remove it and rerun (it is a local build dependency, not tracked)"
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $eigen) | Out-Null
    Write-Host "cloning Eigen $eigenVersion -> $eigen"
    & git clone --branch $eigenVersion --depth 1 ([string]$pins.eigen.source) $eigen
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "primary Eigen source failed; trying mirror"
        & git clone --branch $eigenVersion --depth 1 ([string]$pins.eigen.mirror) $eigen
    }
    if ($LASTEXITCODE -ne 0) { throw "git clone Eigen $eigenVersion failed" }
}

$head = Get-EigenHead -Dir $eigen
if ($head -ne $pinnedCommit) {
    if (-not $ForceCheckout) {
        throw "Eigen checkout at $head != pinned $pinnedCommit (wasm/PINS.json) - pass -ForceCheckout to check out the pinned commit"
    }
    Write-Host "checking out Eigen pinned commit $pinnedCommit"
    & git -C $eigen fetch --depth 1 origin $pinnedCommit
    if ($LASTEXITCODE -ne 0) { throw "git fetch Eigen commit $pinnedCommit failed (network?)" }
    & git -C $eigen checkout --quiet --detach $pinnedCommit
    if ($LASTEXITCODE -ne 0) { throw "git checkout Eigen commit $pinnedCommit failed" }
    $head = Get-EigenHead -Dir $eigen
    if ($head -ne $pinnedCommit) { throw "Eigen checkout still at $head (expected $pinnedCommit)" }
}
Write-Host "Eigen ok: $eigenVersion @ $($head.Substring(0, 12))..."

# Verify Eigen version macros when present (defends against a mis-tagged checkout).
$macros = Join-Path $eigen 'Eigen\src\Core\util\Macros.h'
if (Test-Path $macros) {
    $text = Get-Content $macros -Raw
    $w = if ($text -match '#define\s+EIGEN_WORLD_VERSION\s+(\d+)') { $Matches[1] } else { $null }
    $mj = if ($text -match '#define\s+EIGEN_MAJOR_VERSION\s+(\d+)') { $Matches[1] } else { $null }
    $mi = if ($text -match '#define\s+EIGEN_MINOR_VERSION\s+(\d+)') { $Matches[1] } else { $null }
    if ($w -and $mj -and $mi) {
        $found = "$w.$mj.$mi"
        if ($found -notlike "$eigenVersion*") {
            throw "Eigen headers report $found, pinned version is $eigenVersion"
        }
    }
}

# --- compile ---------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $dist | Out-Null

$flags = @($pins.build.flags | ForEach-Object { [string]$_ })
$flagText = ($flags -join ' ')
$bat = Join-Path $env:TEMP 'spicehappy_wasm_build.bat'
$batLines = @(
    '@echo off',
    "call `"$emsdkEnv`" >nul 2>nul",
    "em++ `"$cpp`" -I `"$eigen`" $flagText -o `"$out`"",
    'if errorlevel 1 exit /b 1'
)
Set-Content -Path $bat -Encoding ascii -Value $batLines

try {
    cmd /c $bat
    $code = $LASTEXITCODE
} finally {
    Remove-Item $bat -Force -ErrorAction SilentlyContinue
}
if ($code -ne 0) { throw "em++ failed with exit $code" }

# --- verify the new artifacts against PINS ---------------------------------
Assert-Artifacts
Write-Host "built: $out"
