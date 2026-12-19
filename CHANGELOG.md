# Changelog

## Unreleased — Native Hardening & Nonlinear Acceleration (v8)

### Added

- **SPICE3 Device Physics & Convergence** (`src/core/native/`):
  - **Level-1 MOSFET intrinsic D-B & S-B body diodes** (`pnjlim`, AC `gbd`/`gbs`, `vm` stride 5).
  - **SPICE3 `.temp` / `.options temp` thermal scaling** (`VT(T)`, diode/BJT/MOS body-diode `IS(T)` with `XTI`/`EG`, BJT `BF`/`BR(T)` with `XTB`, MOSFET `KP(T)`).
  - **SPICE3 `.ic v(node)=x` without `UIC`** via `1e3 S` Norton clamp during transient DC OP initialization (still fails closed on `.ic i(L)` without `UIC`).
  - **BJT Gummel-Poon capacitances & transit time** (`CJE`, `VJE`, `MJE`, `CJC`, `VJC`, `MJC`, `FC`, `TF`, `TR`) in both AC and transient (`bjtChargeAndCap`).
  - **MOSFET Level-1 Meyer gate & bulk-junction capacitances** (`LD`, `TOX`, `CGSO`, `CGDO`, `CGBO`, `CBD`, `CBS`, `PB`/`VJ`, `MJ`, `FC`) in both AC and transient (`evalMosCaps`), capturing high-frequency rolloff and Miller RHP zero.
- **Sparse Nonlinear Acceleration** (`RealFastPattern` + SPICE3 Device Bypass + 2nd-order LTE):
  - Pre-compiled CSC sparsity pattern (`buildSparseTranPattern`, `stampNonlinearSparse`) with zero per-Newton-iteration Map/sort/allocation and O(1) KLU symbolic reuse (`klu_refactor`).
  - SPICE3 device bypass caching for quiescent diodes, BJTs, and MOSFETs.
  - Unified dense + sparse adaptive transient loop with 2nd-order divided-difference quadratic LTE, universal breakpoint-locking + anti-sliver lookahead, and post-breakpoint BE damping.
- **Phase 5A Unified Sparse Adaptive & KCL Residual Convergence** (`src/core/native/circuit.ts`, `src/core/native/tran-solver.ts`, `wasm/sparse_solver.cpp`):
  - Extended unified sparse adaptive transient (`RealFastPattern` + KLU WASM) to full `S`/`W`/`B`/`K`/`T` device coverage (smooth switches, behavioral sources, coupled inductors, Branin lossless transmission lines) with sliding-window history pruning on `T`-lines (`length > 4096`).
  - Added VACASK-style KCL nonlinear current-residual convergence check (`checkNonlinearCurrentResidual`, covering D with `bv`/`ibv`, BJT, JFET, MOSFET + body diodes, S/W, and behavioral `B` sources) alongside voltage delta checks, propagated source edge breakpoints through `T`-line delays, scaled `maxAdaptiveSteps` with `tstop / hMax` + breakpoint count, and fixed `MOS_L1_SCRATCH`/`SW_EVAL_SCRATCH` singleton aliasing and `hMax` physical cap ordering.
- **Phase 5B-1 & 5B-2A WASM NR Acceleration** (`wasm/sparse_solver.cpp`, `src/core/sim/sparse-solver.ts`, `src/core/native/tran-solver.ts`):
  - Phase 5B-1: canonical identity-map `memcpy` fast path (with `ax_len >= g_nnz_r` bounds guard), incremental delta-stamping inside `slu_nr_mos_solve`, MOSFET body-diode (`hasBd`/`hasBs`) KCL residual check, fast linear transient RHS stamping (`useFastTranRhs`), and Hairer-Wanner cubic/quadratic LTE deadband step controller.
  - Phase 5B-2A: resident WASM MOSFET terminal state (`slu_nr_mos_set_vm`, `slu_nr_mos_solve_step`, `slu_nr_mos_commit_vm`) with explicit trial-commit transaction guards (`hasResidentTrial`/`has_trial_vm`), in-WASM `vPred` `fetlim`/`pnjlim` warm-start, and `stepData === null` zero-copy skip when step `scale`/`gC` is unchanged (eliminating ~52.6% of `stepData` uploads on 140-stage CMOS).
- **Adversarial & Sparse Nonlinear Benchmarks**: `scripts/bench-torture.ts` (T01–T11, 11/11 PASS vs LTspice 24.1.3 & ngspice-46, 0 silent corruptions) and `scripts/bench-sparse-nonlinear.ts`.

### Fixed

- Fail closed on `NaN`/`Inf` in `RealCscBuilder`, `ComplexCscBuilder`, and `evalBehavioralMna`.
- Removed `steps >= 400` adaptive gate and `dtEff * 0.5` LTE step floor; added `lteRejects >= 6` BE fallback, `hMin` `cmin`/`gmin` escalation with `TRAN_GMIN_RECOVERY`/`TRAN_CMIN_RECOVERY` warnings, and SPICE3 `reltol`/`vntol` convergence check.
- Zener default `IBV = 1e-3` when `BV > 0` and `IBV` omitted; AC `R = 0` clamp; `.dc` sweep warm-start; brace-less B-source `.subckt` node scoping; `lowerVdmosModel` preserves unsupported power parameters for fail-closed checking.

## Unreleased — Round 4（A1/A2/A3：静默错误清零）

### Changed

- **Native model/instance parameters are fail-closed by default** (`src/core/native/`):
  only the parameters actually implemented by the native device equations are accepted
  — D(`Is,N,BV,IBV`), Q/NPN(`Is,Bf,Br`), M/NMOS(`Vto,Kp,Lambda`). Everything else in a
  `.model` card (e.g. `CJO/CJ/TT/TR`, `RS/RD/RSH`, `VAF/GAMMA`, `W/BF`-family extras,
  `LEVEL`, unknown model types) or on a device line (`TEMP/DTEMP/m/area/off/W/L`, and any
  non-whitelisted instance override) now raises an actionable error that names the model,
  the parameters, their impact category, the analysis type, and points at
  LTspice/ngspice. Previously these were only warnings and the simplified model was
  silently used. Temperature annotations (`TNOM/XTI/EG/XTB`) remain visible warnings and
  are listed as unmodelled in the new matrix (temperature dependence itself is still
  fail-closed for non-27 °C).
- `parseNativeNetlist` accepts an options object; `runNativeAnalysisOn` re-validates the
  parsed netlist with the analysis type (defense in depth). Legacy compact device lines
  that name the built-in family directly (`Q1 c b 0 NPN Is=...`) keep working; any other
  undefined model name now fails closed.

### Added

- **Offline diagnostics override** `allowUnsupportedModelParams` (API option, CLI
  `spicehappy sim ... --allow-unsupported-model-params`, HTTP
  `POST /sim { nativeOptions: { allowUnsupportedModelParams: true } }`, MCP `sim_run`
  argument). It downgrades the errors to warnings prefixed `NON-DELIVERABLE:` and is
  explicitly forbidden for benchmarks/regression/release paths.
