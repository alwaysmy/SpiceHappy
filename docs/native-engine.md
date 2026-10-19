# 原生仿真引擎（v0.1）

> 状态：可用（M2）。入口 `spicehappy sim <netlist> -s native`。
> 目标不是复刻 TINA 的数值缺陷，而是用标准 MNA + 稳健稀疏 LU 得到可对拍的结果。

## 1. 能力边界

### 器件

| 器件 | 语法 | 说明 |
|---|---|---|
| R | `R1 a b 1k` | 0 电阻报错 |
| C | `C1 a b 1u` | 瞬态用 BE/梯形积分 |
| L | `L1 a b 1m` | 瞬态/直流有支路电流 |
| V / I | `V1 a 0 5`、`V1 a 0 AC 1` | 直流值 + 交流幅值/相位 + 时域波形 |
| E / G | `E1 out 0 in 0 100k` | VCVS / VCCS |
| F / H | `F1 a 0 V1 2` | CCCS / CCVS，控制源必须是 V/E/H/L |
| D | `D1 a 0 [model] [Is=.. N=..]` | 指数模型 + Newton 限幅 |
| Q | `Q1 c b e [s] [model] [Is= Bf= Br=]` | Ebers-Moll；衬底节点忽略 |
| M | `M1 d g s b [model] [Vto= Kp= Lambda=]` | Level 1 |

时域波形：`PULSE(v1 v2 td tr tf pw per)`、`SIN(vo va freq td theta phase)`、
`PWL(t1 v1 t2 v2 ...)`。`EXP/SFFM/AM` 明确报错。

`.model NAME TYPE (IS=... BF=... VTO=...)` 会按实例参数覆盖模型参数。

### 分析

| 卡片 | 支持 | 备注 |
|---|---|---|
| `.op` | ✅ | 工作点；未写分析卡时默认执行 |
| `.tran tstep tstop [tstart [tmax]] [UIC]` | ✅ | 固定步长（trap，首步 BE）；`tstart` 只裁剪输出窗口（采样 ≥ tstart），`tmax` 钳制步长（`min(tstep,tmax)`）；`UIC` 时电容初值 0、电感初电流 0，t=0 采样取满足源/网络约束的一致性初值 |
| `.ac dec|oct|lin N fstart fstop` | ✅ | 线性电路；非线性器件的 AC 尚未实现 |
| `.dc [lin] V1 start stop step` | ✅ | 单源线性扫描；指标 kind=`dc`（final/min/max/mean/rms），不产出 AC 指标 |
| `.noise/.tf/.pz` | ❌ | 明确报错，请用外部求解器 |
| `.control` | ❌ | 明确报错 |
| `.meas` | ⚠️ | 引擎暂不求值；结果用 `metrics`（final/bw3dB/rms…） |
| `.subckt/.include/.lib` | ❌ | 明确报错，先展平或用外部求解器 |

**瞬态初值遵循 SPICE 语义**：默认先算直流工作点（电容已充电、电感有电流）；
`UIC` 才从初值起步：电容 0 V、电感 0 A，独立源按 t=0 求值，其余器件按 DC 求解——
即 t=0 采样满足电路代数约束（5 V 源节点的 `v(in)` 是 5 V，而不是全零状态）。
若"电容初值钉住"的方程奇异（例如去耦电容直接并在理想电压源两端、或同节点并联电容
造成冗余约束），t=0 采样退化为极短步长 BE 首步的极限（源值胜出、电容保持初值附近）
并在 `warnings` 里说明。这是与早期 Python 原型（总是零状态）不同的地方。

**`.tran` 输出窗口与步长**（与 SPICE 一致）：`tstart` 是**输出**起点——内部仍从 0 积分
（固定步长没有稳态捷径），但只保存 `t >= tstart` 的采样，波形指标（mean/rms/riseTime 等）
因此只覆盖 `[tstart, tstop]`；首个采样是第一个 ≥ tstart 的网格点。
`tmax` 是步长上限：固定步长引擎取 `dt = min(tstep, tmax)`（`tmax > tstep` 时无影响，
`tmax < tstep` 时才真正变细）。两者的典型用法：`.tran 10u 5m 1m 100u`（跳过前 1 ms 的
启动过程、输出步长 ≤100 µs）。`tstart >= tstop`、`tmax <= 0` 等非法值在解析期明确报错。

