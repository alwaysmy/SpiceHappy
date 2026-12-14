<!-- generated from results.json by report.mjs — do not edit numbers by hand -->

# SpiceHappy 求解器量化对比（LTspice / ngspice / native / TINA）

数据源：`bench/solver-comparison/results.json`（原始样本，2026-10-21T14:24:25.596Z）+ `bench/solver-comparison/report.mjs` 生成。**页面/报告中的所有数字都来自 results.json，禁止手改。**

## 0. 结论摘要

| 求解器 | 可用 | 版本 | 准确度（中位相对误差） | 准确度（最大相对误差） | 共同成功中位耗时（电路数） | 收敛成功 | 警告 | 可重复性（最大相对差） |
|---|---|---|---|---|---|---|---|---|
| LTspice | ✅ | 24.1.3.0 | 0.00% | 0.02% | 563.4 ms（13） | 15/15 | 5 | 0.0000 |
| ngspice | ✅ | ngspice-46 | 0.00% | 2.50% | 69.9 ms（13） | 15/15 | 0 | 0.0000 |
| native | ✅ | 0.13.1 | 0.00% | 0.58% | 8.4 ms（13） | 13/15 | 30 | 0.0000 |
| TINA | ❌ | 9.0.0.0 | — | — | — | — | 0 | — |

环境：win32 10.0.19045 (x64) · Node v24.16.0 · AMD Ryzen 9 7945HX with Radeon Graphics         x32。同一台机器；外部求解器含启动与 raw 解析，native 在进程内。摘要只对所有参测引擎都完成全部尝试的共同电路计算。
入库数据为历史快照：旧 native 主计时通常复用预解析网表；不可当作当前版本 CLI 端到端计时。

> 本报告结论**只在本机、本版本（LTspice 24.1.3.0 / ngspice ngspice-46 / SpiceHappy 0.13.1）**成立，不可外推到其他硬件/版本。

## 1. 负面 / 不占优结论（必须如实呈现）

- **LTspice 收敛警告**：`mos_diffpair`(5)。
- **ngspice 最大准确度偏差**：`buck_converter.v_out_ripple` 相对误差 2.50%（测得 0.0364，参考 0.0355）。
- **native 收敛失败**：`mos_inverter/tran`、`mos_diffpair/op`（共 2 个电路×分析失败，失败样本保留在 results.json 的 convergence/rawRuns 中）。
- **native 收敛警告**：`rc_step`(5)、`rl_step`(5)、`diode_rectifier`(5)、`diode_clipper`(5)、`bjt_switch`(5)、`buck_converter`(5)。
- **native 端到端比 ngspice 慢的电路**：`buck_converter`（native 539.0 ms vs ngspice 143.7 ms）。
- **TINA 不参与对比**：tina-run only batch-executes .TSC TINA schematics; this benchmark feeds plain SPICE .cir netlists, which are not accepted as tina-run input。所有 TINA 值为 null，未伪造。

## 2. 逐电路结果

准确度 = 相对参考值的误差（解析解或 LTspice 交叉参考；见 §3）。耗时 = 成功样本的中位数；失败不计时，样本覆盖见末列。

