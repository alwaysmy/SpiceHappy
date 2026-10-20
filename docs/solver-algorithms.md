# 求解器算法与工程技巧：LTspice / ngspice 对照 native 现状

> 目的：为 v0.12 之后的 native 引擎路线提供**有来源**的算法基线，区分“厂商公开信息 / 开源实现可验证 / 经典论文 / 未公开”四类可信度，并给出与 `src/core/native/` 当前实现的逐项差距。
> 更新：2026-10-21。来源编号见文末 §13；正文中以 `[S1]` 形式引用。

## 1. 可信度分级（先读）

| 级别 | 含义 | 本文处理 |
|---|---|---|
| A | 厂商/项目**官方文档或官方仓库** | 直接引用，给出链接或本地文件路径 |
| B | 开源实现**源码可验证**（ngspice 源码） | 引用文件:行号 |
| C | 原作者公开声明/公告（如 LTspice 作者 2008 年新闻组公告） | 引用原文链接，并注明“作者声明，非规格文档” |
| D | 经典论文/教材结论 | 引用标题/出处 |
| U | **未公开**（LTspice 内部算法细节、完整模型实现等） | 明确标注“未公开”，不做推断性描述 |

LTspice 是闭源商业软件：**除官方 Help（A）与作者公开声明（C）外，内部实现细节不可考**；本文不对其 Newton 策略、LTE 公式、器件求值顺序做任何“工程上应该如此”的臆测。ngspice/SPICE3 系源码公开，是**可逐行验证**的算法参考实现。

## 2. 方程形式：MNA

- SPICE2 论文（Nagel 1975）把电路仿真拆为：方程形式化（equation formulation）、线性方程求解、非线性方程求解、数值积分四部分 [S1]。
- 改进节点法（MNA）由 Ho/Ruehli/Brennan 1975 提出 [S2]，在节点电压法基础上增加电压源/电感等**支路电流未知量**，得到形式 `[G B; C D]·[v; i] = [I; E]` 的稀疏、非对称线性系统。SPICE2/SPICE3/LTspice/ngspice 均以 MNA 为基本形式 [S1][S3]。
- ngspice 手册明确：矩阵求解器输出**节点电压与独立电压源支路电流**，因此测电流的经典做法是串一个 0 V 电压源 [S4]。

**native 现状**：`RealCscBuilder`/`ComplexCscBuilder` + `assembleReal()` 对 R/C/L/V/I/E/G/F/H 与 D/Q/M 的 MNA 装配，支路行为 V/E/H/L 分配 [代码 `src/core/native/circuit.ts`]。与 MNA 定义一致，无形式差距。

## 3. 稀疏线性求解器

### 3.1 ngspice

- SPICE3 时代的 **SPARSE 1.3** 矩阵包（SMP）仍在源码中：`src/maths/sparse/`（spalloc/spbuild/spfactor/spsolve/spsmp/…，由 Quarles 编写）[S5]。
- 数值细节（可验证）：`NIiter()` 在分解前调用 `SMPreorder(matrix, pivotAbsTol, pivotRelTol, diagGmin)`，再 `SMPluFac()`；**对角 gmin** 参与选主元以改善奇异/病态矩阵 [S6]。
- 现代 ngspice（版本 42 起，官方手册在线版）提供**两套矩阵求解器**：传统 Sparse 与 **KLU**；KLU 是专为电路仿真设计的稀疏 LU（Davis & Palamadai Natarajan, ACM TOMS Algorithm 907），利用电路矩阵的块三角结构（>90% 块下三角）降低填充与排序成本 [S7][S8]。KLU 在 ngspice 中的集成见 MOS-AK 2012 报告 [S9]。

### 3.2 LTspice

- 作者 2008 年公开声明：LTspice IV 引入“新的 SPARSE 矩阵求解器，使用**在运行时组装并链接的自生成代码**（self-authoring code），以逼近当前 FPU 的理论浮点上限”；同版本引入多线程求解器 [S10]。
- 具体 LU 变体、排序与 pivoting 策略：**未公开（U）**。可确认的只有官方文档中的 `solver=norm|alt` 选项与 `topologycheck`（浮空节点/电压环检查）等外围行为 [S11][S12]。

### 3.3 native 现状与差距

| 项 | native 当前 | 与参考实现的差距 |
|---|---|---|
| 线性后端 | WASM(Eigen `SparseLU`+COLAMD) / 稠密 TS 回退，实/复两套 [代码] | 无 KLU 类“电路专用”块三角排序；无 pivot tolerance / diag-gmin 策略定制；无符号复用之外的填充优化 |
| 符号复用 | 复数 LU 已有 `analyzePattern` 一次 + 每频点数分解的 ABI 设计/patch（v0.9 起） | 实矩阵/WASM 侧复用策略未成体系 |
| 并行 | 每个分析单线程（任务级并行在编排层） | 无求解器内并行（见 §10） |

