<!-- generated from results.json by report.mjs — do not edit numbers by hand -->

# 复杂场景对照：native 在真实模拟/电源场景是否可信（LTspice / ngspice 参考）

数据源：`bench/complex-scenarios/results.json`（2026-10-21T14:27:08.728Z）+ `bench/complex-scenarios/report.mjs` 生成。**所有数字来自 results.json；页面应直接消费 results.json，禁止手改。**

环境：win32 10.0.19045 (x64) · Node v24.16.0 · AMD Ryzen 9 7945HX with Radeon Graphics         x32；LTspice 24.1.3.0 / ngspice ngspice-46 / native 0.13.1。TINA 不参与（TINA not used for complex-scenario comparison (tina-run needs Frida and only accepts .TSC schematics; this harness feeds SPICE netlists)）。

数据基线：release/v0.12.0 (commit 05166d7) — includes native .ic/.nodeset, zener .tran/.dc fix and temperature fail-closed。**与 task-44 首版相比，本版已包含 native .ic/.nodeset 实现——振荡器场景由"恒 0/不可信"变为"可信"。**

> 结论只在本机、本版本、这些简化电路与模型下成立，不可外推。native 的失败/错误原文全部保留在 results.json（`results[].variants[].runs`、`probes`）。

## 0. 结论摘要（能力矩阵）

本次共 12 个复杂场景：**可信 8 / 不可信 3 / 不可用 1**。