| 电路 | 类别 | 分析 | 参考 | LTspice 误差(最大) | ngspice 误差(最大) | native 误差(最大) | LTspice ms | ngspice ms | native ms | 收敛 LT/NG/NA |
|---|---|---|---|---|---|---|---|---|---|---|
| `rc_lowpass` | linear | ac | analytic | 0.00% | 0.00% | 0.00% | 570.9 | 57.7 | 0.8 | ok/ok/ok |
| `rc_step` | linear | tran | analytic | 0.00% | 0.00% | 0.00% | 605.5 | 84.3 | 8.5 | ok/ok/ok |
| `rl_step` | linear | tran | analytic | 0.02% | 0.00% | 0.00% | 721.4 | 90.4 | 9.3 | ok/ok/ok |
| `rlc_bandpass` | linear | ac | analytic | 0.01% | 0.00% | 0.00% | 1469.3 | 71.0 | 5.2 | ok/ok/ok |
| `divider_op` | linear | op | analytic | 0.00% | 0.00% | 0.00% | 538.2 | 55.2 | 0.0 | ok/ok/ok |
| `opamp_inverting` | opamp | ac | analytic | 0.00% | 0.00% | 0.00% | 548.9 | 54.8 | 0.2 | ok/ok/ok |
| `sallen_key` | opamp | ac | analytic | 0.00% | 0.00% | 0.00% | 555.8 | 78.3 | 8.4 | ok/ok/ok |
| `diode_rectifier` | nonlinear | tran | cross | 0.00% | 0.33% | 0.58% | 554.5 | 65.5 | 13.6 | ok/ok/ok |
| `diode_clipper` | nonlinear | tran | cross | 0.00% | 0.33% | 0.58% | 563.4 | 69.9 | 20.1 | ok/ok/ok |
| `bjt_ce` | nonlinear | op | cross | 0.00% | 0.00% | 0.02% | 553.8 | 55.5 | 0.3 | ok/ok/ok |
| `bjt_switch` | switching | tran | cross | 0.00% | 0.01% | 0.05% | 993.2 | 881.2 | 579.2 | ok/ok/ok |
| `mos_inverter` | nonlinear | tran | cross | 0.00% | 0.00% | — | 597.8 | 126.7 | — | ok/ok/FAIL 0/5 |
| `mos_diffpair` | nonlinear | op | cross | 0.00% | 0.00% | — | 551.1 | 55.4 | — | ok/ok/FAIL 0/5 |
| `zener_clamp` | nonlinear | op | cross | 0.00% | 0.00% | 0.00% | 546.8 | 56.5 | 0.1 | ok/ok/ok |
| `buck_converter` | switching | tran | cross | 0.00% | 2.50% | 0.16% | 616.2 | 143.7 | 539.0 | ok/ok/ok |

## 3. 参考值与逐指标误差

线性/运放电路用解析参考（method=analytic）；非线性/开关电路用 LTspice 作为交叉参考（method=cross，LTspice 自身误差记为 0）。`参考`列即 referenceValue。