### 指标种类（`metrics.plots[].kind`）

plotname 分类是显式的（白名单 + 词边界），不是子串匹配：`ac` / `dc` / `tran` /
`op` / `noise` / `other`。`.dc` 的指标走实数波形语义（final/min/max/mean/rms），
`riseTime1090` 恒为 null（横轴是扫描变量）。跨求解器比较只配对同 kind 的 plot。

## 2. 数值实现

- MNA 装配；电压源/VCVS/CCVS/电感使用额外支路行。
- 非线性：阻尼 Newton（结点电压每步限幅 0.2 V），收敛判据 `max|Δv| < 1e-8`。
- 瞬态：固定步长；`trap` 为默认，首步用 BE 起步；线性电路矩阵不变时复用 LU。
- AC：复数 MNA，每个频点分解一次。
- 每次求解做残差检查：`||Ax-b||∞ > 1e-8 * max(1,||b||∞)` 直接报错。
- 奇异矩阵给出明确错误，不返回状态码。

求解器通过 `SparseSolver` / `ComplexSparseSolver` 接口注入：

- 生产：`wasm/dist/sparse_solver.mjs`（Eigen SparseLU，COLAMD）。
- 回退：`DenseSolver` / `DenseComplexSolver`（小电路/单元测试）。
- `sim` 启动时尝试加载 WASM；缺失时在 `warnings` 里明确说明并回退。

## 3. WASM 求解器

构建：

```powershell
pwsh -File wasm/build.ps1      # 需要 EMSDK；首次会 clone Eigen 到 wasm/third_party/eigen
node wasm/bench.mjs            # 三对角基准
```

产物：`wasm/dist/sparse_solver.mjs` + `sparse_solver.wasm`（约 200 KB）。

C ABI（0-based CSC）：

```c
int  slu_factorize(int n, int nnz, const int* indptr, const int* indices, const double* data);
int  slu_solve(const double* b, double* x);
int  slu_factorize_c(int n, int nnz, const int* indptr, const int* indices,
                     const double* re, const double* im);
int  slu_solve_c(const double* b_re, const double* b_im, double* x_re, double* x_im);
void slu_dispose(); void slu_dispose_c();
```

返回 0 成功；1 奇异/分解失败；2 参数错误。异常不跨边界。

本机实测（Windows，Node 24）：

| n | 分解 | 求解 |
|---|---|---|
| 100 | 0.10 ms | 0.01 ms |
| 400 | 0.30 ms | 0.01 ms |
| 1000 | 1.09 ms | 0.04 ms |

## 4. 与 ngspice 对拍

`sim -s "native,ngspice"` 会在同一个 `SimResult` 里给出两边的规范化指标并自动比较。

**native 专用比较容差**：固定步长积分的误差量级是 1e-4（外部求解器是自适应步长）。
因此 native 参与的比较启用专用档：幅值绝对下限 1e-4，且近零指标用该变量在同一
plot 内的幅度量级（series scale）做相对尺度——例如整流电路 `v(in).mean` 的
native≈0 vs ngspice 1.4e-6 属于积分残差，不应判 fail。外部求解器之间的比较保持
默认容差不变；比较失败即使 `status=ok` 也会汇总进顶层 `warnings`。

已固化的样本（`tests/native-engine.test.ts` + `tests/sim-contract.test.ts` + `tests/compare-native-tolerance.test.ts`）：

| 电路 | 结果 |
|---|---|
| 分压器 | 20/3 V，误差 < 1e-12 |
| 二极管整流 | 与解析 brentq 参考 < 1e-6 V |
| BJT 共射偏置 | Vbe 与自洽参考 < 2 mV |
| MOS 共源饱和 | Vd = 4.5 V（解析） |
| RC 充电（BE/梯形） | 与解析解误差 0.02 / 1e-3 |
| RC 低通 AC | 截止频率处 \|H\|=1/√2 |
| RC UIC 瞬态（native↔ngspice） | 同一次 `sim_compare` 实测：DC/AC/UIC 均 verdict=pass，瞬态终值差 ~2e-6 V |
| `.dc` 扫频 | native↔ngspice 逐位一致、kind=dc |
| 零对角系统 | 可解（TINA 无主元路径会返回 102） |

