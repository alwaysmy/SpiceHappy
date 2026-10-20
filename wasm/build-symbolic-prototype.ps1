# Build a prototype WASM sparse solver with the symbolic-reuse ABI (analyzePattern
# once + numeric factorization per frequency). Produces wasm/proto/dist/* and does
# NOT touch wasm/dist, PINS.json or any committed artifact — the prototype can be
# A/B-ed via SPICEHAPPY_WASM_DIST=wasm/proto/dist without changing the default.
#
# Requirements (same as wasm/build.ps1): emsdk + Eigen headers.
#   pwsh -File wasm/build-symbolic-prototype.ps1                       # uses $env:EMSDK or D:\MyPrograms\emsdk
#   pwsh -File wasm/build-symbolic-prototype.ps1 -Emsdk C:\emsdk       # explicit emsdk
#   pwsh -File wasm/build-symbolic-prototype.ps1 -EigenDir D:\eigen3   # explicit Eigen checkout
#
# Next step after a successful build (main branch, not this spike):
#   1. verify A/B on real circuits (bench/run-bench.mjs + ABI correctness test);
#   2. if it wins, move the artifact into wasm/dist and update wasm/PINS.json
#      (build flags must add the new exports there too, otherwise CI pin-check fails).
param(
    [string]$Emsdk = $(if ($env:EMSDK) { $env:EMSDK } else { 'D:\MyPrograms\emsdk' }),
    [string]$EigenDir = '',
    [switch]$AllowToolchainMismatch
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$pins = Get-Content (Join-Path $PSScriptRoot 'PINS.json') -Raw | ConvertFrom-Json
$cpp = Join-Path $root $pins.build.source
$dist = Join-Path $PSScriptRoot 'proto\dist'
$out = Join-Path $dist 'sparse_solver.mjs'

$emsdkEnv = Join-Path $Emsdk 'emsdk_env.bat'
if (-not (Test-Path $emsdkEnv)) {
    throw "emsdk not found at $Emsdk (set EMSDK or pass -Emsdk; pinned version $($pins.toolchain.emsdk.version))"
}
$emcc = Join-Path $Emsdk 'upstream\emscripten\emcc.bat'
$detected = $null
if (Test-Path $emcc) {
    $firstLine = (& $emcc --version 2>&1 | Select-Object -First 1)
    $m = [regex]::Match([string]$firstLine, '(\d+\.\d+\.\d+)')
    if ($m.Success) { $detected = $m.Groups[1].Value }
}
$pinnedEmsdk = [string]$pins.toolchain.emsdk.version
if ($detected -and $detected -ne $pinnedEmsdk) {
    $msg = "emsdk version $detected != pinned $pinnedEmsdk (prototype may differ numerically/perf-wise)"
    if ($AllowToolchainMismatch) { Write-Warning $msg } else { throw "$msg - pass -AllowToolchainMismatch for a local prototype" }
}

if (-not $EigenDir) {
    $EigenDir = Join-Path $root $pins.eigen.checkoutDir
}
if (-not (Test-Path (Join-Path $EigenDir 'Eigen\Sparse'))) {
    throw "Eigen headers not found at $EigenDir (clone Eigen $($pins.eigen.version) there or pass -EigenDir)"
}
$macros = Join-Path $EigenDir 'Eigen\src\Core\util\Macros.h'
if (Test-Path $macros) {
    $text = Get-Content $macros -Raw
    $w = if ($text -match '#define\s+EIGEN_WORLD_VERSION\s+(\d+)') { $Matches[1] } else { '?' }
    $mj = if ($text -match '#define\s+EIGEN_MAJOR_VERSION\s+(\d+)') { $Matches[1] } else { '?' }
    $mi = if ($text -match '#define\s+EIGEN_MINOR_VERSION\s+(\d+)') { $Matches[1] } else { '?' }
    Write-Host "Eigen headers: $w.$mj.$mi at $EigenDir (pinned $($pins.eigen.version))"
}

New-Item -ItemType Directory -Force -Path $dist | Out-Null

$baseFlags = @($pins.build.flags | ForEach-Object { [string]$_ })
$baseFlags = $baseFlags | ForEach-Object {
    # add the symbolic-reuse exports next to the existing complex ABI exports
    if ($_ -like '-sEXPORTED_FUNCTIONS=*') {
        $_ + ',_slu_analyze_c,_slu_factor_c,_slu_pattern_n_c,_slu_pattern_nnz_c'
    } else { $_ }
}
$flagText = ($baseFlags -join ' ')

$bat = Join-Path $env:TEMP 'spicehappy_wasm_proto_build.bat'
$batLines = @(
    '@echo off',
    "call `"$emsdkEnv`" >nul 2>nul",
    "em++ `"$cpp`" -I `"$EigenDir`" $flagText -o `"$out`"",
    'if errorlevel 1 exit /b 1'
)
Set-Content -Path $bat -Encoding ascii -Value $batLines
try {
    cmd /c $bat
    $code = $LASTEXITCODE
} finally {
    if (Test-Path $bat) { Move-Item -Force $bat (Join-Path $env:TEMP "spicehappy_wasm_proto_build.$([guid]::NewGuid().ToString('N').Substring(0,8)).bat.used") }
}
if ($code -ne 0) { throw "em++ failed with exit $code" }

foreach ($artifact in @('sparse_solver.mjs', 'sparse_solver.wasm')) {
    $file = Join-Path $dist $artifact
    if (-not (Test-Path $file)) { throw "missing prototype artifact $file" }
    $hash = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host ("prototype artifact: {0} ({1} bytes, sha256 {2}...)" -f $artifact, (Get-Item $file).Length, $hash.Substring(0, 12))
}
Write-Host "built (prototype only, wasm/dist and PINS.json untouched): $out"
Write-Host "A/B: $env:SPICEHAPPY_WASM_DIST = '$dist'; node bench/run-bench.mjs --only native"