| 电路 | 指标 | 方法 | 参考值 | LTspice | ngspice | native | relErr LT | relErr NG | relErr native |
|---|---|---|---|---|---|---|---|---|---|
| `rc_lowpass` | gain_100hz | analytic | 0.9950 | 0.9950 | 0.9950 | 0.9950 | 0.00% | 0.00% | 0.00% |
| `rc_lowpass` | gain_1khz | analytic | 0.7071 | 0.7071 | 0.7071 | 0.7071 | 0.00% | 0.00% | 0.00% |
| `rc_lowpass` | gain_10khz | analytic | 0.0995 | 0.0995 | 0.0995 | 0.0995 | 0.00% | 0.00% | 0.00% |
| `rc_lowpass` | phase_1khz_deg | analytic | -45.0000 | -45.0000 | -45.0000 | -45.0000 | 0.00% | 0.00% | 0.00% |
| `rc_step` | v_at_tau | analytic | 3.1606 | 3.1606 | 3.1606 | 3.1606 | 0.00% | 0.00% | 0.00% |
| `rc_step` | v_at_2tau | analytic | 4.3233 | 4.3233 | 4.3233 | 4.3233 | 0.00% | 0.00% | 0.00% |
| `rc_step` | v_final | analytic | 5.0000 | 4.9998 | 4.9998 | 4.9998 | 0.00% | 0.00% | 0.00% |
| `rl_step` | v_at_tau | analytic | 1.8394 | 1.8394 | 1.8394 | 1.8394 | 0.00% | 0.00% | 0.00% |
| `rl_step` | v_at_3tau | analytic | 0.2489 | 0.2490 | 0.2489 | 0.2489 | 0.02% | 0.00% | 0.00% |
| `rlc_bandpass` | peak_gain | analytic | 1.0000 | 0.9999 | 1.0000 | 1.0000 | 0.01% | 0.00% | 0.00% |
| `rlc_bandpass` | peak_freq | analytic | 5032.9212 | 5032.9214 | 5032.9214 | 5032.9214 | 0.00% | 0.00% | 0.00% |
| `rlc_bandpass` | gain_at_f0 | analytic | 1.0000 | 0.9999 | 1.0000 | 1.0000 | 0.01% | 0.00% | 0.00% |
| `rlc_bandpass` | gain_at_10f0 | analytic | 0.0319 | 0.0319 | 0.0319 | 0.0319 | 0.00% | 0.00% | 0.00% |
| `divider_op` | v_mid | analytic | 5.0000 | 5.0000 | 5.0000 | 5.0000 | 0.00% | 0.00% | 0.00% |
| `opamp_inverting` | gain_10hz | analytic | 10.0000 | 9.9999 | 9.9999 | 9.9999 | 0.00% | 0.00% | 0.00% |
| `sallen_key` | dc_gain | analytic | 1.0000 | 1.0000 | 1.0000 | 1.0000 | 0.00% | 0.00% | 0.00% |
| `sallen_key` | gain_at_f0 | analytic | 0.5000 | 0.5000 | 0.5000 | 0.5000 | 0.00% | 0.00% | 0.00% |
| `sallen_key` | gain_at_10f0 | analytic | 0.0099 | 0.0099 | 0.0099 | 0.0099 | 0.00% | 0.00% | 0.00% |
| `diode_rectifier` | v_max | cross | 4.3071 | 4.3071 | 4.3071 | 4.3075 | 0.00% | 0.00% | 0.01% |
| `diode_rectifier` | v_min | cross | -5.01e-9 | -5.01e-9 | -5.01e-9 | -1.00e-11 | 0.00% | 0.00% | 0.00% |
| `diode_rectifier` | v_mean | cross | 1.2608 | 1.2608 | 1.2650 | 1.2681 | 0.00% | 0.33% | 0.58% |
| `diode_clipper` | v_max | cross | 0.7521 | 0.7521 | 0.7521 | 0.7517 | 0.00% | 0.00% | 0.05% |
| `diode_clipper` | v_min | cross | -4.9999 | -4.9999 | -5.0000 | -5.0000 | 0.00% | 0.00% | 0.00% |
| `diode_clipper` | v_mean | cross | -1.2340 | -1.2340 | -1.2381 | -1.2412 | 0.00% | 0.33% | 0.58% |
| `bjt_ce` | v_base | cross | 1.9261 | 1.9261 | 1.9261 | 1.9261 | 0.00% | 0.00% | 0.00% |
| `bjt_ce` | v_collector | cross | 6.1971 | 6.1971 | 6.1971 | 6.1958 | 0.00% | 0.00% | 0.02% |
| `bjt_ce` | v_emitter | cross | 1.2459 | 1.2459 | 1.2459 | 1.2462 | 0.00% | 0.00% | 0.02% |
| `bjt_switch` | v_out_max | cross | 12.0000 | 12.0000 | 12.0000 | 12.0000 | 0.00% | 0.00% | 0.00% |
| `bjt_switch` | v_out_min | cross | 0.0410 | 0.0410 | 0.0409 | 0.0409 | 0.00% | 0.01% | 0.05% |
| `mos_inverter` | v_out_max | cross | 10.0000 | 10.0000 | 10.0000 | — | 0.00% | 0.00% | — |
| `mos_inverter` | v_out_min | cross | 5.5000 | 5.5000 | 5.5000 | — | 0.00% | 0.00% | — |
| `mos_diffpair` | v_d1 | cross | 9.2222 | 9.2222 | 9.2222 | — | 0.00% | 0.00% | — |
| `mos_diffpair` | v_d2 | cross | 8.7778 | 8.7778 | 8.7778 | — | 0.00% | 0.00% | — |
| `mos_diffpair` | v_tail | cross | 1.1056 | 1.1056 | 1.1056 | — | 0.00% | 0.00% | — |
| `zener_clamp` | v_out | cross | 5.0402 | 5.0402 | 5.0402 | 5.0403 | 0.00% | 0.00% | 0.00% |
| `buck_converter` | v_out_mean_ss | cross | 5.0096 | 5.0096 | 5.0101 | 5.0101 | 0.00% | 0.01% | 0.01% |
| `buck_converter` | v_out_ripple | cross | 0.0355 | 0.0355 | 0.0364 | 0.0356 | 0.00% | 2.50% | 0.16% |

