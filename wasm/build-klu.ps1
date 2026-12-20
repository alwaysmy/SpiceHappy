# Build SuiteSparse KLU 2.3.6 WASM (SIMD128 + scalar) from wasm/sparse_solver.cpp
param(
    [string]$Emsdk = $(if ($env:EMSDK) { $env:EMSDK } else { 'D:\MyPrograms\emsdk' }),
    [string]$SuiteSparse = $(if ($env:SUITESPARSE_DIR) { $env:SUITESPARSE_DIR } else { 'D:\MyPrograms\suitesparse-7.14.1' })
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $PSScriptRoot 'dist'
$cpp = Join-Path $PSScriptRoot 'sparse_solver.cpp'
$emsdkEnv = Join-Path $Emsdk 'emsdk_env.bat'
if (-not (Test-Path $emsdkEnv)) { throw "emsdk not found: $emsdkEnv" }
if (-not (Test-Path (Join-Path $SuiteSparse 'KLU\Include\klu.h'))) { throw "SuiteSparse not found: $SuiteSparse" }

$incFlags = @(
    "-I`"$SuiteSparse\SuiteSparse_config`"",
    "-I`"$SuiteSparse\AMD\Include`"",
    "-I`"$SuiteSparse\BTF\Include`"",
    "-I`"$SuiteSparse\COLAMD\Include`"",
    "-I`"$SuiteSparse\KLU\Include`""
) -join ' '

$cFiles = @(
    "$SuiteSparse\SuiteSparse_config\SuiteSparse_config.c",
    "$SuiteSparse\AMD\Source\amd_1.c",
    "$SuiteSparse\AMD\Source\amd_2.c",
    "$SuiteSparse\AMD\Source\amd_aat.c",
    "$SuiteSparse\AMD\Source\amd_control.c",
    "$SuiteSparse\AMD\Source\amd_defaults.c",
    "$SuiteSparse\AMD\Source\amd_dump.c",
    "$SuiteSparse\AMD\Source\amd_info.c",
    "$SuiteSparse\AMD\Source\amd_order.c",
    "$SuiteSparse\AMD\Source\amd_post_tree.c",
    "$SuiteSparse\AMD\Source\amd_postorder.c",
    "$SuiteSparse\AMD\Source\amd_preprocess.c",
    "$SuiteSparse\AMD\Source\amd_valid.c",
    "$SuiteSparse\AMD\Source\amd_version.c",
    "$SuiteSparse\BTF\Source\btf_maxtrans.c",
    "$SuiteSparse\BTF\Source\btf_order.c",
    "$SuiteSparse\BTF\Source\btf_strongcomp.c",
    "$SuiteSparse\BTF\Source\btf_version.c",
    "$SuiteSparse\COLAMD\Source\colamd.c",
    "$SuiteSparse\COLAMD\Source\colamd_version.c",
    "$SuiteSparse\KLU\Source\klu.c",
    "$SuiteSparse\KLU\Source\klu_analyze.c",
    "$SuiteSparse\KLU\Source\klu_analyze_given.c",
    "$SuiteSparse\KLU\Source\klu_defaults.c",
    "$SuiteSparse\KLU\Source\klu_diagnostics.c",
    "$SuiteSparse\KLU\Source\klu_dump.c",
    "$SuiteSparse\KLU\Source\klu_extract.c",
    "$SuiteSparse\KLU\Source\klu_factor.c",
    "$SuiteSparse\KLU\Source\klu_free_numeric.c",
    "$SuiteSparse\KLU\Source\klu_free_symbolic.c",
    "$SuiteSparse\KLU\Source\klu_kernel.c",
    "$SuiteSparse\KLU\Source\klu_memory.c",
    "$SuiteSparse\KLU\Source\klu_refactor.c",
    "$SuiteSparse\KLU\Source\klu_scale.c",
    "$SuiteSparse\KLU\Source\klu_solve.c",
    "$SuiteSparse\KLU\Source\klu_sort.c",
    "$SuiteSparse\KLU\Source\klu_tsolve.c",
    "$SuiteSparse\KLU\Source\klu_version.c",
    "$SuiteSparse\KLU\Source\klu_z.c",
    "$SuiteSparse\KLU\Source\klu_z_diagnostics.c",
    "$SuiteSparse\KLU\Source\klu_z_dump.c",
    "$SuiteSparse\KLU\Source\klu_z_extract.c",
    "$SuiteSparse\KLU\Source\klu_z_factor.c",
    "$SuiteSparse\KLU\Source\klu_z_free_numeric.c",
    "$SuiteSparse\KLU\Source\klu_z_kernel.c",
    "$SuiteSparse\KLU\Source\klu_z_refactor.c",
    "$SuiteSparse\KLU\Source\klu_z_scale.c",
    "$SuiteSparse\KLU\Source\klu_z_solve.c",
    "$SuiteSparse\KLU\Source\klu_z_sort.c",
    "$SuiteSparse\KLU\Source\klu_z_tsolve.c"
)

$exports = "_malloc,_free,_slu_factorize,_slu_solve,_slu_dispose,_slu_last_error,_slu_analyze_r,_slu_factor_r,_slu_factor_solve_r,_slu_nr_mos_setup,_slu_nr_mos_solve,_slu_nr_mos_set_vm,_slu_nr_mos_solve_step,_slu_nr_mos_commit_vm,_slu_nr_semi_setup,_slu_nr_semi_set_state,_slu_nr_semi_solve_step,_slu_nr_semi_commit_state,_slu_nr_semi_get_cap_state,_slu_pattern_n_r,_slu_pattern_nnz_r,_slu_factorize_c,_slu_solve_c,_slu_dispose_c,_slu_last_error_c,_slu_analyze_c,_slu_factor_c,_slu_pattern_n_c,_slu_pattern_nnz_c,_slu_has_simd128,_slu_backend_id,_slu_solve_batch,_slu_solve_batch_c"
$linkFlags = "-sMODULARIZE=1 -sEXPORT_ES6=1 -sALLOW_MEMORY_GROWTH=1 -sENVIRONMENT=node -sEXPORTED_FUNCTIONS=$exports -sEXPORTED_RUNTIME_METHODS=HEAPF64,HEAP32"

New-Item -ItemType Directory -Force -Path $dist | Out-Null

function Build-Variant {
    param([string]$OutName, [string]$ExtraFlags)
    $objDir = Join-Path $env:TEMP ("sh_klu_obj_" + $OutName)
    New-Item -ItemType Directory -Force -Path $objDir | Out-Null
    $objs = @()
    $batLines = @(
        '@echo off',
        "call `"$emsdkEnv`" >nul 2>nul"
    )
    foreach ($cf in $cFiles) {
        $base = [System.IO.Path]::GetFileNameWithoutExtension($cf)
        $obj = Join-Path $objDir ($base + '.o')
        $objs += "`"$obj`""
        $batLines += "call emcc -O3 -DNDEBUG $ExtraFlags -DSUITESPARSE_NO_OPENMP $incFlags -c `"$cf`" -o `"$obj`" || exit /b 1"
    }
    $cppObj = Join-Path $objDir 'sparse_solver.o'
    $objs += "`"$cppObj`""
    $batLines += "call em++ -O3 -DNDEBUG $ExtraFlags -std=c++17 -DSPICEHAPPY_USE_KLU $incFlags -c `"$cpp`" -o `"$cppObj`" || exit /b 1"
    $outMjs = Join-Path $dist "$OutName.mjs"
    $objArg = $objs -join ' '
    $batLines += "call em++ -O3 -DNDEBUG $ExtraFlags $objArg $linkFlags -o `"$outMjs`" || exit /b 1"

    $bat = Join-Path $env:TEMP ("sh_klu_build_" + $OutName + ".bat")
    Set-Content -Path $bat -Encoding ascii -Value $batLines
    Write-Host "Building $OutName ($ExtraFlags)..."
    cmd /c $bat
    if ($LASTEXITCODE -ne 0) { throw "Build $OutName failed with exit $LASTEXITCODE" }

    # Emscripten 3.1.6 ESM + Node output references __dirname/require; prepend standard ESM shim.
    $shim = @(
        'import { createRequire } from "node:module";',
        'import { fileURLToPath } from "node:url";',
        'import { dirname } from "node:path";',
        'const require = createRequire(import.meta.url);',
        'const __filename = fileURLToPath(import.meta.url);',
        'const __dirname = dirname(__filename);',
        ''
    ) -join "`r`n"
    $rawJs = [System.IO.File]::ReadAllText($outMjs)
    [System.IO.File]::WriteAllText($outMjs, $shim + $rawJs, (New-Object System.Text.UTF8Encoding($false)))
}

Build-Variant -OutName 'sparse_solver' -ExtraFlags '-msimd128'
Build-Variant -OutName 'sparse_solver_scalar' -ExtraFlags ''

foreach ($f in 'sparse_solver.mjs','sparse_solver.wasm','sparse_solver_scalar.mjs','sparse_solver_scalar.wasm') {
    $p = Join-Path $dist $f
    $len = (Get-Item $p).Length
    $sha = (Get-FileHash -Path $p -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host ("wasm/dist/{0}: bytes={1} sha256={2}" -f $f, $len, $sha)
}