- `tests/native-model-params.test.ts` (matrix default fail-closed, override +
  non-deliverable warnings, annotation-only parameters, legacy implicit-family models,
  analysis-type in error, CLI/HTTP/MCP plumbing). Updated the three old warning-only
  assertions in `tests/native-zener.test.ts` to the new stricter default (no assertion
  was removed or weakened).

### Docs

- `docs/native-engine.md` §1.3: D/Q/M parameter support matrix (whitelist, fail-closed
  matrix incl. op/dc/tran/ac impact, annotation list, instance parameters, offline switch,
  migration note). `docs/showcase/facts.json` wording updated; `HANDOVER.md` and
  `docs/spice-research-2026.md` status synced.

### Added

- **TSC power-source records are no longer silently lost** (`src/core/tina/tsc-reader.ts`,
  `src/core/tina/tsc-netlist.ts`): TINA stores a +28 V/+15 V supply as a component named
  `V+`. The reader rejected `+` in component names, so the record was dropped and the
  generated netlist silently omitted `VPos`. The reader now accepts `+`/`-` in symbol names
  and the netlist sanitizes the SPICE designator (`V+` → `V_`, deduplicated). PowerSupplyLimit
  now emits `V_ … 28` and CurrentSink emits `V_ … 15`; the 1482-file survey is unchanged at
  ok 1368 / error 102 (no new false positives). Regression: `tests/tina-power-record.test.ts`.
- `tests/showcase-consistency.test.ts` and `npm run check:showcase`: the public page is
  checked against `facts.json`, package version and the actual test-file count; forbidden
  stale phrases fail the gate, and `build-showcase.mjs --check` fails if the committed page
  differs from the generated output. `npm run check` now includes this gate.

### Known benchmark impact (measured after re-run, not faked)

Strict defaults make three repository benchmark cases fail because they contain
`NMOS(Level=1 ...)`, and `LEVEL` is not implemented: `bench/solver-comparison` →
`mos_inverter`, `mos_diffpair`; `bench/complex-scenarios` → `boost_open_loop`.
The Lead re-ran both harnesses on 2026-10-21 without the offline switch:
`solver-comparison` native succeeds 13/15 (the two MOS cases fail closed and are shown
as FAIL; speed rows no longer display a misleading 0.0x ms time), and
`complex-scenarios` is **8 trusted / 3 untrusted / 1 unusable** (boost unusable).
Raw errors, results.json and both report.md files are updated; the showcase page was
rebuilt from the new results and is covered by the A3 gate.

## 0.13.1 — 2026-10-21

### Fixed

- Showcase TSC callout no longer claims 87/88/89/161/20/36/85/17 are all still being calibrated;
  it now says 43/44/64/87/88/20/161 are generated and the remaining classes are 36/89/12/17/85
  (aligned with the 1368/102/12 survey). No functional change.
- **TINA.PDB pin-library parser** (`src/core/tina/pdb.ts`, `tests/tina-pdb.test.ts`): parses the
  ASCII footprint pin tables (part → pin number/name) used to research TSC built-in symbol pins;
  no netlist behavior change.- TSC macro-path investigation: TINA's New Macro wizard (`TfMacroWiz`, WM_COMMAND 64→275) opens
  but PostMessage BM_CLICK cannot advance it; `tina.exe /Automation` still leaves COM activation
  broken. Documentation only (docs/tsc-static-history.md §18), no functional change.

### Added

- **Native nonlinear AC small-signal analysis.** D/Q/M are now linearized at the
  DC operating point and stamped into the complex MNA matrix (real conductances,
  `gm/gds/gbe/gbc/gmr`), so `.ac` no longer rejects nonlinear devices. Validated
  against ngspice at low frequency: diode clipper −23.719 vs −23.709 dB,
  BJT common-emitter 12.9638 vs 12.9634 dB, MOS inverter 14.37830 vs 14.37830 dB
  (≤0.05 dB across all three). Device charge/capacitance terms are still absent,
  so this validates low-frequency gain / loop response, not high-frequency
  roll-off or device-level stability.
- **Native `.four` Fourier post-processing.** `.four <freq> [var …]` is evaluated
  on the last full transient period and exposed as measurements
  (`four(v(out))_dc`, `_h1`…`_h9`, `_thd`); unsupported/non-transient use is
  warned, not silently dropped. This is intentionally not a general FFT spectrum
  analysis card.
- **TSC E/G (typeId 161) now actually emitted**: the attribute block contains an
  embedded pin record (`PIN_PREFIX` + dx/dy) plus `N1/N2/O(...)` names, aliases and
  the expression; 3-pin cases become `E ... VALUE = {...}`, 4-pin BQ25504 becomes
  `G ... TABLE`. LM7322/LM1875/LM1876 E lines match tina-export verbatim; all 13
  typeId161 files build ok. 1482 survey: build ok 1355 → **1368**, error 115 → **102**,
  files with unsupported real-device types 25 → **12**.