## 4. 速度（含进程启动地板）

只对成功样本计算中位/最小；外部求解器含进程启动，native 是进程内调用。engine 分层不含网表解析；保留所有失败记录在 rawRuns。

| 求解器 | 进程启动地板中位 ms | 最小 ms | 说明 |
|---|---|---|---|
| LTspice | 557.5 | 548.0 | 含进程启动 |
| ngspice | 61.9 | 61.3 | 含进程启动 |
| native | 0.0 | 0.0 | 进程内（无进程启动） |

| 电路 | 分析 | 求解器 | 层 | 中位 ms | 最小 ms | 计时样本/尝试 |
|---|---|---|---|---|---|---|
| `rc_lowpass` | ac | LTspice | end-to-end | 570.9 | 507.5 | 5/5 |
| `rc_lowpass` | ac | ngspice | end-to-end | 57.7 | 56.1 | 5/5 |
| `rc_lowpass` | ac | native | end-to-end | 0.8 | 0.6 | 5/5 |
| `rc_lowpass` | ac | native | engine | 0.4 | 0.3 | 5/5 |
| `rc_step` | tran | LTspice | end-to-end | 605.5 | 581.6 | 5/5 |
| `rc_step` | tran | ngspice | end-to-end | 84.3 | 83.4 | 5/5 |
| `rc_step` | tran | native | end-to-end | 8.5 | 6.2 | 5/5 |
| `rc_step` | tran | native | engine | 6.7 | 5.9 | 5/5 |
| `rl_step` | tran | LTspice | end-to-end | 721.4 | 622.4 | 5/5 |
| `rl_step` | tran | ngspice | end-to-end | 90.4 | 89.3 | 5/5 |
| `rl_step` | tran | native | end-to-end | 9.3 | 6.5 | 5/5 |
| `rl_step` | tran | native | engine | 8.1 | 6.1 | 5/5 |
| `rlc_bandpass` | ac | LTspice | end-to-end | 1469.3 | 805.1 | 5/5 |
| `rlc_bandpass` | ac | ngspice | end-to-end | 71.0 | 69.9 | 5/5 |
| `rlc_bandpass` | ac | native | end-to-end | 5.2 | 4.7 | 5/5 |
| `rlc_bandpass` | ac | native | engine | 4.8 | 4.0 | 5/5 |
| `divider_op` | op | LTspice | end-to-end | 538.2 | 531.7 | 5/5 |
| `divider_op` | op | ngspice | end-to-end | 55.2 | 53.6 | 5/5 |
| `divider_op` | op | native | end-to-end | 0.0 | 0.0 | 5/5 |
| `divider_op` | op | native | engine | 0.0 | 0.0 | 5/5 |
| `opamp_inverting` | ac | LTspice | end-to-end | 548.9 | 541.2 | 5/5 |
| `opamp_inverting` | ac | ngspice | end-to-end | 54.8 | 53.1 | 5/5 |
| `opamp_inverting` | ac | native | end-to-end | 0.2 | 0.1 | 5/5 |
| `opamp_inverting` | ac | native | engine | 0.1 | 0.1 | 5/5 |
| `sallen_key` | ac | LTspice | end-to-end | 555.8 | 535.5 | 5/5 |
| `sallen_key` | ac | ngspice | end-to-end | 78.3 | 78.1 | 5/5 |
| `sallen_key` | ac | native | end-to-end | 8.4 | 7.9 | 5/5 |
| `sallen_key` | ac | native | engine | 7.6 | 7.2 | 5/5 |
| `diode_rectifier` | tran | LTspice | end-to-end | 554.5 | 541.9 | 5/5 |
| `diode_rectifier` | tran | ngspice | end-to-end | 65.5 | 64.3 | 5/5 |
| `diode_rectifier` | tran | native | end-to-end | 13.6 | 12.1 | 5/5 |
| `diode_rectifier` | tran | native | engine | 12.3 | 12.0 | 5/5 |
| `diode_clipper` | tran | LTspice | end-to-end | 563.4 | 549.5 | 5/5 |
| `diode_clipper` | tran | ngspice | end-to-end | 69.9 | 66.5 | 5/5 |
| `diode_clipper` | tran | native | end-to-end | 20.1 | 18.6 | 5/5 |
| `diode_clipper` | tran | native | engine | 18.8 | 18.4 | 5/5 |
| `bjt_ce` | op | LTspice | end-to-end | 553.8 | 546.8 | 5/5 |
| `bjt_ce` | op | ngspice | end-to-end | 55.5 | 54.3 | 5/5 |
| `bjt_ce` | op | native | end-to-end | 0.3 | 0.2 | 5/5 |
| `bjt_ce` | op | native | engine | 0.2 | 0.2 | 5/5 |
| `bjt_switch` | tran | LTspice | end-to-end | 993.2 | 978.9 | 5/5 |
| `bjt_switch` | tran | ngspice | end-to-end | 881.2 | 876.1 | 5/5 |
| `bjt_switch` | tran | native | end-to-end | 579.2 | 553.1 | 5/5 |
| `bjt_switch` | tran | native | engine | 594.6 | 564.5 | 5/5 |
| `mos_inverter` | tran | LTspice | end-to-end | 597.8 | 581.5 | 5/5 |
| `mos_inverter` | tran | ngspice | end-to-end | 126.7 | 124.8 | 5/5 |
| `mos_inverter` | tran | native | end-to-end | — | — | 0/5 |
| `mos_diffpair` | op | LTspice | end-to-end | 551.1 | 544.2 | 5/5 |
| `mos_diffpair` | op | ngspice | end-to-end | 55.4 | 53.1 | 5/5 |
| `mos_diffpair` | op | native | end-to-end | — | — | 0/5 |
| `zener_clamp` | op | LTspice | end-to-end | 546.8 | 536.6 | 5/5 |
| `zener_clamp` | op | ngspice | end-to-end | 56.5 | 56.1 | 5/5 |
| `zener_clamp` | op | native | end-to-end | 0.1 | 0.1 | 5/5 |
| `zener_clamp` | op | native | engine | 0.1 | 0.1 | 5/5 |
| `buck_converter` | tran | LTspice | end-to-end | 616.2 | 603.9 | 5/5 |
| `buck_converter` | tran | ngspice | end-to-end | 143.7 | 141.5 | 5/5 |
| `buck_converter` | tran | native | end-to-end | 539.0 | 533.0 | 5/5 |
| `buck_converter` | tran | native | engine | 526.3 | 512.1 | 5/5 |