## 4. 瞬态积分与 LTE 自适应步长

### 4.1 方法集合（官方文档 + 源码）

| 项 | ngspice | LTspice | native 当前 |
|---|---|---|---|
| 积分方法 | `method=trap`（默认）或 `gear`；trap 阶 1/2，Gear 阶 2–6（`maxord`，默认 2）；trap+order1 = 后向欧拉 [S13] | 官方 Help：trap（默认）、gear、**modified trap**（trap + 三点点值后处理消除 trap ringing）[S14] | 固定步长后向欧拉（`be`）或梯形（`trap`）；trap 首步强制 BE [代码 `solveTran`] |
| 步长 | 自适应；`tmax` 默认 `min(tstep,(tstop-tstart)/50)` [S15] | 自适应；`maxstep` 默认 `Tstop/1024`（另有 `Tstep` 仅作绘图增量/初始猜测）[S11][S12] | **固定步长**：`dt = tstep`，`tmax` 只做 `min(tstep,tmax)` 钳制 [代码]；无 LTE、无 step rejection |
| 截断误差 | `CKTtrunc()` 遍历每种器件的 `DEVtrunc`，取允许步长最小值，`dt_next = min(2·dt, lte_limit)`；NEWTRUNC 分支按 trap 阶 1/2 用节点校正量/预测量 + `reltol/abstol/trtol` 估算步长 [S16] | `trtol` 默认 **1**（官方 Help 明确：多数 SPICE 默认 7，LTspice 取 1 以极少出现数值伪影；增大可提速约 2×）[S12] | 无 LTE、无 `trtol`（代码无此参数） |
| 电荷/容差 | `chgtol` 默认 1e-14；`NIintegrate()` 对 **电荷状态 qcap** 做积分得到 `geq/ceq` [S6][S17] | `chgtol` 默认 10 fC（官方 Help 选项表）[S12] | 无 `chgtol`；电容伴随模型由**电压状态**与 `dt` 直接构造；trap 的 `i_c` 状态自行维护 [代码] |
| 输出窗口 | `tstart` 之前照常积分但不存结果 [S15] | 同（`Tstart`）[S11] | 同（`tstart` 过滤采样，内部不跳过）[代码] |

### 4.2 要点

- **LTE 是自适应步长的核心**：SPICE3 系按器件电流/电荷的局部截断误差估计下一步允许步长，不是按“电压变化率”拍脑袋。ngspice 的 `CKTtrunc` 与各器件 `DEVtrunc` 是可直接对照的实现 [S16]。
- **trap 的数值振铃是已知工程问题**：ngspice 用 `xmu`（默认 0.5，略小于 0.5 可抑制 ring）；LTspice 用 modified trap 后处理 [S13][S14]。
- **native 的差距是结构性的**：固定步长 + 无 LTE 意味着开关/振荡/高 Q 电路要么步长必须提前拍到足够小（在 netlist 侧靠人），要么精度不可控。这是 v0.12 已知的“开关电源/振荡器不可信”根因之一。

## 5. Newton 迭代与收敛控制

### 5.1 参考实现

- **ngspice `NIiter()`**：每次迭代装配矩阵 → `SMPreorder`/`SMPluFac` → 回代 → `NIconvTest()`；未收敛且迭代达上限则报 “Too many iterations without convergence”；可选**节点阻尼**（`CKTnodeDamping`）[S6]。
- **收敛判据（源码）`NIconvTest()`**：对每个矩阵未知量，`|new-old| ≤ reltol·max(|old|,|new|) + tol`，其中电压节点用 `voltTol`、电流/支路用 `abstol`；出现 NaN 直接判不收敛 [S18]。
- **器件电压限幅（源码）**：`DEVpnjlim()`（PN 结，带 vcrit、负向限制）、`DEVlimvds()`（VDS 每步变化限幅）、`DEVfetlim()`（FET 栅压限幅）——SPICE3 经典 limiting 算法，直接影响 Newton 收敛 [S19]。
- **LTspice 官方 Help**：直流工作点依次尝试 **Direct Newton → Adaptive Gmin Stepping → Adaptive Source Stepping → Pseudo Transient**；每一项可用 `.options NoOpIter / GminSteps=0 / SrcSteps=0 / pTranTau=0` 关闭 [S20]。

### 5.2 native 现状

