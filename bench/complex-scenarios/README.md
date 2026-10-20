# Complex-scenario solver comparison (native trust boundary)

Benchmark that answers **"is the native engine trustworthy for real analog/power
scenarios?"** using measured evidence: each circuit is simulated with the
external solvers (LTspice `-Run -b`, ngspice `ngspice_con -b`) as reference and
with the native dist engine, and the native result is classified as
**trusted / untrusted / unusable**. Failures and solver errors are preserved
verbatim — nothing is silently dropped.

The showcase page should consume `results.json` directly
(`capabilityMatrix` + `nativeCapabilities` + `results`); `report.md` is rendered
from it and must never be edited by hand.

## Scenarios (12 cases + 1 tool probe)

| Category | Cases |
|---|---|
| Switching supplies | `buck_open_loop` (100 kHz, 10 V → 5 V), `boost_open_loop` (MOS-switched, 10 V → 18 V) |
| Bode / stability / phase margin | `pa88_loop_gain` (PA88-like two-pole macro, loop-gain injection → DC gain/crossover/PM), `pa88_undercompensated_step` (low PM → ringing), `nonlinear_ac_probe` (AC with diodes — native must reject) |
| FFT / spectrum | `buck_switch_node_fft` (switch-node DFT), `bjt_amp_fft` (BJT amplifier THD) |
| Time-domain FRA | `fra_rc` (RC low-pass, stepped sine + lock-in), `fra_pa88_loop` (composite-op-amp loop FRA) |
| Oscillators | `lc_oscillator` (~503 kHz, `.ic` startup), `rc_phase_shift_osc` (~380 Hz, `.ic` startup) — native implements `.ic`/`.nodeset` since release/v0.12.0 (05166d7), so these are now reproduced by all solvers |
| PA88-like composite op-amp | `pa88_large_signal_step` (closed-loop gain 100) |
| Probe | `.four` directive support (LTspice executes, ngspice ignores with a log note, native rejects) |

Native has no solver-side FFT/FRA: the harness runs the **same** DFT/lock-in
post-processing on every solver's waveform, so "native FFT/FRA" means
"DFT/lock-in applied to the native transient", not a native feature.

## Run

```bash
cd _wt/complex && npm ci && npm run build
node bench/complex-scenarios/run.mjs             # ~1 min, writes results.json (headless)
node bench/complex-scenarios/report.mjs          # renders report.md from results.json
node bench/complex-scenarios/run.mjs --only=fra_rc,lc_oscillator
```

## Files

| Path | Role |
|---|---|
| `cases.json` | case metadata: category, analysis, analyzer + params, analytic reference, trust threshold, documented native expectation |
| `circuits/*.cir` | plain SPICE netlists shared by all solvers (explicit `.tran`, inline `.model`) |
| `run.mjs` | runs all solvers, applies the analyzers, classifies native results, writes `results.json` |
| `report.mjs` | renders `report.md` exclusively from `results.json` |
| `results.json` | machine-readable dataset (schema below) |
| `report.md` | human report: capability matrix, per-category evidence, raw native errors, methods, limits |

## Dataset schema (`results.json`, schemaVersion 1)

```jsonc
{
  "schemaVersion": 1,
  "generatedAt": "ISO timestamp",
  "environment": { "os", "node", "cpu", "versions": { "ltspice", "ngspice", "native", "tina" }, "tina", "measurement" },
  "solvers": { "ltspice": {...}, "ngspice": {...}, "native": {...} },
  "cases": [{ "id", "category", "title", "description", "circuit", "analysis", "analyzer", "nativeExpectation", "trustThreshold" }],
  "results": [{
    "case", "category", "title",
    "variants": [{ "variant", "runs": { "ltspice": { "ok", "error", "warnings", "logExcerpt", "stdoutExcerpt", "ms" },
                                         "ngspice": {...}, "native": {...} },
                   "metrics": { "ltspice": {...}, "ngspice": {...}, "native": {...} } }],
    "solverMetrics": { "ltspice": { "<metric>": { "value", "unit" } }, "ngspice": {...}, "native": {...} },
    "referenceMetrics": {...},
    "comparisons": [{ "case", "metric", "unit", "referenceValue", "referenceSource",
                      "values": { "ltspice", "ngspice", "native" },
                      "deviation": { "ltspice", "ngspice", "native" } }],
    "native": { "ok", "error", "warnings", "maxDeviation", "measuredStatus",
                "expectation": { "status", "basis" }, "status", "reason", "externalAgreementMax" }
  }],
  "capabilityMatrix": [{ "case", "category", "title", "externalSolvers", "externalReferenceOk",
                         "nativeStatus", "nativeReason", "maxNativeDeviation", "nativeError", "expectationStatus" }],
  "nativeCapabilities": [{ "feature", "supported", "evidence" }],
  "probes": [{ "id", "title", "directive", "runs": {...} }],
  "limitations": ["..."]
}
```

## Status semantics

- `measuredStatus`: from the worst measured relative deviation vs the case's
  `trustThreshold` (`trusted` / `untrusted`), or `unusable` if the native run
  failed.
- `status` (reported): **worse of measured and documented capability
  expectation** (`trusted < untrusted < unusable`). A simplified circuit that
  happens to match cannot upgrade a fundamentally unsupported feature (e.g. no
  device charge models, no `.ic`, no nonlinear AC).
- `nativeCapabilities` is the feature-level trust boundary for the page
  (nonlinear AC, `.ic`/`.nodeset`, FFT/`.four`, FRA, device charge models).

## Constraints

- All external runs are headless; no GUI, no TINA (TINA cannot consume plain
  SPICE netlists and needs a Frida environment — recorded, not faked).
- Data baseline: release/v0.12.0 (commit 05166d7); `.ic`/`.nodeset` native support
  and the zener .tran/.dc fix are included, so oscillator startup is now trusted.
- Bench is standalone ESM importing `dist/`; no core behaviour is changed and
  `npm run check` stays green.
- Results are valid on this machine/solver versions only; not portable.