- Complex-scenario benchmark updated: `nonlinear_ac_probe` is now **trusted**
  (was "unusable"), and the `.four` directive probe passes; capability matrix
  becomes **8 trusted / 4 untrusted / 0 unusable** (remaining untrusted: switching
  supplies and FFT/THD cases whose quantitative accuracy needs device charge
  models, plus boost's external-reference disagreement).

### Notes

- High-frequency Bode/stability, switching-supply ripple/efficiency and THD remain
  outside the trustworthy native scope until device charge/capacitance models and
  LTE/adaptive step control exist (see `docs/solver-algorithms.md`).
- TSC remaining classes (36 PotMeter, 89 MOS, 12 transformer, 17 CCCS, 85 IC741;
  12 files) still need real generation; task-56 is doing differential pin
  calibration, and this release does not claim TSC completion.

## 0.12.1 — 2026-10-21

### Added

- **TSC VCVS (typeId 20) now actually emitted**: calibrated the 40×40 four-pin layout from
  oracle instances with `flags2` orientation decode; 22/22 sampled `E` lines match the
  tina-export node order and all 37 VCVS-containing files build ok. 1482-file survey:
  build ok 1318 → **1355**, error 152 → **115**, files with unsupported real-device types
  62 → **25** (43/44/64/87/88/20 now generated).

### Fixed

- Showcase footer/facts version label now matches the published version (was
  `0.12.0-dev` in the v0.12.0 tag). No functional change to benchmark data.

## 0.12.0 — 2026-10-21

### Added

- **TSC real-device completion (43/44/64 diode classes now actually emitted).**
  Attribute-block part names + bundled model cards (`src/core/tina/model-cards.ts`, 15 parts
  extracted from tina-export oracles and cross-checked against decrypted SPICELIB) produce
  `D` lines with inlined `.MODEL` cards; typeId64 falls back to the bundled card when the
  instance block has no embedded model text. 39 of the 41 example files using these types
  now build ok; TPS61000 (`DSD1 VSW VOut D_MBRM120L_1`) and VoltageLimiter
  (`DZ1 … Vout D_1N5228B_1`) match the TINA oracle node order and model card verbatim.
- Regression tests: 43/44 generation, 64 no-text fallback, and unknown-part fail-closed
  with the part name in the error.
- **TSC BJT (typeId 87/88) now actually emitted** after calibrating the built-in symbol
  pin offsets from component position/orientation + nearby wire endpoints + tina-export
  oracle node names (`C=(16,-24) B=(-16,0) E=(16,24)`, `flags2` orientation decode checked
  against TINA XML). 15/16 sampled Q instances match oracle node order exactly; 12
  Q-containing files become build-ok. Missing model text falls back to bundled
  `BUNDLED_Q_CARDS`.
- **TSC VCVS (typeId 20) now actually emitted** after calibrating the 4-pin rectangle layout
  (`out+=(40,0) out-=(40,40) in+=(0,0) in-=(0,40)`) and decoding orientation from `flags2`;
  22/22 sampled `E` lines match the tina-export oracle node order exactly and all 37
  typeId20 files become build-ok.
- **TSC controlled sources (typeId 161) now actually emitted**: the component block carries
  its own pin records (`N1/N2` controls, `O(...)` outputs) plus aliases and expression text;
  these are decoded to `E ... VALUE = {...}` and, when the block carries a u16 count + doubles
  table, to `G ... TABLE {V(net,0)} = (...)` (BQ25504). 13/13 typeId161 files build ok and the
  sampled E lines match the tina-export oracle verbatim.
- **Net naming aligned with TINA**: power/ground ports (type 3/33/58) and macro-pin names
  (type57) now participate in net naming (VDD/VSS/VIN_DC), making E/G expressions and other
  oracle comparisons name-identical. BJT symbols left at the default "SPICE-BJT" also emit
  their default `Q__NPN_N_1`/`Q__PNP_P_1` model cards (LM4702/LME49810/LME49811 restored).- **Native `.ic` / `.nodeset` initial conditions.** The native backend now honours
  `.ic v(node)=x` (UIC transient capacitor voltages, derived from node-voltage
  differences) and `.ic i(Lname)=y` (inductor initial current, sign = first→second
  node; native extension — ngspice's `.ic` rejects `i(L)`), plus `.nodeset v(node)=x`
  as the DC Newton initial guess (convergence path / multi-solution selection only).
  Unknown nodes/inductors, malformed syntax, `.nodeset i(...)`, differential `v(a,b)`
  and `.ic` without `UIC` fail closed instead of being silently ignored (previously
  `.ic`/`.nodeset` were dropped with a warning). Validation: LC tank started with
  `.ic` oscillates at **5032.966 Hz** (analytic 5032.921; ngspice 5032.966) and an
  external RC phase-shift oscillator at **38983.43 Hz** (analytic 38984.84; ngspice
  38983.54); `.nodeset` cuts the diode Newton iterations 11→4 and selects the
  expected state of a bistable BJT latch. Scope: only external LC/RC oscillators are
  validated — device junction capacitance/charge models do not exist, so real
  transistor oscillators remain out of scope (see `docs/native-engine.md` §1.2,
  `tests/native-ic.test.ts`).
- **Complex-scenario benchmark** (`bench/complex-scenarios/`, 12 cases + probe): switching
  supplies (buck/boost), Bode/phase margin (PA88-like two-pole loop), FFT/THD, time-domain
  FRA, LC/RC oscillators and a composite op-amp large-signal step, run against
  LTspice/ngspice with failure text retained. Verdicts: **trusted 7 / untrusted 4 /
  unusable 1**. Oscillators are trusted after `.ic` (0.39 % and 1.40 % max deviation);
  nonlinear AC is still rejected by native, FFT/FRA are harness post-processing, switching
  supply waveforms/efficiency stay untrusted because device charge/capacitance models are
  absent; boost is untrusted because LTspice and ngspice disagree by 11.2 % on efficiency.
- **Algorithm/architecture studies**: `docs/solver-algorithms.md` (LTspice/ngspice MNA,
  sparse solvers, LTE adaptive stepping, continuation/gmin/source stepping, convergence
  criteria, charge integration, FFT, parallelism; sources graded A–D) and
  `docs/native-engine-architecture.md` (circuit.ts 1555-line monolith review, target layers,
  6-step migration, reliability test matrix).

### Fixed

- **Zener/avalanche reverse breakdown in the native diode model.** The native diode
  previously implemented only the forward Shockley equation, so a 5.1 V zener clamped at
  10 V (98.4 % error in the solver comparison). The model now adds a continuous
  `-IBV·exp(-(vd+BV)/(N·VT))` reverse knee (no hard `if (vd < -BV)` switch, which made
  damped Newton oscillate across the discontinuity). `zener_clamp` now gives
  **5.04026 V** vs LTspice/ngspice reference **5.0402 V** (relative error ≈1.2e-5).
- **Zener `.tran`/`.dc` structural convergence bugs** (found by independent audit): transient
  Newton state started at 0 V instead of the DC operating point, and the 0.02 V junction
  limiter × 100/200 iterations capped the travel at 2/4 V, so every realistic zener
  `.tran` and zero-start `.dc` failed. The transient state now starts from the DC OP, the
  limiter is back to 0.2 V, and the transient Newton budget is 300 iterations.
  `.op`/`.dc`/`.tran` are covered by `tests/native-zener.test.ts`.
- **Missing default `IBV`**: SPICE default is `1e-3`, not `IS`; the old fallback gave a
  silent +12.7 % zener clamp error (5.79 V vs 5.14 V). Now uses 1e-3 and matches ngspice.
- **Temperature was silently ignored.** `.temp`/`.options temp` other than 27 °C now fail
  closed with an explicit error instead of silently simulating at 27 °C (audit: 100 °C
  diode VF was 21.2 % off).
- **Ignored model parameters are no longer silent**: `.model` parameters that native does
  not implement (RS/CJO/TT/M/VAF/GAMMA/...) produce an explicit warning; unsupported
  `.options` are warned about. Benchmark re-run: native max relative error
  **98.40 % → 0.58 %**, all 20-point sweeps 20/20; only `mos_diffpair .op` still fails.

### Changed

- **Showcase starts with an explicit trust boundary** (`#trust`) plus a complex-scenario
  table (`#complex`): native is documented as unsuitable for nonlinear AC/Bode/stability,
  FFT/`.four`, time-domain FRA, transistor-level oscillators and quantitative
  switching-supply simulation; `.ic`-started external LC/RC oscillators are now supported
  and measured. The page explains that LTspice's ~741 ms end-to-end time is mostly its
  **721 ms process-start floor** (≈20 ms compute), so "slower" does not mean "more
  accurate"; TINA-TI remains unmeasurable here (missing Frida + `.TSC`-only input) and all
  TINA values stay `null`.
- Speed table shows sub-millisecond native values with 3 decimals (e.g. divider `.op` =
  **0.040 ms**, not "0.0 ms") and a "net compute = median − process floor" approximation.
- 1482-file TSC static survey: build error **185 → 102**, ok **1285 → 1368**, files with an
  unsupported real-device typeId **88 → 12** (43/44/64, 87/88, 20 and 161 removed from that set).
- Diode 2-pin candidate scoring now uses the same low ground weight as resistors,
  fixing candidates that attached a diode pin to ground instead of the signal net.

### Notes

- **TSC is not "done by failing"**: 43/44/64 diode classes and 87/88 BJTs are now actually
  emitted (survey ok 1285 → 1368, error 185 → 102). Still fail-closed: 36, 89, 12, 17, 85,
  20/36, 85/17 (62 files). Pin-geometry calibration is reusable; 89 needs more effective
  samples (UC28600 type89 record not parsed), 161/20/36 have enough samples for the next
  round, 12/17/85 remain underdetermined — recorded as evidence, not as "done".
- Missing capabilities are stated as boundaries, not planned substitutes: nonlinear AC,
  solver-side FFT/`.four`, built-in FRA, device charge/capacitance models, temperature
  dependence, zener `.tran/.dc` are now covered by tests where fixed; the remaining ones are
  v0.14+ work.

## 0.11.0 — 2026-10-21

### Added

- **Solver comparison benchmark** (`bench/solver-comparison/`): 15 circuits (linear / op-amp /
  nonlinear / switching) run through LTspice `-Run -b`, ngspice `ngspice_con -b` and the native
  engine on the same netlists, with 225 retained per-run samples. Covers accuracy (analytic
  references for linear/op-amp, LTspice cross-reference for nonlinear), end-to-end/engine speed
  (process-start floor reported separately), convergence (including 20-point sweeps) and
  repeatability. `results.json` is the single source of truth; `report.md` is generated from it
  (`report.mjs`). Honest negative findings are first-class: native fails `mos_diffpair .op`,
  misses zener breakdown (98.4 % error on `zener_clamp`), fails 2/20 MOSFET sweep points, and is
  slower than ngspice on the buck converter; TINA is not usable for this comparison (Frida
  missing + `.TSC`-only input) and all TINA values are `null` — nothing was fabricated.
- **Data-driven showcase page** (`docs/showcase/spicehappy-overview.html`, generated by
  `build-showcase.mjs` from `results.json` + `facts.json`): speed/accuracy/convergence tables,
  auto-derived negative findings, implementation↔test mapping, HSPICE routing clarification and a
  future-only roadmap; no hand-typed benchmark numbers.
- **HSPICE coverage audit** (`docs/hspice-coverage.md`): singles out the real chain — HSPICE
  dialect → line-level preprocessing → **single ngspice engine** (models are passed through
  verbatim; this is not model-blending). Quantified with 13 tests, 44 synthetic samples
  (36 routed / 8 rejected) and 15 probes; documents visible failures and the silent risks
  (`.FUNC` ignored by ngspice, `.MACRO` not expanded) that were previously under-documented.
- **TSC decoding**: typeId36 PotMeter `Res`/`Percent` fields decoded (6/6 oracle samples, byte
  mutation experiments); typeId37 (2 files) exported as plain capacitors (lazy-TC model is
  semantically zero); **typeId64 diodes (30 files) now emitted as `D` rows with their embedded
  `.MODEL` card** (19 files fixed; TPS61000 line/model verified verbatim against tina-export).

### Fixed

- **P0: TSC skip-set misclassification — real devices were silently dropped.** The v0.9
  `SKIP_TYPE_IDS` treated types 12/43/44/64/87/88/89/161 as instrument/virtual symbols, but
  tina-export oracles show real D/Q/M/E/K devices. The skip set is now limited to 12 pure
  instrument symbols; real-device types are either mapped (64/37) or **fail closed with an
  explicit error** instead of warning+skip. The 1482-file survey intentionally changes from
  build ok 1380 / error 90 to **ok 1285 / error 185**, and files with missing real devices go
  from 8 (fake coverage) to **88 visible fail-closed**. Parameterized tests lock "real-device
  typeIds must never be silently skipped". Remaining work is explicit mapping (43/44 model
  cards, 87/88 Q pin geometry, 89 MOS model/pins, 161 alias mapping, 12 L/K expansion, 20/36
  pin order, 85/17) — documented in `docs/tsc-static-history.md` §11.
- Test stability: real-TPS61020 conversion tests and `/health` get realistic timeouts under
  full-suite load.

### Notes

- The benchmark exposes native limitations that were previously not quantified: no zener
  breakdown model, MOS differential-pair `.op` singular, MOSFET large-signal sweeps 18/20.
  These are now roadmap items to fix (v0.12), not hidden by aggregate numbers.
- GitHub release is intentionally deferred until this version is regression-tested and
  independently verified; the showcase page is generated from measured data, not polished
  marketing numbers.

## 0.10.0 — 2026-10-20

### Added

- **WASM complex-LU symbolic reuse is now shipped**: the committed
  `wasm/dist/sparse_solver.*` artifact is rebuilt from a CI-built prototype
  (GitHub-hosted Ubuntu, `mymindstorm/setup-emsdk@v14` pinned 6.0.12, Eigen 3.4.0) with
  the new C ABI `slu_analyze_c` / `slu_factor_c` / `slu_pattern_*` enabled. AC sweeps
  analyze the CSC pattern once and run only a numeric factorization per frequency;
  `wasm/PINS.json` records the new sizes/sha256 and exports. Same-machine A/B against the
  v0.9.0 baseline: native 5k-node `.ac` engine **121.4 → 82.2 ms (1.48×)**, analyze
  **178.8 → 118.6 ms (1.51×)**; native/meas/contract suites stay green (58 files / 623
  tests) and solved values match previous artifacts (unit + ngspice cross-checks).
  Two real-artifact bugs found and fixed during landing: Eigen `info()` needs
  `m_isInitialized` (first numeric factorize inside analyze) and the caller→Eigen value
  mapping must use the compressed-column global index (not `InnerIterator::index()`,
  which is the row); explicit-zero positions are mapped and a later non-zero triggers a
  safe fallback (`slu_factor_c` returns 5). New workflow `.github/workflows/wasm-prototype.yml`
  + `wasm/build-prototype-ci.sh` builds the artifact on GitHub runners, avoiding the
  668 MB local emsdk SDK download; `wasm/build-symbolic-prototype.ps1` remains for local
  builds.

## 0.9.0 — 2026-10-20

### Added

- **LTspice `.asc` cross-file hierarchy**: a hierarchical block (an `.asy` with no `Prefix`
  attribute, referenced by the same-name `.asc`) is resolved recursively; child `IOPIN` +
  same-coordinate `FLAG` records define the ports and the child netlist is emitted as a
  `.subckt` block plus an `X<InstName>` instance, matching the structure of LTspice
  `-netlist` line by line (`hier_divider`, `hier_nested` fixtures, including nested block
  ordering, child `.param` placement and multi-instance dedup). `SYMATTR SpiceModel
  <file.asc>` on an instance can point to an explicit child file. Port mapping is validated
  both ways; cycles (path stack), depth limit (`maxHierarchyDepth`, default 16), missing
  child sheets, `IOPIN` without a matching `FLAG`, port mismatches and block-name conflicts
  fail closed (HIERARCHY). Child analysis directives are hoisted to the top level; child
  relative `.include/.lib` paths are resolved against the child directory and rewritten
  relative to the top sheet so `materializeAscInput` keeps the netlist self-contained.
  `report.hierarchy` exposes instances/blocks/ports. End-to-end (`-Run -b` direct `.asc` vs
  converted netlist) FLAG metrics match with 0 relative difference; ngspice runs the
  converted hierarchical netlist. No real hierarchical `.asc` samples exist in the installed
  LTspice example set, so the oracle evidence uses purpose-built fixtures (documented in
  `audit/exec/fix-asc-hierarchy.md`). Docs: `docs/architecture.md` §7c,
  `docs/deliverable-design.md` §4, README.
- **TSC legacy `0x83f2` layout**: the static analysis decoder now also recognizes the older
  TRAN record layout (stop at `+12`, tstart at `+4`) that appears in some TINA 7-era files.
  The decoder tries `+14` first (rejecting sub-normal garbage, stop must be ≥1e-15) and falls
  back to `+12`, exposing `legacyLayout: true`; the 921fd9 sample now yields `.TRAN 2N 1U`,
  matching TINA. Both layouts have synthetic regression tests.
- **TSC remaining typeIds**: 10 more oracle samples classify typeIds 89/12/46/60/86/96 as
  symbols TINA does not write into its netlist → skipped with a warning (skip set now 20
  typeIds, 200 files). typeId 36 (`PotMeter` macro), 37 (capacitor with internal model name)
  and 85 (opamp macro without pin records) keep **dedicated fail-closed warnings** after
  analysis: PotMeter `Res` is decoded (50/50/50K match oracle) but `Percent` is constant `10M`
  with no stable field and the 3-pin order cannot be aligned; typeId17 (one 5.4MB file) stays
  unclassified. Files containing an uncovered typeId drop from 21 to 10.
- **MCP cold-start optimization**: `src/mcp/interop.ts` loads the MCP SDK and zod through their
  official CJS builds (single zod instance, less ESM loader work), catalog zod schemas are
  built lazily and cached (`registry.ts`), and `src/mcp/protocol-server.ts` implements the
  five-tool server directly on the SDK `Protocol` class (skipping `McpServer`'s AJV/registration
  overhead). Same-machine A/B: **spawn→initialize 243.5 → 193.4 ms (−20.6 %)**; `tools/list`
  first call 5.5 → 8.4 ms (JSON Schemas now generated on first list), describe/call unchanged;
  5 exposed tools and 16 catalog entries unchanged. MCP tests 34/34, full check green.
  Report `audit/exec/perf-mcp-coldstart.md`; benchmark `bench/profile-mcp-cold.mjs`.
- **WASM complex-LU symbolic-reuse ABI (gated design + patch, artifact unchanged)**: new C ABI
  `slu_analyze_c` / `slu_factor_c` / `slu_pattern_*` (keep the full CSC including explicit zeros so
  positions map 1:1, factorize only writes `valuePtr` and reuses the symbolic pattern), optional
  TS interface `analyzePatternComplex?/factorizeNumericComplex?/supportsSymbolicReuse` wired into
  the native AC fast path with a one-shot fallback to full factorization on any ABI error, and
  a prototype build script `wasm/build-symbolic-prototype.ps1` (writes `wasm/proto/dist`, never
  touches `wasm/dist` or PINS). 5 mock-module unit tests cover the contract, call sequence,
  result equality (≤1e-12), fallback and legacy-artifact compatibility. A native-Eigen proxy of the
  same C++ path gives kernel 1.32× and a projected engine gain of ~1.20–1.25×; the real wasm
  rebuild was **not possible on this machine** (emsdk download blocked), so `wasm/dist`/PINS stay
  at v0.8 and performance is reported as a projection. Report `audit/exec/perf-wasm-lu-spike.md`.

### Fixed

- **Solver-output version robustness**: merged the remote `fix/asc-oracle-version` work (LTspice
  26.0.2.1 emits `-netlist` X rows with different column counts and lower-case `.measure` names).
  `measValues` is case-insensitive and covered by pure-function unit tests (runs in CI without a
  solver); the real-sample AD4000 oracle check now compares semantic tokens (model, parameter,
  FLAG-named nodes in order, oracle must not expand fewer nodes) instead of column positions;
  removed a duplicated test block from the merged change. Verified locally on LTspice 24.1.3
  (asc-import 27 + asc-e2e 14 tests green) and documented the strategy in
  `docs/measurement-playbook.md`.

### Notes

- `.DC` sweep source/enable-bit decoding: an extended probe (tags 0x80..0xff, raw-string
  search, component-index and enable-bit separation over 20+15 oracle samples) found no
  reliable field. Old-version `0x81f2` tails carry the source name for three samples, but
  DC-disabled samples carry it too → conclusion fixed as “decode start/stop only, never emit
  a `.DC` card”, documented in `docs/tsc-static-history.md` §9.
- Full 1482-file static survey: build error 90 / ok 1380 (unchanged), analysis decoded
  1482/1482, skipped-symbol coverage 200 files.

## 0.8.0 — 2026-10-20

### Added

- **`spicehappy models convert`**: productized TINA private-engine model conversion
  (`models` command group, the 20th CLI command). `Y` + `.MODEL COMP / COMP_GR /
  COMP_GR_nINP / AMPLI / AMPLI_GR` devices are rewritten as standard `E`/`G`
  behavioural sources + `R`/`C` equivalents by the bundled offline Python tool
  `tools/tina-private-convert/tina_private_convert.py`; no TINA/Frida process is
  started. Options: `-o/--out <dir>`, `--dialect pspice|ngspice`, `--smpsm
  <TINA_SMPSM.lib>`, `--on-unsupported reject-file|warn`, `--json`, `-c/--config`.
  Output: `<stem>.converted[.ngspice].lib` + report JSON (blocks/converted/rejected/
  warnings/y-devices/inlined). Fail-closed by default; `--on-unsupported warn` exports
  the convertible subset and explicitly lists rejected blocks. Python resolution:
  `config.python` > env `SPICEHAPPY_PYTHON` > PATH. Verified on local TINA 9 SPICELIB:
  `TPS61020_AVG.lib` 8/8 blocks both dialects; `TINA_SMPSM.lib` 16/21 (pspice) / 7/21
  (ngspice) as an explicitly partial library. New suite `tests/models-convert-cli.test.ts`.
- **TSC TRAN full parameters**: static `.TSC` analysis decoder now also reads
  `tstart` (`0x83f2 +6`), `tmax` (`0x8cf2 +176`; `1e10` = unset) and the UIC flag
  (`0x83f2 +3`) and writes `.TRAN step stop [tstart [tmax]] [UIC]`; explicit
  `--analysis` cards still win. 26 TINA-export oracle files: AC 24/24, TRAN full
  parameters 23/24 (one older-version `0x83f2` layout variant stays undecoded with a
  warning). `.DC` still decodes only start/stop (sweep source/enable bit has no stable
  field) so no `.DC` card is emitted (warning retained).
- **TSC remaining typeIds**: 13 additional oracle samples cover types
  47/161/59/43/81/35/52/44 — all TINA instrument/virtual/switch symbols omitted by the
  TINA netlister, now skipped with a warning (skip set 14 typeIds, 190 files).
  Files containing an uncovered typeId drop from 87 to 21 (top: typeId 36 potentiometer
  macro, 6 files). Full 1482-file static survey: build error 90 / ok 1380 (unchanged).
- **LTspice `.asc` import v1.1** (`src/core/import/ltspice-asc.ts`):
  - **Prefix X subcircuit symbols**: `.asy Prefix X` + `SpiceModel`/`Value`/`SpiceLine`/
    `SpiceLine2`/`ModelFile` → `X<InstName> <nodes by SpiceOrder> <model> <params>`
    (instance attributes override the symbol; `ModelFile` → trailing `.lib`; SpiceOrder
    gaps become auto nets, matching LTspice `-netlist`). Unknown symbols, missing or
    duplicate SpiceOrder, and models with no definition source fail closed.
  - **Buses**: `FLAG B[0:7]` / `B[0..7]` mark graphical bus wires; `BUSTAP` connects a
    bus to member wires; member nets keep LTspice's literal `B[i]` names (ngspice
    accepts bracketed node names — verified). Ambiguous bit mappings fail closed.
  - **Multi-page schematics**: multiple `SHEET` records in one `.asc` are flattened with
    per-page coordinate spaces; pages connect only through FLAG net names (matches
    LTspice `-netlist`). Cross-file hierarchy remains fail-closed with a boundary message.
  - Symbol resolution indexes `lib/sym` recursively by basename (e.g. `AD4000` →
    `ADC/AD4000.asy`), matching LTspice lookup.
  - Verified against LTspice `-netlist` line by line (synthetic X/bus/multi-page fixtures
    and the real `Applications/AD4000.asc` X sample) and with `-Run -b` end-to-end runs
    (all compared FLAG-net metrics relative diff 0).