- DC：阻尼 Newton（`maxNewtonIterations` 默认 200）；**限幅仅做结电压 0.2 V 步进**（齐纳击穿区 0.02 V）[代码 `solveOperatingPoint`/`limit`]；既无 `reltol/abstol/vntol` 全量收敛判据，也无 gmin stepping / source stepping / pseudo-transient。
- 瞬态：每步 Newton 的收敛判据是“所有限幅变量变化 `< 1e-8`”，迭代上限 100 [代码 `solveTran`]；失败直接 `throw`。
- 结论：小规模/温和非线性电路可工作（v0.11/v0.12 对拍已证明），但**没有 continuation 兜底**，遇到难以直接收敛的偏置点（如 `mos_diffpair .op` 已知失败）只能报错。

## 6. gmin / source stepping 与 continuation

- ngspice 官方手册 `.OP`：先尝试直接迭代（`noopiter` 可跳过），然后 **gmin stepping**（`gminsteps`：0 关闭 / 1 = 两阶段动态 gmin（默认）/ 2 = 原始 SPICE3 gmin），再 **source stepping**（`srcsteps`：0 关闭 / 1 = Gillespie（默认）/ 2 = 原始 SPICE3），最后可选 **transient OP**（`optran`，用瞬态过程找工作点）[S21]。
- gmin 策略细节（手册）：先把 gmin 置 1e-3，再用真实器件 gmin 做第一次尝试，随后用对角并联 gmin 做动态 gmin；`dyngmin` 可强制只用动态 gmin。source stepping 把所有独立源置 0 后按 `ramptime` 斜坡升到 100% [S21]。
- LTspice 的 continuation 顺序与开关项见 §5.1 [S20]。

**native**：完全缺失。若后续要做，优先做“source stepping（对源值扫描复算 OP）+ 动态 gmin（给每个 PN 结并联电导）”这两件最小集，pseudo-transient 成本更高可后置。

## 7. 电荷守恒

- SPICE 系积分的是**电荷状态**而非直接积分电流：`NIintegrate()` 用 `CKTstate0[qcap]`/历史 `qcap` 与 `CKTag[]` 系数求当前电荷 `ccap`，再给 `geq/ceq` 伴随模型；`chgtol` 是电荷量绝对容差 [S17][S12]。
- 因此“电容模型必须给出电荷 q(V)（而非只给 C(V)）”是电荷守恒的前提；SPICE 的 MOS 模型历史上出现过非电荷守恒的电容模型（Meyer 型），HSPICE 提供 `CAPOP=4` 的**电荷守恒** MOS 电容模型作为对照 [S22]；电荷定向 MOS 电容模型源自 Ward-Dutton（1978）[S23]。
- native 现状：C/L 用标准伴随模型（BE/trap），数学上对**常值 C/L** 是等价的、且 trap 对常值电容是能量守恒的；但 native **没有 qcap 状态与 chgtol**，一旦后续引入非线性电容（q(V)）或 MOS 本征电容，就没有“按电荷积分”的骨架可挂。这项当前不是 bug，而是**扩展性缺口**。

## 8. 器件模型求值优化

- ngspice 官方手册测量：以晶体管为主的电路，**约 2/3 CPU 时间花在模型方程求值**（如 `BSIM3Load()`），矩阵求解占 10%–50%；因此其 OpenMP 并行只做**器件求值**，矩阵求解并行“用 Sparse/KLU 很难实现” [S24]。
- 工程技巧（源码可核对）：把每类器件的实例指针预收集到数组，`#pragma omp parallel for` 遍历实例；**每线程私有临时存储**避免锁；线程内只算局部量，循环结束后回到主线程统一 `LoadRhsMat()` 更新矩阵 [S24]。
- LTspice：作者声明用运行时生成/链接的稀疏求解代码逼近 FPU 上限 [S10]；模型层是否有查表/编译：**未公开（U）**。

**native**：器件求值是 `assembleReal()` 里的 `switch` 分支 + `paramsOf()` 每次查表；没有向量化/实例数组/预编译。对当前规模足够，但**不可扩展到大网表**（每 Newton 迭代重建 Map、循环内分配 `new Float64Array` 等已有热点，见架构评审文档）。

## 9. 多线程 / 并行

