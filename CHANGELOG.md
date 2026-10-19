# Changelog

## Unreleased

### Fixed

- `tsc-export` is fail-closed for zero-component inputs (legacy TINA 6/7 layout): it now
  exits non-zero with `error: no components decoded (legacy TINA 6/7 layout not supported)`
  instead of writing a 42-byte empty netlist.
- `tsc-export` refuses netlists with missing external models by default; the explicit
  `--allow-missing-models` opt-in exports anyway and records a warning in the manifest.
- `model-resolver` no longer treats `PARAMS: R=1e9` parameter tokens as subcircuit model
  names (bogus `modelsMissing: R=1000000000`), and no longer strips `_0` suffixes from
  model references (TINA's duplicate-macro naming, e.g. `.SUBCKT NAND3402_0`).
- TSC tests resolve the TINA install from `SPICEHAPPY_TINA` / `SPICEHAPPY_TINA_DIR` or the
  known C:/D: install paths instead of a hard-coded `C:\...` path; `KNOWN_TINA_PATHS` now
  also covers D: drive installs (previously they were reported missing by `doctor`).
- `.dc` results are classified as `dc` again instead of AC: plot classification is
  now explicit (known-plotname whitelist + word-boundary AC match + `dc transfer`
  checked first). `.dc` no longer emits `dcGainDb`/`peakFreq`/`bw3dB` garbage, and
  cross-solver `.dc` comparisons pair on real sweep metrics.
- `.tran … UIC` t=0 sample is now a consistent initial state: capacitors pinned at
  their initial voltage (0 V), inductors open (0 A), independent sources evaluated
  at t=0. Previously the raw all-zero state made `v(in)=0` for a 5 V source and
  poisoned `min`/`mean`/rise-time metrics (native↔ngspice RC UIC compared `fail`).
  Singular pinning systems (cap across an ideal source, redundant parallel caps)
  fall back to a short-step BE limit with a warning. Also fixed the t=0 sample of
  *all* transients: it used to repeat the first node voltage for every node.
- Native (fixed-step) cross-solver comparisons get a dedicated tolerance profile:
  `valueAbs` floor 1e-4 and near-zero metrics scaled by the variable's series
  magnitude (rectifier `v(in).mean` 1.4e-6 vs 0 no longer `fail`). Comparisons
  between external solvers keep the default tolerances; comparison failures are
  summarised in top-level `warnings` even when `status` stays `ok`.
- WASM sparse solver now has automated coverage (`tests/wasm-solver.test.ts`:
  load, 3×3/20×20 residuals, singular rejection, 1×1 complex, factorization reuse,
  fallback warning via `SPICEHAPPY_DISABLE_WASM=1`); CI pins the committed wasm
  artifact by size + sha256 instead of only checking existence.

## 0.2.0 — 2026-10-19

### Added

- **Unified simulation contract** (`SimRequest` / `SimResult`, schema v1):
  - analysis splitting (`.ac/.tran/.dc/.op/.noise/.tf/.pz`), `.meas` attribution by type
  - `(solver × analysis)` task pool with per-run workDir, timeout and failure isolation
  - `partial` status: one failed solver/analysis never hides the successful runs
- **Native engine** (`solvers: ["native"]`):
  - R/C/L/V/I/E/G/F/H/D/Q/M; `.model` params; PULSE/SIN/PWL sources
  - DC operating point (damped Newton), fixed-step transient (BE/trapezoidal, optional `UIC`),
    AC small-signal, linear `.dc` sweep
  - SPICE transient semantics: starts at the DC operating point unless `UIC`
- **WASM sparse solver**: Eigen SparseLU, real and complex (AC) ABI, ~200 KB artifact;
  dense TS fallback when the artifact is missing.
- **Monte Carlo**: per-element tolerance (uniform/normal), MC and LHS sampling,
  mean/std/p1…p99, optional yield spec; CLI `mc`.
- **CLI `sim`** and **HTTP `POST /sim`** over the same contract.
- **MCP server** (`spicehappy mcp`, stdio): `sim_run`, `sim_compare`, `sim_sweep`, `inspect`.
- **Packaging**: `npm pack` includes compiled `dist`, `wasm/dist`, bundled ngspice,
  MCP deps; `prepack` builds automatically. Installed-package smoke verified.

### Changed

- `stats.ts` ngspice measurement parser now accepts `name = value at=…` /
  `from=… to=…` suffixes (MAX/MIN/AVG).
- Native `.tran` defaults to trapezoidal integration; `t0` uses the DC operating point.
- Transient rise time is now `null` for non-monotonic/periodic waveforms instead of
  reporting a meaningless first crossing (fixes false cross-solver failures on rectifier current).
- TINA export title lines are ignored by the native parser instead of being treated as devices.

### Known limits

- Native backend: no subcircuits/`.include`, no `.meas` evaluation, no nonlinear AC,
  no `.noise/.tf/.pz/.control`, fixed-step transient only.
- TSC static export remains beta (see `docs/release-plan.md`).
- MCP `models` / `measure` / `jobs` tools are still pending.

## 0.1.0

Initial internal milestone: multi-solver drivers (LTspice/ngspice/QSPICE), raw parsing,
measurement layer, cross-validation, sweep/MC over external solvers, TINA model decryption.