### Fixed

- MCP error payloads now forward machine-readable codes (`AscImportError.code` such as
  `UNKNOWN_SYMBOL`, Node `ENOENT`, …) in addition to `error`/`errorType`/`issues`, so
  agents can branch on the code instead of parsing messages (v0.7 verification P3).
- npm package now ships `tools/tina-private-convert/` (the `models convert` command
  needs it at runtime) — verified by `npm pack --dry-run` (431 files).

## 0.7.0 — 2026-10-20

### Added

- **TSC analysis-attribute decoding**: the static `.TSC` exporter now decodes the trailing
  `0x81f2`/`0x82f2`/`0x83f2` records (DC start/stop, AC start/stop + total points, TRAN
  stop) and writes the corresponding `.AC`/`.TRAN` cards (explicit `--analysis` cards win;
  `--no-analysis-from-tsc` disables). AC DEC points = floor(points / decades); periodic
  waveforms are expanded from the decoded TRAN stop instead of a caller-supplied card.
  Compared against 20 TINA-export oracle files: AC 20/20 and TRAN 19/20 match (one
  different-build layout variant stays undecoded with a warning). Full 1482-file static
  survey: build errors **206 → 90**, ok **1264 → 1380**, periodic-waveform failures
  **116 → 0**; analysis-card decode coverage 1482/1482.