## 5. 收敛性 / 扫描稳定性

| 电路 | 分析 | 求解器 | 全部样本成功 | 成功/样本 | 警告 | 错误（首个失败样本） |
|---|---|---|---|---|---|---|
| `rc_lowpass` | ac | LTspice | ✅ | 5/5 | 0 | — |
| `rc_lowpass` | ac | ngspice | ✅ | 5/5 | 0 | — |
| `rc_lowpass` | ac | native | ✅ | 5/5 | 0 | — |
| `rc_step` | tran | LTspice | ✅ | 5/5 | 0 | — |
| `rc_step` | tran | ngspice | ✅ | 5/5 | 0 | — |
| `rc_step` | tran | native | ✅ | 5/5 | 5 | — |
| `rl_step` | tran | LTspice | ✅ | 5/5 | 0 | — |
| `rl_step` | tran | ngspice | ✅ | 5/5 | 0 | — |
| `rl_step` | tran | native | ✅ | 5/5 | 5 | — |
| `rlc_bandpass` | ac | LTspice | ✅ | 5/5 | 0 | — |
| `rlc_bandpass` | ac | ngspice | ✅ | 5/5 | 0 | — |
| `rlc_bandpass` | ac | native | ✅ | 5/5 | 0 | — |
| `divider_op` | op | LTspice | ✅ | 5/5 | 0 | — |
| `divider_op` | op | ngspice | ✅ | 5/5 | 0 | — |
| `divider_op` | op | native | ✅ | 5/5 | 0 | — |
| `opamp_inverting` | ac | LTspice | ✅ | 5/5 | 0 | — |
| `opamp_inverting` | ac | ngspice | ✅ | 5/5 | 0 | — |
| `opamp_inverting` | ac | native | ✅ | 5/5 | 0 | — |
| `sallen_key` | ac | LTspice | ✅ | 5/5 | 0 | — |
| `sallen_key` | ac | ngspice | ✅ | 5/5 | 0 | — |
| `sallen_key` | ac | native | ✅ | 5/5 | 0 | — |
| `diode_rectifier` | tran | LTspice | ✅ | 5/5 | 0 | — |
| `diode_rectifier` | tran | ngspice | ✅ | 5/5 | 0 | — |
| `diode_rectifier` | tran | native | ✅ | 5/5 | 5 | — |
| `diode_clipper` | tran | LTspice | ✅ | 5/5 | 0 | — |
| `diode_clipper` | tran | ngspice | ✅ | 5/5 | 0 | — |
| `diode_clipper` | tran | native | ✅ | 5/5 | 5 | — |
| `bjt_ce` | op | LTspice | ✅ | 5/5 | 0 | — |
| `bjt_ce` | op | ngspice | ✅ | 5/5 | 0 | — |
| `bjt_ce` | op | native | ✅ | 5/5 | 0 | — |
| `bjt_switch` | tran | LTspice | ✅ | 5/5 | 0 | — |
| `bjt_switch` | tran | ngspice | ✅ | 5/5 | 0 | — |
| `bjt_switch` | tran | native | ✅ | 5/5 | 5 | — |
| `mos_inverter` | tran | LTspice | ✅ | 5/5 | 0 | — |
| `mos_inverter` | tran | ngspice | ✅ | 5/5 | 0 | — |
| `mos_inverter` | tran | native | ❌ | 0/5 | 0 | native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - model nmos (nmos): level — not modelled by the native engine
 |