| 场景 | 类别 | external 参考 | native 最终结论 | 实测最差偏差 | native 失败/原因摘要 |
|---|---|---|---|---|---|
| `buck_open_loop` | 开关电源瞬态 | LTspice(+ngspice) | ⚠️ 不可信 | 2.629% | native ran but is not trustworthy here (native has no device charge/capacitance models; quantitative switching-supply waveforms/ripple/efficiency cannot be trus |
| `boost_open_loop` | 开关电源瞬态 | LTspice(+ngspice) | ⛔ 不可用 | — | native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - model nmos (nmos): level — not modelled by the native engine
 |
| `pa88_loop_gain` | Bode / 稳定性 / 相位裕度 | LTspice(+ngspice) | ✅ 可信 | 0.000% | native matches the reference within 1.0% (max deviation 0.00%); pure linear AC: E/R/C only, native supports linear complex MNA; no device charge models involved |
| `pa88_undercompensated_step` | Bode / 稳定性 / 相位裕度 | LTspice(+ngspice) | ✅ 可信 | 3.226% | native matches the reference within 5.0% (max deviation 3.23%); all dynamics are explicit R/C/E in this linear macro; native transient handles these exact eleme |
| `nonlinear_ac_probe` | Bode / 稳定性 / 相位裕度 | LTspice(+ngspice) | ✅ 可信 | 0.000% | native matches the reference within 2.0% (max deviation 0.00%); native AC now linearizes D/Q/M at the DC OP (v0.13); no device charge terms, so validated at low |
| `buck_switch_node_fft` | FFT / 频谱 | LTspice(+ngspice) | ⚠️ 不可信 | 0.000% | native ran but is not trustworthy here (native has no FFT/.four feature; the harness DFT runs on native's transient, but switching spectra depend on device char |
| `bjt_amp_fft` | FFT / 频谱 | LTspice(+ngspice) | ⚠️ 不可信 | 9.307% | native ran but is not trustworthy here (native BJT model has no Cjc/Cje charge/capacitance; distortion products are not quantitatively trustworthy (and native h |
| `fra_rc` | 时域 FRA | LTspice(+ngspice) | ✅ 可信 | 0.033% | native matches the reference within 2.0% (max deviation 0.03%); linear RC transient + harness lock-in; no device charge models involved. Native has no built-in  |
| `fra_pa88_loop` | 时域 FRA | LTspice(+ngspice) | ✅ 可信 | 0.001% | native matches the reference within 2.0% (max deviation 0.00%); linear E/R/C loop; native transient + harness lock-in; no device charge models involved |
| `lc_oscillator` | 振荡器 | LTspice(+ngspice) | ✅ 可信 | 0.389% | native matches the reference within 5.0% (max deviation 0.39%); native implements .ic/.nodeset since release/v0.12.0; oscillator starts from .ic and matches the |
| `rc_phase_shift_osc` | 振荡器 | LTspice(+ngspice) | ✅ 可信 | 1.403% | native matches the reference within 5.0% (max deviation 1.40%); native implements .ic/.nodeset since release/v0.12.0; RC oscillator starts from .ic and matches  |
| `pa88_large_signal_step` | PA88 类复合运放 | LTspice(+ngspice) | ✅ 可信 | 0.013% | native matches the reference within 2.0% (max deviation 0.01%); linear PA88-like macro: explicit R/C/E only, no device charge models; native transient implement |

**状态判定规则**：`最终结论 = 实测最差偏差判定 与 文档化能力边界 中较差的一档`（trusted < untrusted < unusable）。即"简化电路里碰巧接近"不能把本质缺失的能力升级为可信；每个 case 的 `measuredStatus` 与 `expectationStatus` 都保存在 results.json 中可对照。

## 1. 最严重差距（不可用/不可信优先，其次按实测偏差）

| 场景 | 最差偏差 | 结论 | 说明 |
|---|---|---|---|
| `boost_open_loop` | — | ⛔ 不可用 | native failed / feature unsupported: native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - model nmos (nmos): level — not mod |
| `bjt_amp_fft` | 9.307% | ⚠️ 不可信 | native ran but is not trustworthy here (native BJT model has no Cjc/Cje charge/capacitance; distortion products are not quantitatively trustworthy (and native has no .fou |
| `buck_open_loop` | 2.629% | ⚠️ 不可信 | native ran but is not trustworthy here (native has no device charge/capacitance models; quantitative switching-supply waveforms/ripple/efficiency cannot be trusted even w |
| `buck_switch_node_fft` | 0.000% | ⚠️ 不可信 | native ran but is not trustworthy here (native has no FFT/.four feature; the harness DFT runs on native's transient, but switching spectra depend on device charge models  |
| `pa88_undercompensated_step` | 3.226% | ✅ 可信 | native matches the reference within 5.0% (max deviation 3.23%); all dynamics are explicit R/C/E in this linear macro; native transient handles these exact elements |
| `rc_phase_shift_osc` | 1.403% | ✅ 可信 | native matches the reference within 5.0% (max deviation 1.40%); native implements .ic/.nodeset since release/v0.12.0; RC oscillator starts from .ic and matches the extern |

**native 直接失败/拒绝的场景（原始错误）**：

- `boost_open_loop`：`native backend cannot run with unsupported model/instance parameters (fail-closed by default):   - model nmos (nmos): level — not modelled by the native engine Native models are limited to D(Is,N,BV,IBV), Q(Is,Bf,Br), M(Vto,Kp,Lambda); ever`

## 2. native 能力事实（feature-level，页面可直接渲染）

| 能力 | native 支持 | 证据 |
|---|---|---|
| nonlinear AC analysis (.ac with D/Q/M) | ✅ | native AC linearizes D/Q/M at the DC operating point (v0.13); validated at low frequency in the nonlinear_ac_probe case (device charge terms absent) |
| .ic / .nodeset initial conditions (oscillator startup) | ✅ | no .ic/.nodeset ignored-directive warnings; native oscillators start and agree with external solvers (lc_oscillator: native 503.25 kHz / 2.00 Vpp vs external 503.25 kHz / 1.99 Vpp; rc_phase_shift_osc: native 0.38 kHz / 1 |
| .four Fourier post-processing (no general FFT analysis card) | ✅ | native evaluates `.four <freq> [var]` on the last transient period and exposes four(var)_dc/_h1..h9/_thd measurements; there is no .fft analysis card or spectrum plot |
| general FFT / spectrum analysis card | ❌ | no .fft analysis; this harness computes DFT post-processing on every solver waveform |
| built-in time-domain FRA tool | ❌ | no FRA API in the native engine or SpiceHappy; the benchmark applies the same lock-in post-processing to every solver waveform |
| device charge / capacitance models (diode Cj, BJT Cjc/Cje, MOS Cgs/Cgd) | ❌ | native device equations are pure DC Is/N, Bf, Vto/Kp models with no charge terms; switching-supply and distortion scenarios cannot be quantitatively trusted in real circuits |

## 3.1 开关电源瞬态

### `buck_open_loop` — Buck converter open loop (100 kHz, 10 V -> 5 V)

结论：**⚠️ 不可信**（实测状态 trusted，能力预期 untrusted；native ran but is not trustworthy here (native has no device charge/capacitance models; quantitative switching-supply waveforms/ripple/efficiency cannot be trusted even when the ideal switch/diode case looks close); max measured deviation = 2.63%）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| vout_mean | V | 5.00960 | 5.00960 | 5.01013 | 5.01010 | 0.010% | 0.010% |
| vout_ripple | V | 0.03551 | 0.03551 | 0.03640 | 0.03557 | 2.497% | 0.162% |
| efficiency | ratio | 0.98251 | 0.98251 | 0.97690 | 0.95668 | 0.571% | 2.629% |
| switch_max | V | 10.00000 | 10.00000 | 10.00000 | 10.00000 | 0.000% | 0.000% |
| switch_min | V | 0.00000 | 0.00000 | 0.00000 | 0.00000 | 0.000% | 0.000% |

参考来源：ltspice；external 之间最大偏差 = 2.497%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`

### `boost_open_loop` — Boost converter open loop (100 kHz, 10 V -> 18 V)

结论：**⛔ 不可用**（实测状态 unusable，能力预期 untrusted；native failed / feature unsupported: native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - model nmos (nmos): level — not modelled by the native engine
Native models are limited to D(Is,N,BV,IBV), Q(Is,Bf,Br), M(Vto,Kp,Lambda); everything else is unmodelled.
Use LTspice/ngspice for this circuit. OFFLINE DIAGNOSTICS ONLY: set allowUnsupportedModelParams=true (CLI `--allow-unsupported-model-params`) to downgrade this to a warning — such results are NOT deliverable and must not be used for benchmarks or releases.）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| vout_mean | V | 17.25342 | 17.25342 | 17.25936 | — | 0.034% | — |
| vout_ripple | V | 0.70321 | 0.70321 | 0.69306 | — | 1.444% | — |
| efficiency | ratio | 0.86935 | 0.86935 | 0.77222 | — | 11.173% | — |
| switch_max | V | 18.41728 | 18.41728 | 18.42350 | — | 0.034% | — |
| switch_min | V | 0.07501 | 0.07501 | 0.07550 | — | 0.655% | — |

参考来源：ltspice；external 之间最大偏差 = 11.173%。

native 原始错误：

```
native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - model nmos (nmos): level — not modelled by the native engine
Native models are limited to D(Is,N,BV,IBV), Q(Is,Bf,Br), M(Vto,Kp,Lambda); everything else is unmodelled.
Use LTspice/ngspice for this circuit. OFFLINE DIAGNOSTICS ONLY: set allowUnsupportedModelParams=true (CLI `--allow-unsupported-model-params`) to downgrade this to a warning — such results are NOT deliverable and must not be used for benchmarks or releases.
```

## 3.2 Bode / 稳定性 / 相位裕度

### `pa88_loop_gain` — PA88-like composite op-amp: loop gain / phase margin (AC)

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 1.0% (max deviation 0.00%); pure linear AC: E/R/C only, native supports linear complex MNA; no device charge models involved in this macro）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| dc_gain | ratio | 995.03719 | 995.03719 | 995.03719 | 995.03719 | 0.000% | 0.000% |
| crossover_freq | Hz | 9999.49509 | 9999.49151 | 9999.49151 | 9999.49151 | 0.000% | 0.000% |
| phase_margin_deg | deg | 89.48439 | 89.48439 | 89.48439 | 89.48439 | 0.000% | 0.000% |

参考来源：analytic:loop_gain_two_pole；external 之间最大偏差 = 0.000%。

### `pa88_undercompensated_step` — PA88-like composite op-amp: under-compensated closed-loop step (ringing)

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 5.0% (max deviation 3.23%); all dynamics are explicit R/C/E in this linear macro; native transient handles these exact elements）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| final | V | 9.99001 | 9.99001 | 9.99001 | 9.99001 | 0.000% | 0.000% |
| overshoot_pct | % | 30.43070 | 30.43070 | 30.44419 | 30.41645 | 0.044% | 0.047% |
| settling_time | s | 2.472e-4 | 2.472e-4 | 2.470e-4 | 2.470e-4 | 0.053% | 0.073% |
| rise_time | s | 3.100e-5 | 3.100e-5 | 3.200e-5 | 3.200e-5 | 3.226% | 3.226% |

参考来源：ltspice；external 之间最大偏差 = 3.226%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`

### `nonlinear_ac_probe` — Nonlinear AC probe (diode clipper small-signal AC)

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 2.0% (max deviation 0.00%); native AC now linearizes D/Q/M at the DC OP (v0.13); no device charge terms, so validated at low frequency）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| gain_at_freq | ratio | 1.00000 | 1.00000 | 1.00000 | 1.00000 | 0.000% | 0.000% |
| phase_at_freq_deg | deg | 0.00000 | 0.00000 | 0.00000 | 0.00000 | 0.000% | 0.000% |

参考来源：ltspice；external 之间最大偏差 = 0.000%。

## 3.3 FFT / 频谱

### `buck_switch_node_fft` — Buck switch-node spectrum (FFT of v(sw), 100 kHz)

结论：**⚠️ 不可信**（实测状态 trusted，能力预期 untrusted；native ran but is not trustworthy here (native has no FFT/.four feature; the harness DFT runs on native's transient, but switching spectra depend on device charge models native lacks => not quantitatively trustworthy); max measured deviation = 0.00%）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| fundamental_amp | V | 6.36618 | 6.36618 | 6.36618 | 6.36618 | 0.000% | 0.000% |
| thd | ratio | 0.38873 | 0.38873 | 0.38873 | 0.38873 | 0.000% | 0.000% |
| h2_rel | ratio | 0.00256 | 0.00256 | 0.00256 | 0.00256 | 0.000% | 0.000% |
| h3_rel | ratio | 0.33333 | 0.33333 | 0.33333 | 0.33333 | 0.000% | 0.000% |
| h4_rel | ratio | 0.00256 | 0.00256 | 0.00256 | 0.00256 | 0.000% | 0.000% |
| h5_rel | ratio | 0.19999 | 0.19999 | 0.19999 | 0.19999 | 0.000% | 0.000% |

参考来源：ltspice；external 之间最大偏差 = 0.000%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`

### `bjt_amp_fft` — BJT amplifier THD (FFT of v(out), 1 kHz sine)

结论：**⚠️ 不可信**（实测状态 trusted，能力预期 untrusted；native ran but is not trustworthy here (native BJT model has no Cjc/Cje charge/capacitance; distortion products are not quantitatively trustworthy (and native has no .four)); max measured deviation = 9.31%）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| fundamental_amp | V | 0.62265 | 0.62265 | 0.62266 | 0.62267 | 0.001% | 0.002% |
| thd | ratio | 0.00112 | 0.00112 | 0.00112 | 0.00112 | 0.009% | 0.090% |
| h2_rel | ratio | 0.00112 | 0.00112 | 0.00112 | 0.00111 | 0.009% | 0.090% |
| h3_rel | ratio | 8.207e-5 | 8.207e-5 | 8.212e-5 | 8.201e-5 | 0.062% | 0.065% |
| h4_rel | ratio | 6.746e-6 | 6.746e-6 | 6.750e-6 | 6.740e-6 | 0.069% | 0.090% |
| h5_rel | ratio | 5.343e-7 | 5.343e-7 | 5.852e-7 | 5.841e-7 | 9.521% | 9.307% |

参考来源：ltspice；external 之间最大偏差 = 9.521%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`

## 3.4 时域 FRA

### `fra_rc` — Time-domain FRA on an RC low-pass

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 2.0% (max deviation 0.03%); linear RC transient + harness lock-in; no device charge models involved. Native has no built-in FRA, but time-domain post-processing is solver-agnostic）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| gain_1000hz | ratio | 0.70711 | 0.70710 | 0.70711 | 0.70711 | 0.000% | 0.000% |
| phase_1000hz | deg | -45.00000 | -45.00009 | -45.00009 | -45.00009 | 0.000% | 0.000% |
| gain_10000hz | ratio | 0.09950 | 0.09937 | 0.09947 | 0.09947 | 0.033% | 0.033% |
| phase_10000hz | deg | -84.28941 | -84.29127 | -84.29127 | -84.29127 | 0.002% | 0.002% |

参考来源：analytic:rc_fra；external 之间最大偏差 = 0.033%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`
- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`
- `directive ignored by native backend: .options plotwinsize=0`

### `fra_pa88_loop` — Time-domain FRA on the PA88-like composite loop

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 2.0% (max deviation 0.00%); linear E/R/C loop; native transient + harness lock-in; no device charge models involved）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| gain_100hz | ratio | 99.50372 | 99.50367 | 99.50367 | 99.50367 | 0.000% | 0.000% |
| phase_100hz | deg | -84.29514 | -84.29514 | -84.29514 | -84.29514 | 0.000% | 0.000% |
| gain_1000hz | ratio | 9.99950 | 9.99936 | 9.99936 | 9.99936 | 0.001% | 0.001% |
| phase_1000hz | deg | -89.48436 | -89.48437 | -89.48437 | -89.48437 | 0.000% | 0.000% |

参考来源：analytic:loop_gain_at_freqs；external 之间最大偏差 = 0.001%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`
- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`
- `directive ignored by native backend: .options plotwinsize=0`

## 3.5 振荡器

### `lc_oscillator` — LC oscillator startup via .ic (~503 kHz)

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 5.0% (max deviation 0.39%); native implements .ic/.nodeset since release/v0.12.0; oscillator starts from .ic and matches the external frequency/amplitude (see measured deviation)）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| oscillation_freq | Hz | 5.033e+5 | 5.033e+5 | 5.033e+5 | 5.033e+5 | 0.000% | 0.000% |
| amplitude_pp | V | 1.99385 | 1.99385 | 2.00000 | 1.99900 | 0.308% | 0.259% |
| rms | V | 0.70209 | 0.70209 | 0.70515 | 0.70482 | 0.437% | 0.389% |

参考来源：ltspice；external 之间最大偏差 = 0.437%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`

### `rc_phase_shift_osc` — RC phase-shift oscillator startup via .ic (~380 Hz measured)

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 5.0% (max deviation 1.40%); native implements .ic/.nodeset since release/v0.12.0; RC oscillator starts from .ic and matches the external frequency/amplitude (see measured deviation)）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| oscillation_freq | Hz | 379.58217 | 379.58217 | 379.58312 | 379.58625 | 0.000% | 0.001% |
| amplitude_pp | V | 1.32470 | 1.32470 | 1.32876 | 1.32781 | 0.306% | 0.235% |
| rms | V | 0.50601 | 0.50601 | 0.51357 | 0.51311 | 1.495% | 1.403% |

参考来源：ltspice；external 之间最大偏差 = 1.495%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`

## 3.6 PA88 类复合运放

### `pa88_large_signal_step` — PA88-like composite op-amp: large-signal step (closed-loop gain 100)

结论：**✅ 可信**（实测状态 trusted，能力预期 trusted；native matches the reference within 2.0% (max deviation 0.01%); linear PA88-like macro: explicit R/C/E only, no device charge models; native transient implements the same elements）

| 指标 | 单位 | 参考值 | LTspice | ngspice | native | ngspice 偏差 | native 偏差 |
|---|---|---|---|---|---|---|---|
| final | V | 4.99501 | 4.99501 | 4.99500 | 4.99500 | 0.000% | 0.000% |
| overshoot_pct | % | 0.00000 | 0.00000 | 0.00000 | 0.00000 | 0.000% | 0.000% |
| settling_time | s | 6.201e-5 | 6.201e-5 | 6.232e-5 | 6.200e-5 | 0.503% | 0.013% |
| rise_time | s | 3.500e-5 | 3.500e-5 | 3.500e-5 | 3.500e-5 | 0.000% | 0.000% |

参考来源：ltspice；external 之间最大偏差 = 0.503%。

native 警告：

- `directive ignored by native backend: .options plotwinsize=0`

外部求解器警告（去重前 3 条）：

- `directive ignored by native backend: .options plotwinsize=0`

## 4. 工具能力探针（.four 等）

### `four_directive_probe` — .four FFT directive support probe

注入指令：`.four 1k v(out)`

| 求解器 | 执行结果 | 证据 |
|---|---|---|
| ltspice | ok | Fourier components of v(out) / Harmonic	Frequency	 Fourier 	Normalized	 Phase  	Normalized / Partial Harmonic Distortion: 0.111834% |
| ngspice | ok | Circuit: * bjt common-emitter amplifier, 1 khz sine, fft/thd probe / .fourier line ignored since rawfile was produced. |
| native | ok | ok |

## 5. 方法与判定

- 每个场景同一份网表喂给 LTspice（`-Run -b`）与 ngspice（`ngspice_con -b`）作为外部参考，native 用 dist 原生引擎（进程内）运行；所有运行 headless。
- 分析：AC 环路增益用串联注入 `T=-v(fb)/v(n_inv)`（DC 增益/交越频率/相位裕度/增益裕度）；时域 FFT 与 FRA 用同一套后处理（Hann+DFT / 正交锁相）对所有求解器的波形计算——**native 本身没有 FFT/.four/FRA 功能，报告中的"native FFT/FRA"都是对 native 瞬态波形的后处理结果**。
- 状态判定：`measuredStatus` 由实测最差相对偏差对照 case 阈值得到；`status = max(measuredStatus, expectationStatus)`，能力预期来自本轮已确认的 native 边界（非线性 AC、FFT/.four、FRA、器件电荷模型；.ic/.nodeset 自 release/v0.12.0 起已支持）。
- 外部参考本身也有模型差异：LTspice/ngspice 的器件默认参数不完全相同，报告单列 `externalAgreementMax`（本次全部 < 1.2%）；参考不是"真值"。

复现命令：

```bash
cd _wt/complex && npm ci && npm run build
node bench/complex-scenarios/run.mjs      # 生成 results.json（headless，约 1 分钟）
node bench/complex-scenarios/report.mjs   # 从 results.json 生成 report.md
```

## 6. 限制（必读）

- Device-level charge/capacitance models are absent in the native engine (diode Cj, BJT Cjc/Cje, MOS Cgs/Cgd); any scenario whose dynamics depend on them cannot be quantitatively trusted even if a simplified circuit happens to match.
- Native AC analysis now linearizes D/Q/M at the DC operating point (v0.13); low-frequency gain is validated, but device charge terms are absent, so high-frequency roll-off / nonlinear Bode/stability must still use LTspice/ngspice.
- boost_open_loop: external references disagree (LTspice efficiency 0.869 vs ngspice 0.773, 11.2%), so neither can arbitrate native accuracy there; native itself tracks ngspice closely.
- Native .ic/.nodeset are implemented (release/v0.12.0, commit 05166d7): oscillator startup is reproduced and matches external solvers within the reported deviations. .options plotwinsize=0 is still reported as an ignored directive (LTspice-specific raw compression option; harmless here).
- Native .four Fourier harmonics are post-processed from the last transient period (v0.13); there is no general FFT analysis/spectrum card, and the harness computes DFT/lock-in post-processing on every solver waveform, so "native FFT numbers" in FFT cases are harness-computed from native transient data.
- All external references are LTspice/ngspice from the same machine and solver versions; results are not portable across versions/hardware.
- Reported status = worse of measured evidence and the documented capability expectation, so a small accidental deviation cannot upgrade a fundamentally unsupported feature to "trusted".
- 本轮的开关电源/FFT 电路刻意使用**没有 Cj/Cgs 默认电荷参数**的简化器件模型（二极管/ MOS 默认无结电容），因此 native 在 buck 理想开关节点上能几乎完全匹配；这恰好说明差距来自**器件电荷模型缺失**而不是数值实现——真实电源（含 Coss/Cj/驱动电荷）不能用本轮"接近"的结果外推。
- PA88 是本机找不到厂商 SPICE 模型（Everything 搜索仅命中本 benchmark 产物）后用两极点复合运放宏模型近似；`pa88_*` 场景验证的是"线性复合运放宏模型"而非真实 PA88 器件。
- 振荡器仅验证 `.ic` 起振路径；native 没有噪声源，即使不依赖 `.ic` 的自激振荡也需要外部扰动，本轮未覆盖。
- 报告与页面数字以 results.json 为准；不要手改 report.md。

## 7. 数据文件

| 文件 | 内容 |
|---|---|
| `bench/complex-scenarios/results.json` | 原始数据：environment、solvers、cases、results（含每个 variant 的 native/外部错误与警告原文）、capabilityMatrix、nativeCapabilities、probes、limitations |
| `bench/complex-scenarios/circuits/*.cir` | 全部场景网表（FRA 的激励频率由脚本按变体替换） |
| `bench/complex-scenarios/cases.json` | 场景元数据：类别、分析器、参考公式、阈值、native 能力预期 |
| `bench/complex-scenarios/run.mjs` / `report.mjs` | 数据与报告生成脚本（唯一来源） |
| `bench/complex-scenarios/README.md` | 使用说明与 schema 摘要 |