- **TSC typeId mapping**: TINA instrument/virtual symbols (`32/61/64/83/87/88`) are
  recognized and skipped with a warning (matching `tina-export` output) instead of
  reporting "unsupported component"; `typeId 20` is identified as VCVS(E) but stays
  fail-closed because mirrored instances do not yield a reliable pin order
  (`TSC_E_EXPERIMENTAL=1` emits experimental E rows). Files with unsupported typeIds:
  **241 → 87**.
- **MCP catalog schematic tooling**: catalog 14 → **16** entries with `schematic_import`
  (`.asc` → netlist + structured ImportReport) and `tsc_export` (`.tsc` → netlists +
  manifest), reachable through the existing progressive-discovery gateway;
  `tools/list` still exposes **5** tools. `sim_run`'s describe/examples document the
  recommended "import/validate, then simulate" flow.
- **`spicehappy schema [sim-request|sim-result]`**: prints the machine-readable
  draft-2020-12 JSON Schemas for the unified sim contract (with no argument it lists
  the available schemas), so agents can validate requests/results without reading code.

### Changed

- Native AC assembly fast path: the first frequency builds the CSC pattern, then caches
  key→data positions and reuses them; frequency-independent stamps (R, branches, E/G/F/H
  gains, V/I source RHS) are precomputed, so each extra frequency only copies the base
  matrix, writes C/L entries and solves. 5k-node AC engine **199.8 → 115.2 ms (1.73×)**,
  analyze 216.2 → 149.2 ms, end-to-end simulate 222.8 → 161.1 ms; 11 circuits × 61 points
  compared bit-for-bit (5k ladder: 610,244/610,244 samples, max abs diff 0) with a
  first-frequency validation fallback to the original builder.