| `mos_diffpair` | op | LTspice | ✅ | 5/5 | 5 | — |
| `mos_diffpair` | op | ngspice | ✅ | 5/5 | 0 | — |
| `mos_diffpair` | op | native | ❌ | 0/5 | 0 | native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - model nmos (nmos): level — not modelled by the native engine
 |
| `zener_clamp` | op | LTspice | ✅ | 5/5 | 0 | — |
| `zener_clamp` | op | ngspice | ✅ | 5/5 | 0 | — |
| `zener_clamp` | op | native | ✅ | 5/5 | 0 | — |
| `buck_converter` | tran | LTspice | ✅ | 5/5 | 0 | — |
| `buck_converter` | tran | ngspice | ✅ | 5/5 | 0 | — |
| `buck_converter` | tran | native | ✅ | 5/5 | 5 | — |

### 幅度扫描（每点一个独立网表变体，20 点）

| 电路 | 求解器 | 成功点/总点 | 成功率 | 失败样本 |
|---|---|---|---|---|
| `rc_step` | LTspice | 20/20 | 100.00% | — |
| `rc_step` | ngspice | 20/20 | 100.00% | — |
| `rc_step` | native | 20/20 | 100.00% | — |
| `diode_rectifier` | LTspice | 20/20 | 100.00% | — |
| `diode_rectifier` | ngspice | 20/20 | 100.00% | — |
| `diode_rectifier` | native | 20/20 | 100.00% | — |
| `mos_inverter` | LTspice | 20/20 | 100.00% | — |
| `mos_inverter` | ngspice | 20/20 | 100.00% | — |
| `mos_inverter` | native | 0/20 | 0.00% | 0.2: native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - m; 0.4: native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - m; 0.6: native backend cannot run with unsupported model/instance parameters (fail-closed by default):
  - m |

## 6. 可重复性（同输入重复 3 次，指标最大相对差）