> 说明：M2 计划里的"≥30 电路 ngspice 对拍门禁"**尚未单独建立**；当前覆盖为 23 项解析/自测 + native↔ngspice 契约/容差测试 + `.dc`/UIC 回归。外部求解器对拍场景见 `tests/compare-native-tolerance.test.ts`（真实 ngspice）。

## 5. 性能

本机实测（含解析/指标提取，`scripts/bench-native.ts`）：

| 场景 | 时间 |
|---|---|
| 1000 节点 `.op` | ~15 ms |
| 1000 节点 `.ac`（61 频点） | ~124 ms |
| 1000 节点 `.tran` 1000 步（引擎本体，BE） | ~79 ms |
| 1000 节点 `.tran` 1000 步（引擎本体，trap） | ~119 ms |
| 1000 节点 `.tran` 1000 步（经 `sim`，含全节点指标） | ~427 ms |

后者的主要开销是给 1000 个变量各算一遍 final/mean/rms/riseTime，不是求解本身。
只需要波形时可直接用 `NativeCircuit`。

## 6. Monte Carlo / 良率

`spicehappy mc` 直接复用原生引擎，按样本扰动元件值后重跑同一张分析卡：

```bash
spicehappy mc rc.cir \
  --mc "R1:0.01,C1:0.05" \
  --analysis ".tran 10u 5m" \
  --runs 1000 --seed 7 \
  --measure "v(out):final" \
  --spec "4.8:5.0"
```

- 容差是相对值：`0.01` = ±1%；`normal` 时按 3σ 处理；
- 采样：`--sampling mc`（默认）或 `lhs`；同一 seed 完全可复现；
- 测量：`final/max/min/mean/rms/riseTime1090`（瞬态/OP）或
  `bw3dB/peakGainDb/dcGainDb/unityGainFreq/phaseAtBw`（AC）；
- 统计：mean/std(ddof=1)/min/max/p1/p5/p50/p95/p99；给了 `--spec` 就输出 yield；
- 失败的样本计入 `failed` 并给出首个错误，不会静默变成 0。

实测（DC 分压器 4000 样本，R1/R2 ±1%，seed=7）：本引擎 mean=6.66674、std=0.018214、yield=80.65%（规范 6.64–6.69 V）；独立解析（二维偏差积分）σ=0.018145、yield=80.71%，抽样误差内一致。

> 口径注记：v0.2.0 文档曾引用 tina-re Python 原型的 `std=0.01830 / yield 80.1%`，那不是本引擎实测；两者差异在抽样噪声内，但引用时应使用上面本引擎/解析的数字。

## 7. 明确不做（v0.1）

- 层次化子电路、`.include/.lib` 文件加载。
- 非线性器件的 AC 小信号（需要先做工作点线性化）。
- `.meas` 求值、`.noise/.tf/.pz`、`.control`。
- 自适应步长/LTE 控制；瞬态是固定步长。
- 传输线、开关、JFET、耦合电感、行为源。

这些路径全部 **fail-closed**：给出可执行的错误信息，不会静默近似。

## 8. 代码位置

| 文件 | 作用 |
|---|---|
| `src/core/native/netlist.ts` | 网表/器件/模型/波形解析 |
| `src/core/native/circuit.ts` | MNA 装配、Newton、DC/TRAN/AC |
| `src/core/native/analyze.ts` | 分析卡 → 引擎 → RawFile/metrics |
| `src/core/native/montecarlo.ts` | MC/LHS 采样、统计、良率 |
| `src/core/native/backend.ts` | WASM/稠密后端选择 |
| `src/core/sim/sparse-solver.ts` | SparseSolver 接口、WASM 加载、稠密回退 |
| `src/core/sim/contract.ts` | `SimRequest/SimResult` |
| `src/core/sim/split.ts` | 分析拆分与 `.meas` 归属 |
| `src/core/sim/execute.ts` | 任务矩阵、并行、结果合并 |
| `wasm/sparse_solver.cpp` | Eigen SparseLU C ABI（实数 + 复数） |
| `scripts/bench-native.ts` | 规模基准 |