- MCP tool implementations are loaded lazily by the catalog handlers: registry load
  27.8 → 2.2 ms, spawn→`initialize` **297.4 → 275.6 ms**; `tools/list` unchanged (5 tools,
  ~1.0 ms round-trip).

### Fixed

- CI: pinned `wasm/dist/**` as non-text in `.gitattributes` so the Windows checkout keeps
  the generated glue byte-exact (`sparse_solver.mjs` 11093 B, previously CRLF-converted to
  11095 B and rejected by `wasm/verify-pins.mjs`).
- Server test: the "omitted solvers defaults to all enabled solvers" case now has a
  15 s timeout (real-solver latency under the full 56-file suite), and the MCP `tsc_export`
  regression accepts the new decoded-analysis warning.

## 0.6.1 — 2026-10-20

### Fixed

- CLIs `spicehappy sim <file.asc>` now keeps the schematic import metadata:
  `circuit.importedFrom === "asc"`, the original `.asc` name and the import warnings.
  The CLI used to materialize `.asc` into a temporary `.cir` before calling the core,
  so the core's schematic branch (and its metadata/warnings) never ran; `run` and the
  core/HTTP/MCP `SimRequest` paths were already correct. Regression test added in
  `tests/asc-sim.test.ts` (found by the v0.6.0 independent verification).