| 电路 | 求解器 | 有效重复次数 | 最大相对差 | 说明 |
|---|---|---|---|---|
| `rc_lowpass` | LTspice | 3 | 0.0000 |  |
| `rc_lowpass` | ngspice | 3 | 0.0000 |  |
| `rc_lowpass` | native | 3 | 0.0000 |  |
| `rc_step` | LTspice | 3 | 0.0000 |  |
| `rc_step` | ngspice | 3 | 0.0000 |  |
| `rc_step` | native | 3 | 0.0000 |  |
| `rl_step` | LTspice | 3 | 0.0000 |  |
| `rl_step` | ngspice | 3 | 0.0000 |  |
| `rl_step` | native | 3 | 0.0000 |  |
| `rlc_bandpass` | LTspice | 3 | 0.0000 |  |
| `rlc_bandpass` | ngspice | 3 | 0.0000 |  |
| `rlc_bandpass` | native | 3 | 0.0000 |  |
| `divider_op` | LTspice | 3 | 0.0000 |  |
| `divider_op` | ngspice | 3 | 0.0000 |  |
| `divider_op` | native | 3 | 0.0000 |  |
| `opamp_inverting` | LTspice | 3 | 0.0000 |  |
| `opamp_inverting` | ngspice | 3 | 0.0000 |  |
| `opamp_inverting` | native | 3 | 0.0000 |  |
| `sallen_key` | LTspice | 3 | 0.0000 |  |
| `sallen_key` | ngspice | 3 | 0.0000 |  |
| `sallen_key` | native | 3 | 0.0000 |  |
| `diode_rectifier` | LTspice | 3 | 0.0000 |  |
| `diode_rectifier` | ngspice | 3 | 0.0000 |  |
| `diode_rectifier` | native | 3 | 0.0000 |  |
| `diode_clipper` | LTspice | 3 | 0.0000 |  |
| `diode_clipper` | ngspice | 3 | 0.0000 |  |
| `diode_clipper` | native | 3 | 0.0000 |  |
| `bjt_ce` | LTspice | 3 | 0.0000 |  |
| `bjt_ce` | ngspice | 3 | 0.0000 |  |
| `bjt_ce` | native | 3 | 0.0000 |  |
| `bjt_switch` | LTspice | 3 | 0.0000 |  |
| `bjt_switch` | ngspice | 3 | 0.0000 |  |
| `bjt_switch` | native | 3 | 0.0000 |  |
| `mos_inverter` | LTspice | 3 | 0.0000 |  |
| `mos_inverter` | ngspice | 3 | 0.0000 |  |
| `mos_inverter` | native | 0 | — | fewer than 2 successful runs |
| `mos_diffpair` | LTspice | 3 | 0.0000 |  |
| `mos_diffpair` | ngspice | 3 | 0.0000 |  |
| `mos_diffpair` | native | 0 | — | fewer than 2 successful runs |
| `zener_clamp` | LTspice | 3 | 0.0000 |  |
| `zener_clamp` | ngspice | 3 | 0.0000 |  |
| `zener_clamp` | native | 3 | 0.0000 |  |
| `buck_converter` | LTspice | 3 | 0.0000 |  |
| `buck_converter` | ngspice | 3 | 0.0000 |  |
| `buck_converter` | native | 3 | 0.0000 |  |

## 7. TINA 可用性（如实记录）

- 结论：**TINA 不可用于本次对比**。
- 检测到的 TINA：9.0.0.0（`D:\Program Files (x86)\DesignSoft\Tina 9 - TI\tina.exe`）。
- 原因：tina-run only batch-executes .TSC TINA schematics; this benchmark feeds plain SPICE .cir netlists, which are not accepted as tina-run input
- 实测探针（exit 0）：`node dist/cli/index.js tina-run tests/fixtures/drv632.tsc --export <tmp>.cir`
  - 输出：`[quiet] {'type': 'hook-ready', 'mode': 'splash'}`
- 因此 results.json 中所有 TINA 指标为 `null`，没有构造/伪造任何 TINA 数值。

## 8. 方法与限制

### 方法

