# Build the WASM sparse solver (Eigen SparseLU) with emsdk.
# Usage: pwsh -File wasm/build.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$emsdk = if ($env:EMSDK) { $env:EMSDK } else { 'D:\MyPrograms\emsdk' }
$cpp = Join-Path $PSScriptRoot 'sparse_solver.cpp'
$eigen = Join-Path $PSScriptRoot 'third_party\eigen'
$dist = Join-Path $PSScriptRoot 'dist'
$out = Join-Path $dist 'sparse_solver.mjs'

if (-not (Test-Path (Join-Path $emsdk 'emsdk_env.bat'))) {
    throw "emsdk not found at $emsdk (set EMSDK or install emsdk)"
}

if (-not (Test-Path (Join-Path $eigen 'Eigen\Sparse'))) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $eigen) | Out-Null
    Write-Host "cloning Eigen -> $eigen"
    git clone --depth 1 https://gitlab.com/libeigen/eigen.git $eigen
    if ($LASTEXITCODE -ne 0) {
        git clone --depth 1 https://github.com/eigenteam/eigen-git-mirror.git $eigen
    }
}

New-Item -ItemType Directory -Force -Path $dist | Out-Null

$bat = Join-Path $env:TEMP 'spicehappy_wasm_build.bat'
@"
@echo off
call "$emsdk\emsdk_env.bat" >nul 2>nul
em++ "$cpp" -I "$eigen" -O3 -std=c++17 ^
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sALLOW_MEMORY_GROWTH=1 -sENVIRONMENT=node ^
  -sEXPORTED_FUNCTIONS=_malloc,_free,_slu_factorize,_slu_solve,_slu_dispose,_slu_last_error,_slu_factorize_c,_slu_solve_c,_slu_dispose_c,_slu_last_error_c ^
  -sEXPORTED_RUNTIME_METHODS=HEAPF64,HEAP32 ^
  -o "$out"
if errorlevel 1 exit /b 1
"@ | Set-Content -Path $bat -Encoding ascii

cmd /c $bat
$code = $LASTEXITCODE
Remove-Item $bat -Force -ErrorAction SilentlyContinue
if ($code -ne 0) { throw "em++ failed with exit $code" }
Write-Host "built: $out"