## 0.6.0 — 2026-10-20

### Added

- **LTspice `.asc` schematic import v1 (flat schematics)**: `sim/run/compare/sweep` and the
  core/HTTP/MCP `SimRequest` accept `.asc` directly (converted through
  `src/core/import/ltspice-asc.ts`); `SimResult.circuit.importedFrom === "asc"` records the
  conversion. A new `spicehappy schematic <file.asc> -o out.net [--json]` command exposes
  the conversion with a structured manifest. Parses SYMBOL/SYMATTR/WIRE/FLAG/TEXT
  (directives with `!` or `.`), resolves pins from the installed LTspice `lib/sym/*.asy`
  (`PIN` + `SpiceOrder`) with a built-in minimum pin map fallback (R/C/L/V/I/D/LED/NPN/PNP/
  NMOS/PMOS/E/G/F/H/GND), applies the eight orientation transforms (R0/R90/R180/R270/
  M0/M90/M180/M270, fitted at 99.6–100 % pin-hit rate over 5934 corpus instances), names
  nets from FLAGs (ground `0`), and auto-adds `standard.{dio,bjt,mos}` libraries for
  D/LED/Q/M when the schematic declares none. 8/8 orientation, 7/7 struct-matched
  against LTspice `-netlist`; e2e (same `.asc` run directly vs converted netlist,
  headless LTspice) shows identical flagged-net metrics and identical `.meas`
  (`tmp=43.2761805863 dB`, `BW=81931.6687005` for MeasureBW); conversion takes 3–6 ms.
  Fail-closed for unknown symbols, hierarchy (`IOPIN`/`Prefix X`), buses (`[` in FLAG),
  multi-page sheets and (by default) unconnected pins. Details/limits:
  `docs/architecture.md` §7c.
- **Performance baseline suite + low-risk optimizations**: `bench/` measures CLI cold
  start, native RC 1k/5k parse/engine/analyze/simulate layers, external solver process
  floor, native MC / ngspice sweeps and MCP initialize+tools/list (`node bench/run-bench.mjs`,
  JSON + committed `baseline.json`). Optimizations: lazy-loaded CLI command implementations
  (`--version` 307→116 ms, `--help` 311→121 ms), O(n²) node dedup removed and CSC assembly
  reworked + per-circuit AC plan cache for the native engine (5k AC 536→221 ms, 2.42×;
  5k TRAN 99→29 ms, 3.40×). No contract/behaviour change; baseline report:
  `audit/exec/perf-baseline.md`, design notes `docs/architecture.md` §5.7.
- **Deliverable design baseline + agent playbook**: `docs/deliverable-design.md`
  (structured `DesignRequest`/`DesignResult` contract, import pipeline, compatibility
  matrix, performance targets, milestones), `docs/agent-playbook.md` (progressive
  discovery, design checks, cross-validation, sweep/MC, output discipline) and
  `examples/design/` request/result examples.

## 0.5.0 — 2026-10-20

### Added

- **Native `.meas` evaluation**: the bundled engine now evaluates a common tran/ac/dc
  subset — `MAX`/`MIN`/`AVG`/`RMS`/`FINAL`, `WHEN`, `FIND` (`AT=`/`WHEN`), `TRIG`/`TARG`
  with `RISE`/`FALL`/`CROSS`/`LAST`, and `v()`/`i()`/`mag()`/`vdb()`/`vp()` expressions —
  producing the same `SimResult.measurements` entries as the external solvers
  (source `inline-meas`/`external-meas`). AVG/RMS reuse the time-weighted metric
  semantics. Unsupported types/expressions/variables fail closed with an actionable
  error; an event that never happens is a visible warning (measure omitted, never a
  bogus value). Cross-checked against ngspice for `vmax`/`FIND AT`/`vavg`/`t10` and AC
  `f3db`/`gain_dc`; see `docs/native-engine.md` §1.1 and `tests/native-meas.test.ts`.
- **TINA private-model converter (prototype)**: `tools/tina-private-convert/` translates
  TINA-engine-only constructs (`Y` devices with `COMP`/`COMP_GR`/`nINP`/`AMPLI` models)
  into standard PSpice behavioural subcircuits (`E` sources + R/C), inlines the nine
  B-class cross-library dependencies from `TINA_SMPSM.lib`, and offers a `--dialect
  ngspice` mode (IF→ternary, VSWITCH→SW). `TPS61020_AVG.lib` converts completely (8/8
  blocks, ngspice 15/15 checks); `TINA_SMPSM.lib` converts a subset; VCO/CNTN-family
  and the damaged `TPS40055_TRANS` region **fail closed** instead of emitting fake
  models. Scope/limits: `tools/tina-private-convert/README.md` and
  `audit/exec/research-private-model-conversion.md`.

### Fixed

- **TSC PWL (type9) packed point lists**: the static exporter accepted only one
  `time value` pair per record, so records that pack several pairs (or use comma /
  `(time,value)` syntax, or end with an empty record) were rejected as "unsupported
  waveform type 9". All observed variants are now parsed; odd/non-numeric tokens still
  fail closed. Full 1482-file static survey: build errors **319 → 206**, ok **1151 →
  1264**, type-9 errors **117 → 0** (`tests/tsc-pwl.test.ts`, 15 cases).
- **TSC oracle comparator normalization**: `+` continuation lines, numeric forms
  (`1K`/`1000`, `1u`/`1e-6`, `MEG`/`M`) and TINA ammeter V/I forms are normalized before
  comparison; the 11-file sample moves from MATCH 6 / DIFF 3 to MATCH 7 / DIFF 2 (the two
  remaining differences are real geometry defects). Historical comparator kept for
  reproducing old numbers.

## 0.4.1 — 2026-10-20

### Fixed

- CLI `mcp` command description and the README quick-start comment said 4 tools; the
  gateway (`spicehappy`, `search`/`describe`/`call`) is the 5th exposed tool. Documentation
  only — the runtime behaviour is unchanged from 0.4.0.
- `HANDOVER.md` quick-start path now points at the current repository location.
- npm package now ships `scripts/gen-tina-baseline.mjs` and `wasm/PINS.json`, so the
  README `--baseline` workflow and WASM artifact pinning work from an installed package
  (397 files / 11.46 MB tarball; verified by pack + clean install + foreign-cwd smoke).

## 0.4.0 — 2026-10-20

### Added

- **MCP progressive discovery** (`spicehappy mcp`): `tools/list` now exposes 5 tools
  (`sim_run` / `sim_compare` / `sim_sweep` / `inspect` + the `spicehappy` gateway) instead
  of one tool per capability. The gateway implements `action=search` (capability names +
  one-line descriptions, **no schemas**), `action=describe` (full JSON Schema generated from
  the same zod definition used at runtime) and `action=call` (zod-validated execution,
  actionable `issues` on invalid arguments).