- **LTspice**：2008 年作者公告——多线程求解器 + 自生成稀疏代码；大电路四核约 3× 提速，小电路（单线程 <5 µs 的任务）收益有限 [S10]。
- **ngspice**：OpenMP 仅对特定模型版本（BSIM3 3.2.4/3.3.0、BSIM4 4.5/4.6.5/4.7/4.8、B4SOI 4.4）的**器件求值**生效；`num_threads` 默认 2；8 线程实测 65.4 s → 32.4 s（约 2×），超过物理核数收益下降；矩阵求解本身未并行化 [S24]。
- **native**：单分析单线程；任务级并行在编排层（多 solver/多 analysis 并发）。差距：没有器件求值并行，也没有矩阵求解并行。鉴于 native 当前体量（5k 节点 AC ~百毫秒级），**并行不是当前瓶颈**，应排在 LTE/收敛之后。

## 10. AC 小信号线性化

- ngspice 官方手册 `.AC`：**所有非线性器件在真实直流工作点处线性化**；L/C 按频率取复导纳；节点解为复数；线性电路可用 `noopac` 跳过 OP 直接 AC [S25]。
- LTspice 官方 Help：`.AC` 是“linearized about the DC operating point”的小信号分析；`.OP` 失败会直接导致后续 AC 失败 [S11]。
- **native**：复数 MNA 装配 + 每频点求解；**含非线性器件直接报错**（`AC analysis with nonlinear device ... is not supported by the native backend yet (M3)`）[代码]。这是 v0.12 明示的可信范围边界（nonlinear AC/Bode 走 LTspice/ngspice）。若要支持，最小实现是：在 DC OP 解上对每个非线性器件求 `gm/gds/gbe...`，再走现有 complex 装配（结构上已有 `assembleAc` 的位点表，可扩展）。

## 11. FFT / 后处理

- ngspice：
  - `.four freq ov...` 对**最后一个周期**（`<TSTOP-period, TSTOP>`）做 Fourier，取 DC + 前 9 次谐波；官方建议 `TMAX ≤ period/100`（高 Q 更小）[S26]。
  - 控制模式 `fft vector`：要求等距时间轴，官方建议先 `linearize`；窗函数 `specwindow` 默认 hanning（另有 rectangular/bartlet/blackman/hamming/gaussian/flattop）；FFT 长度按 2^N 零填充或链接 FFTW-3 [S27]。
- LTspice：`.FOUR` 语法与 `plotwinsize=0` 警告（压缩会损失 `.meas`/FFT 精度，官方 Help 明确）；另有波形查看器 FFT [S11][S12]。
- **native**：只有 `.meas` 子集（`native/meas.ts`），**无 FFT、无 `.four`**。做 FFT 前必须先解决“等距采样 + 输出窗口 + 窗函数 + 幅值/相位归一”四件事；若不做，就不要在展示页声称频域分析能力。

## 12. 差距汇总与优先级

| 能力 | 参考实现（来源） | native 现状 | 差距等级 | 建议优先级 |
|---|---|---|---|---|
| MNA 实/复装配 | SPICE2/3、ngspice [S1][S3] | 有 | — | — |
| 稀疏 LU | Sparse/KLU [S7][S9] | Eigen SparseLU + 符号复用 patch | 中 | P2 |
| 自适应步长 + LTE | CKTtrunc/DEVtrunc [S16] | 固定步长、无 LTE | **大** | **P0** |
| 收敛 continuation（gmin/source/pseudo） | ngspice/LTspice [S20][S21] | 无 | **大** | **P0** |
| 收敛判据（reltol/abstol/vntol） | NIconvTest [S18] | 仅限幅变量 1e-8 | 中 | P1 |
| 器件电压限幅 | pnjlim/limvds/fetlim [S19] | 仅 0.2 V 结电压步进 | 中 | P1 |
| 电荷状态/电荷守恒 | NIintegrate/chgtol [S17] | 无 qcap/chgtol | 中（扩展性） | P2 |
| 非线性 AC 线性化 | ngspice `.AC` [S25] | 报错（明示边界） | 大 | P2 |
| FFT/.four | ngspice fft/four [S26][S27] | 无 | 中 | P3 |
| 器件求值并行 | ngspice OpenMP [S24] | 无 | 低（当前规模） | P4 |
| 求解器并行 | LTspice 多线程 [S10] | 无 | 低 | P4 |

> P0 的含义：不做这两项，native 的瞬态/收敛可信范围就永远被限制在“温和、人工选步长”的电路；这与此前展示页给 native 划定的可信边界一致。

## 13. 来源