- 电路：`circuits.json` 定义 15 个电路（线性 5 / 运放 2 / 非线性 6 / 开关 2）；同一份网表文本喂给所有求解器，使用交集语法（显式 `.tran` tstep、内联 `.model`、无求解器专有指令）。
- 外部求解器：LTspice `-Run -b`（headless）、ngspice `ngspice_con -b`（vendored ngspice-46）；native 使用 dist 原生引擎（进程内）。
- 准确度：线性/运放电路对解析解；解析公式在 `run.mjs` 的 `FORMULAS` 中实现并在下表列出。非线性/开关电路以 LTspice 为交叉参考（method=cross），同时保留 ngspice/native 各自的值，便于看三方分散度。
- 速度：每电路每求解器 5 次样本，取中位数/最小值；外部含进程启动，另测最小 `.op` 电路的"进程启动地板"。native 另给出 engine 分层（解析后仅引擎耗时；该层在端到端样本之后单独采样，个别电路 engine > end-to-end 的小幅倒挂属于采样噪声，不代表模型差异）。
- 收敛性：每电路×分析 5 次运行的成功数、警告数量和首个失败错误；另对 3 个代表性电路做 20 点幅度扫描（每点一个独立网表变体）统计成功率。
- 可重复性：同一输入重复 3 次，取所有指标的最大相对差。
- 机器可读数据与报告脚本：`results.json`（原始样本：speed.samples、rawRuns 逐次指标/错误/警告）、`report.mjs`（本文件生成器）。

解析参考公式（与 `run.mjs` 中 FORMULAS 一致）：

| 名称 | 公式 | 用途 |
|---|---|---|
| `rc_lowpass_mag` | `1/sqrt(1+(f/fc)^2)` | RC 低通幅频 |
| `rc_lowpass_phase_deg` | `-atan(f/fc)*180/pi` | RC 低通相频 |
| `rc_step_v` | `Vinf*(1-exp(-t/tau))` | RC 阶跃 |
| `rl_step_v` | `Vinf*exp(-t/tau)` | RL 阶跃（v_L） |
| `rlc_R_gain` | `R/sqrt(R^2+(wL-1/(wC))^2)` | RLC 带通幅频 |
| `rlc_f0` | `1/(2*pi*sqrt(L*C))` | RLC 谐振频率 |
| `divider_v` | `Vin*R2/(R1+R2)` | 分压 |
| `inv_gain` | `R2/R1` | 理想反相放大器增益 |
| `sk_lp_mag` | `w0^2/sqrt((w0^2-w^2)^2+(w0*w/Q)^2)` | Sallen-Key 低通 |

### 限制（必读）

- Data is from one machine and one run session; do not extrapolate absolute timings to other hardware.
- External solver wall time includes process start; the measured process-start floor per solver is in processFloor (subtract it to approximate simulation-only cost).
- Analytic references are closed-form values for the listed topologies; non-linear circuits instead use LTspice as the cross-solver reference (method="cross").
- Cross-solver comparisons mix different device models/implementations (e.g. native BJT lacks Early effect; native diode lacks breakdown), so differences include model differences, not only solver accuracy.
- Native timing is in-process (no process start); its "engine" layer additionally excludes netlist parsing.
- TINA-TI is not usable for this comparison on this machine (see solvers.tina.reason); its values are null everywhere and were not fabricated.
- Warning counts are heuristic (log/stdout keyword scan), not a solver-internal convergence diagnostic.
- Repeatability uses 3 repeated runs of the same netlist; it does not cover thread scheduling/OS-load variance outside this session.
- Some solver/circuit combinations failed; all failures are kept in convergence/rawRuns (2 rows).
- TINA 未参与：见 §7；TINA 数值全部为 null。
- 交叉参考不是"真值"：非线性电路用 LTspice 作参考时，LTspice 自身的模型/收敛误差也会计入对比；三方分散度同时给出。
- 历史数据里的瞬态 mean 是各保存样本的算术平均；不同时间网格会改变数值，不能当时间平均真值。
- 结果只在本机/本版本成立：CPU、求解器版本、编译选项、系统负载都会影响速度与收敛；跨机/跨版本不可直接外推。

## 9. 复现

```bash
npm ci && npm run build
node bench/solver-comparison/run.mjs            # 全量（5 样本 + 20 点扫描，约数分钟）
node bench/solver-comparison/report.mjs         # 从 results.json 重新生成 report.md
node bench/solver-comparison/run.mjs --quick    # 3 样本、跳过扫描
```

原始数据：`bench/solver-comparison/results.json`（225 条逐次样本记录）。