- **MCP internal catalog (14 capabilities)**: the previously pending `models_*`
  (`inventory` / `decrypt` / `extract` / `find`), `measure` (post-process existing `.raw`
  files with the same metric layer as `sim_run`, no re-simulation) and `jobs_*`
  (async run / status / wait / cancel / list) are implemented and reachable through the
  gateway. `inspect(kind="models")` reports TINA install dir/source, decrypted dir and the
  configured model dirs.
- **Native `.tran tstart/tmax`** (was parsed but silently ignored):
  - `tstart` filters the output window (`[tstart, tstop]`; integration still runs from 0,
    first sample is the first grid point `>= tstart`); waveform metrics (mean/rms/riseTime)
    therefore cover the window only;
  - `tmax` caps the fixed step (`dt = min(tstep, tmax)`), matching SPICE's maximum
    internal timestep semantics;
  - invalid values (`tstart >= tstop`, `tstart < 0`, `tmax <= 0`) fail closed in
    `parseNativeAnalysis`; docs updated (`docs/native-engine.md`).
  - Example: `.tran 10u 5m 1m 100u` → 401 samples starting at 1 ms, step 10 µs
    (`tests/native-engine.test.ts`).

### Changed

- `spicehappy mcp` handshake reports version 0.3.0 (previously 0.2.0); CLI `--version`
  matches the package version.
- `src/cli/decrypt.ts` split into a pure `decryptModel()` result layer + thin
  `decryptCommand()` CLI wrapper; MCP `models_decrypt` reuses the pure layer (no console or
  `process.exitCode` coupling).

### Fixed

- **HTTP server now uses the shared request-validation layer** (`core/validate/request.ts`)
  on all four POST routes (`/sim`, `/run`, `/compare`, `/compare-raw`):
  - explicitly disabled solvers are an error (previously `/compare` silently filtered
    them out, so "3 solvers requested" could run 2 without any hint);
  - `reference` must be a known solver id **and** one of the compared solvers;
  - `tolerances` are validated field-by-field (finite positive numbers, unknown fields
    rejected) instead of being cast blindly;
  - `native` is only accepted by `/sim` (clear pointer instead of "unknown solver");
  - validation failures return a structured `400 { error, code: "invalid_request",
    details: [{ field, message }] }` with every invalid field at once; malformed JSON →
    `body` detail, >1 MB body → `413`, unknown route → `404`, unexpected errors → `500`.
  - `startServer()` / `RunningServer` exported for in-process tests (port `0` = ephemeral);
    `tests/server.test.ts` covers the contract (32 cases).
  - v0.3.0 has no `/sweep` HTTP route; this change does not add one (sweep stays CLI/MCP).
- **Decrypt `--baseline`** (both `decrypt` and `tina-decrypt`): optional trusted-plaintext
  baseline (`{model:{bytes,sha256}}`, generated by `scripts/gen-tina-baseline.mjs`). For
  models listed in the baseline the produced plaintext is hard-checked by byte length and
  SHA-256, so local block corruption/truncation that the structural `--check` cannot see is
  reported as a failure; unlisted models keep the existing strong signals (plaintext
  libraries are not false-flagged).
- **Reproducible WASM build pins**: `wasm/PINS.json` records the emsdk version, Eigen
  version/commit, compile flags and both artifact sizes+SHA-256; `wasm/build.ps1` verifies
  the toolchain, checks out/validates Eigen and validates the produced artifacts, and
  `wasm/verify-pins.mjs` is the CI entry point. (`-VerifyOnly` validates the committed
  artifacts without a local emsdk.)
- **HSPICE routing**: `sim -s hspice` detects HSPICE-dialect netlists and routes them to
  bundled ngspice with a compatibility pre-pass (`.OPTION`→`.OPTIONS`, drop
  `.PROBE`/`.WIDTH`, `$` comments → `*`); results carry `solver: "ngspice"` +
  `routedFrom: "hspice"`. Unsupported HSPICE constructs (`.ALTER`, `.PROT`, `.TRAN SWEEP`,
  AGAUSS, …) fail closed instead of being silently mis-simulated.

### Known limits

- MCP `measure` returns a fixed metric set (per-request `MeasurementSpec` layer is not implemented yet).
- MCP `jobs` is an in-process task table: not persisted across server restarts, and
  `jobs_list` omits inline results by design.
- `models_find` performs a bounded scan (600 files by default); PSpice/LTspice encrypted
  files are reported as skipped because they need the `spice-crypt` checkout.
- `--check` proves structural/textual integrity, not byte-exact decryption; `--baseline`
  gives byte-exact checking for models the user has a trusted reference for. The TINA 9
  `TPS40055_TRANS.LIB` file-body exception stays behind `--allow-known`.
- HSPICE routing covers the detectable subset only; routed netlists are ngspice-compatible
  translations, and the original HSPICE-specific options are not emulated.
- WASM pins validate the committed artifacts; a real rebuild with emsdk is still a local
  (unverified on this machine) step.

## 0.3.0 — 2026-10-20

### Added

- **TSC pure-static export** (`spicehappy tsc-export`) merged from `feat/tsc-static` (beta):
  `.TSC` record reader, netlist builder, model resolver, per-analysis export + manifest.
  Unsupported inputs are fail-closed (legacy TINA 6/7 zero-component layouts and missing
  external models exit non-zero; `--allow-missing-models` is an explicit opt-in).
  Coverage/limits: `docs/tsc-static-design.md`, `docs/tsc-static-plan.md`.
- **spice-crypt PSpice line-block fix**: `_split_block` now handles the f=61/62/63/64
  block boundaries (final blocks without a `$+` marker, sentinel starting at byte 62,
  content filling bytes 62–63) — previously lines were glued/truncated. 14 new boundary
  tests (`spice-crypt/tests/test_pspice_split_block.py`).
- **tina-decrypt worker structure gate**: extracted candidates must contain a `.SUBCKT`
  block (with `.ENDS` balance) before being accepted, preventing 8 KB binary captures
  from being emitted as "decrypted" libraries.
- **TINA install path portability**: env (`SPICEHAPPY_TINA` / `SPICEHAPPY_TINA_DIR`) and
  multi-drive known paths (C:/D:); `doctor` and `tina-decrypt` now find non-C: installs.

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

### Known limits

- TSC static export remains beta (16 MATCH / 271 DIFF on the 389-file oracle baseline);
  unsupported records/layouts fail closed.
- MCP `models` / `measure` / `jobs` tools are still pending (4/7 implemented).
- `--check` proves structural/textual integrity, not byte-exact decryption; the TINA 9
  `TPS40055_TRANS.LIB` file-body exception stays behind `--allow-known`.
- Native engine: no `.meas` evaluation, no nonlinear AC, no subcircuits/`.include`,
  fixed-step transient; `.tran tstart` is still ignored.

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