- [S1] Nagel, *SPICE2: A Computer Program to Simulate Semiconductor Circuits*, UCB/ERL M520, 1975 — https://www2.eecs.berkeley.edu/Pubs/TechRpts/1975/9602.html
- [S2] Ho, Ruehli, Brennan, *The Modified Nodal Approach to Network Analysis*, IEEE Trans. Circuits Syst., 1975, DOI 10.1109/TCS.1975.1084079
- [S3] Quarles, *Analysis of Performance and Convergence Issues for Circuit Simulation*, UCB/ERL M89/42, 1989 — https://www2.eecs.berkeley.edu/Pubs/TechRpts/1989/1216.html
- [S4] ngspice 手册 §15.7（测量器件电流）— 本地 `Z:\MyEBooksDocs\教程参考类\0_电子信息\仿真技术\SPICE仿真\NGSpice\ngspice-manual.pdf`（v35+，2021-09-29）
- [S5] ngspice 源码 `src/maths/sparse/`（SPARSE 1.3 / SMP）— 本地 `…\NGSpice\ngspice-ngspice\`，与 SourceForge/GitLab 上游一致
- [S6] ngspice 源码 `src/maths/ni/niiter.c`（SMPreorder/SMPluFac、CKTdiagGmin）
- [S7] Davis, Palamadai Natarajan, *Algorithm 907: KLU, A Direct Sparse Solver for Circuit Simulation Problems*, ACM TOMS 37(3), 2010 — https://dl.acm.org/doi/abs/10.1145/1824801.1824814
- [S8] ngspice 官方手册（当前在线版）矩阵求解器章节：“Since version 42 ngspice offers two matrix solvers” — https://ngspice.sourceforge.io/docs/ngspice-manual.pdf
- [S9] Lannutti, *KLU and PSS Analysis Implementations into NGSPICE*, MOS-AK 2012 — https://www.mos-ak.org/sanfrancisco_2012/presentations/T05_Lannutti_MOS-AK_121212.pdf
- [S10] Mike Engelhardt, *Announce: Multi-threaded LTspice*, 2008-11-05 — https://www.electrondepot.com/cad/announce-multi-threaded-ltspice-14929-.htm
- [S11] LTspice 官方参考（Analog Devices 仓库）`SIMULATION-COMMANDS-REFERENCE`（.TRAN/.AC/.OP/.FOUR/.OPTIONS）— https://github.com/analogdevicesinc/ltspice-reference（页面 https://analogdevicesinc.github.io/ltspice-reference/ai_ref/SIMULATION-COMMANDS-REFERENCE.html ）
- [S12] LTspice XVII 官方 Help：`.OPTIONS` 页、`Integration Methods` 页、`.OP` 页 — 本地 `D:\Program Files\LTC\LTspiceXVII\LTspiceHelp.chm`（解包见 `…\scratch\arch\ltspicehelp\`，抽取文本 `…\scratch\arch\ltspice-help-extract.txt`）
- [S13] ngspice 手册 §15.1.4（MAXORD/METHOD/TRTOL/XMU/SRCSTEPS）
- [S14] LTspice 官方 Help `integrationmethods.htm`（trap/gear/modified trap）
- [S15] ngspice 手册 §15.3.9（.TRAN、tmax 默认值）
- [S16] ngspice 源码 `src/spicelib/analysis/ckttrunc.c`（CKTtrunc：DEVtrunc 遍历 + `dt_next=min(2·dt, lte)`；NEWTRUNC 分支公式）
- [S17] ngspice 源码 `src/maths/ni/niinteg.c`（NIintegrate：trap/gear 的 qcap 电荷状态积分、geq/ceq）
- [S18] ngspice 源码 `src/maths/ni/niconv.c`（NIconvTest：reltol·max+voltTol/abstol、NaN）
- [S19] ngspice 源码 `src/spicelib/devices/devsup.c`（DEVpnjlim/DEVlimvds/DEVfetlim）
- [S20] LTspice 官方 Help `op--findthedcoperatingpoint.htm`（Newton → gmin → source → pseudo transient）
- [S21] ngspice 手册 §15.3.5（.OP：gminsteps/srcsteps/optran/ramptime、Gillespie 源步进）
- [S22] HSPICE 手册 CAPOP=4 电荷守恒 MOS 电容模型（公开 PDF）— http://www.its.caltech.edu/~ee114/hspice_manual.pdf
- [S23] Ward, Dutton, *A charge-oriented model for MOS transistor capacitances*, IEEE J. Solid-State Circuits, 1978
- [S24] ngspice 手册 §16.10（OpenMP：器件求值并行、2/3 CPU、8 线程 2×、矩阵并行困难、num_threads 默认 2）
- [S25] ngspice 手册 §15.3.1（.AC：非线性器件在工作点线性化、noopac）
- [S26] ngspice 手册 §15.6.4（.FOUR：最后周期、9 次谐波、TMAX=period/100）
- [S27] ngspice 手册 §17.5.28（fft：linearize、specwindow 窗函数、2^N 零填充、FFTW-3）
