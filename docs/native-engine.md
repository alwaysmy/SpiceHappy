# 原生仿真引擎（v0.1）

> 状态：可用（M2）。入口 `spicehappy sim <netlist> -s native`。
> 目标不是复刻 TINA 的数值缺陷，而是用标准 MNA + 稳健稀疏 LU 得到可对拍的结果。
> 仍存在的缺陷与历史修复清单见 [`known-issues.md`](known-issues.md)。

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
| D | `D1 a 0 [model] [Is=.. N=.. BV=.. IBV=..]` | 指数模型 + BV/IBV 反向击穿 + Newton 限幅；参数白名单见 §1.3 |
| Q | `Q1 c b e [s] [model] [Is= Bf= Br=]` | Ebers-Moll；衬底节点忽略；只支持 NPN（白名单见 §1.3） |
| M | `M1 d g s b [model] [Vto= Kp= Lambda=]` | 固定平方律（无 Level/W-L/体效应；白名单见 §1.3） |

时域波形：`PULSE(v1 v2 td tr tf pw per)`、`SIN(vo va freq td theta phase)`、
`PWL(t1 v1 t2 v2 ...)`。`EXP/SFFM/AM` 明确报错。

`.model NAME TYPE (...)` 的白名单内参数可按实例参数覆盖；**白名单外参数默认
fail-closed**（见 §1.3，v0.13.2 起不再"warning 后继续按简化模型计算"）。

### 分析

| 卡片 | 支持 | 备注 |
|---|---|---|
| `.op` | ✅ | 工作点；未写分析卡时默认执行 |
| `.tran tstep tstop [tstart [tmax]] [UIC]` | ✅ | 固定步长（trap，首步 BE）；`tstart` 只裁剪输出窗口（采样 ≥ tstart），`tmax` 钳制步长（`min(tstep,tmax)`）；`UIC` 时电容初压/电感初流默认 0（可由 `.ic` 指定），t=0 采样取满足源/网络约束的一致性初值 |
| `.ic v(node)=x [i(L)=y …]` / `.nodeset v(node)=x` | ✅ | `.ic` = UIC 瞬态初值（电容初压由两端节点电压差决定、电感初流直接指定）；`.nodeset` = DC 工作点 Newton 初值猜测。未知节点/未知电感/非法语法/`.ic` 无 UIC 全部 fail-closed，详见 §1.2 |
| `.ac dec|oct|lin N fstart fstop` | ✅ | 线性器件 + D/Q/M 在 DC 工作点线性化后的低频小信号 AC（v0.13）；器件无电荷/电容项，高频滚降不建模 |
| `.four freq [var …]` | ✅ | 瞬态最后一整周期的 1–9 次谐波/THD 后处理，结果进 `measurements`（`four(v(out))_dc/_h1../_thd`）；不是通用 FFT 分析卡 |
| `.dc [lin] V1 start stop step` | ✅ | 单源线性扫描；指标 kind=`dc`（final/min/max/mean/rms），不产出 AC 指标 |
| `.noise/.tf/.pz` | ❌ | 明确报错，请用外部求解器 |
| `.control` | ❌ | 明确报错 |
| `.meas` | ✅ 常用子集 | tran/ac/dc 的 `MAX/MIN/AVG/RMS/FINAL/WHEN/FIND/TRIG-TARG`（含 `CROSS`/`LAST`），结果进 `SimResult.measurements`；不支持的类型 fail-closed，详见 §1.1 |
| `.subckt/.include/.lib` | ❌ | 明确报错，先展平或用外部求解器 |

**瞬态初值遵循 SPICE 语义**：默认先算直流工作点（电容已充电、电感有电流）；
`UIC` 才从初值起步：电容 0 V、电感 0 A（或由 `.ic` 指定，见 §1.2），独立源按 t=0 求值，
其余器件按 DC 求解——即 t=0 采样满足电路代数约束（5 V 源节点的 `v(in)` 是 5 V，而不是
全零状态）。
若"电容初值钉住"的方程奇异（例如去耦电容直接并在理想电压源两端、或同节点并联电容
造成冗余约束），t=0 采样退化为极短步长 BE 首步的极限（源值胜出、电容保持初值附近）
并在 `warnings` 里说明。这是与早期 Python 原型（总是零状态）不同的地方。

**`.tran` 输出窗口与步长**（与 SPICE 一致）：`tstart` 是**输出**起点——内部仍从 0 积分
（固定步长没有稳态捷径），但只保存 `t >= tstart` 的采样，波形指标（mean/rms/riseTime 等）
因此只覆盖 `[tstart, tstop]`；首个采样是第一个 ≥ tstart 的网格点。
`tmax` 是步长上限：固定步长引擎取 `dt = min(tstep, tmax)`（`tmax > tstep` 时无影响，
`tmax < tstep` 时才真正变细）。两者的典型用法：`.tran 10u 5m 1m 100u`（跳过前 1 ms 的
启动过程、输出步长 ≤100 µs）。`tstart >= tstop`、`tmax <= 0` 等非法值在解析期明确报错。

### 1.1 `.meas` 求值（原型，2026-10-20）

native 在分析完成后对 `RawFile` 求值网表里的 `.meas`/`.measure` 卡，产出与外部求解器
日志解析同形的标量测量（`SimResult.measurements`，source=`inline-meas`/`external-meas`），
CLI/MCP/HTTP 自动可见。语义复用 `measure.ts`（时间加权 AVG/RMS、dB/相位、AC 对数频率插值），
实现见 `src/core/native/meas.ts`。

| 类型 | tran | ac | dc | op | 说明 |
|---|---|---|---|---|---|
| `MAX` / `MIN` / `AVG` / `RMS` / `FINAL` | ✅ | ✅ | ✅ | ✅ | 支持 `FROM=`/`TO=` 窗口；AVG/RMS 是轴上的加权梯形积分（与 `metrics.mean/rms` 同一算法） |
| `WHEN <var>=<val>` | ✅ | ✅ | ✅ | ❌ | 返回轴上穿越位置；支持 `TD=`/`FROM=`/`TO=`/`RISE=n`/`FALL=n`/`CROSS=n`/`LAST` |
| `FIND <var> AT=<axis>` | ✅ | ✅ | ✅ | ❌ | 轴上插值（AC 在 log 频率上插值；相位先 unwrap 再插值） |
| `FIND <var> WHEN <var2>=<val>` | ✅ | ✅ | ✅ | ❌ | 先找 var2 的穿越，再取 var 在该轴位置的值 |
| `TRIG … TARG …` | ✅ | ✅ | ✅ | ❌ | 返回"目标穿越 − 触发穿越"；上升/下降/任意 + 序号 + `LAST`；`VAL=` 与 `=value` 两种写法都接受 |

表达式：`v(node)`、`i(source)`、差分 `v(a,b)`，以及 AC 包装 `mag()`/`abs()`、
`vdb()`/`db()`、`vp()`/`phase()`、`real()`、`imag()`（`vdb(out)` 简写等价 `vdb(v(out))`）。

示例（数值由 `tests/native-meas.test.ts` 固化；RC = 1 kΩ/1 µF，τ=1 ms）：

```
.meas tran vfinal FINAL v(out)                  # 4.966310 V (=5(1-e^-5))
.meas tran vavg AVG v(out)                      # 4.006688 = metrics.mean（逐位相同）
.meas tran t10 WHEN v(out)=0.5                  # 0.105422 ms（解析 τ·ln(5/4.5)=0.105361）
.meas tran trise TRIG v(out)=0.5 RISE=1 TARG v(out)=4.5 RISE=1   # 2.197204 ms（解析 2.197225）
.meas ac f3db WHEN mag(v(out))=0.7079           # 158.79 Hz（解析 159.155；dec-20 网格插值）
.meas ac gain_dc FIND mag(v(out)) AT=1          # 0.99998
```

失败策略：

- **不支持的类型/函数/变量、格式错误 → 直接报错（fail-closed）**：例如 `PP`/`INTEG`/
  `DERIV`/`PARAM`/未知变量/缺 `=`；错误消息列出支持集合、可用变量与原始卡片。
- 合法的测量但事件不存在（如 `WHEN v(out)=99`）→ 写 `warnings` 并省略该测量（与 ngspice
  "measure … failed and were excluded" 同精神），不会给出假值。
- 带类型前缀但与当前分析不符的 `.meas`（如 tran 运行里的 `.meas ac …`）由 `split.ts`
  归属到对应分析运行，这里跳过而不报错（不会重复求值）。
- 与真实 ngspice 对拍（`tests/native-meas.test.ts`）：tran 的 `vmax`/`vat`(`FIND AT=5m`)/
  `vavg`/`t10`、AC 的 `f3db`/`gain_dc` 在 1% 内一致。

**已知限制（对拍注意）**：ngspice 不支持 `FINAL`（其日志报 measure failed）；ngspice 的
`TRIG v(out)=0.5`（无 `VAL=`）会被本仓库 `ngspice-control` 改写破坏（既有工具问题，用
`VAL=` 形式可跑）；ngspice 的 TRIG/TARG 成功行形如 `trise = … targ= … trig= …`，
`parseNgspiceMeasLog` 目前不解析该尾缀（外部测量会缺失）。以上不影响 native 求值，
属外部日志解析/改写的既有边界，未在本次修改。

### 1.2 初始条件 `.ic` / `.nodeset` 与振荡器验证（2026-10-21）

#### 语法与语义

```spice
.ic v(out)=1 v(in)=0 i(L1)=1m      ; UIC 瞬态初值：节点电压 + 电感初流
.nodeset v(out)=0.7 v(base)=0.8    ; DC 工作点 Newton 初值猜测（只影响收敛路径/多解选择）
```

| 形式 | 作用 | 规则 |
|---|---|---|
| `.ic v(node)=x` | UIC 瞬态初值 | 电容初压 = 两端节点 `.ic` 电压差（未指定节点按 0 V）；无电容连接的节点给 warning（不会"悄悄生效"） |
| `.ic i(Lname)=y` | UIC 瞬态初值 | 电感初流；正方向 = 首节点→第二节点（与 MNA 支路电流一致）；native 扩展（ngspice 的 `.ic` 不支持 `i(L)`，会报 syntax error） |
| `.nodeset v(node)=x` | DC 初值猜测 | 换算成非线性器件初始结电压/端电压，只影响 Newton 收敛路径与多解选择，**不改变**唯一解；线性电路无效果 |

支持大小写混写、`=` 两侧空格、一行多条目、多行/`+` 续行累加。解析期 **fail-closed**：
未知节点、未知电感名、地节点电压、差分 `v(a,b)`、非法数值/未解析残留、`.nodeset i(...)`
全部直接报错（ngspice 对未知节点的 `.ic` 只是 warning 后忽略，native 不照抄这种静默行为）。
`.ic` 必须配 `.tran ... UIC`（无 UIC 报错并提示加 `UIC`；`.ic` 用于 `.op` 只给 warning）；
`.nodeset` 在 UIC 瞬态里不参与（warning）。

#### 实测：两个外部 LC/RC 振荡器

| 电路 | 起振方式 | 解析频率 | native | ngspice | 相对误差 |
|---|---|---|---|---|---|
| LC tank（L=1 mH, C=1 µF） | `.ic v(out)=1` + `.tran 10n 500u uic` | 5032.921 Hz | **5032.966 Hz** | 5032.966 Hz | native vs 解析 **+8.9e-6**；native vs ngspice < 1e-9 |
| LC tank（同上） | `.ic i(L1)=1` | 5032.921 Hz | 5032.966 Hz | n/a（ngspice `.ic` 不支持 `i(L)`） | 幅度 = I·√(L/C) = **31.6228 V**（实测 31.6228） |
| RC 相移（R=1 kΩ, C=10 nF ×3，理想 VCVS 反向增益 −29） | `.ic v(n1)=0.1` + `.tran 50n 1m uic` | 38984.84 Hz | **38983.43 Hz** | 38983.54 Hz | native vs 解析 **−3.6e-5**；vs ngspice **2.9e-6** |

- **无 `.ic` 的 UIC 对照**：两电路所有节点波形恒为 0（`max|v| = 0`，线性网络零初值无扰动）。
- 幅度只作 sanity check：LC tank 幅度与初值一致（理想无损）；RC 相移是临界线性振荡器，
  两引擎的数值阻尼/增益误差不同 → 幅度不参与对拍，只验证频率。
- 频率估计：25%–95% 窗口内的峰间距平均（对初相位不敏感），见 `tests/native-ic.test.ts`。

#### `.nodeset` 生效证据

| 场景 | 无 `.nodeset` | 有 `.nodeset` |
|---|---|---|
| 1 A 强制流过二极管（`v(d)≈0.83337 V`） | Newton **11 次**迭代 | 好初值 `v(d)=0.83` → **4 次**；差初值 `0.5` → 9 次；最终电压相同 |
| 交叉耦合 BJT 锁存器（两解） | 收敛到对称解 `c1=c2=1.132 V` | `v(c1)=5 v(c2)=0.2 v(b1)=0.8 v(b2)=0` → `0.073/4.614 V`；反号初值得到镜像解 `4.614/0.073 V` |

#### 范围声明（重要）

native 器件仍是简化模型：**二极管/BJT/MOS 没有结电容、扩散电荷、Early 效应等寄生物理**。
因此上面的验证只说明"**外部 LC/RC + 理想源/简化器件**能按解析频率起振"，**不代表**可用于
真实晶体管振荡器（Colpitts/皮尔斯/环形振荡器等依赖器件电容与跨导的设计）——后者的
起振条件/频率/幅度由器件寄生参数决定，native 不建模，外部求解器（LTspice/ngspice）仍是
正确工具。所有振荡器/`.ic` 结论仅限本文表格中的两个电路与参数。

#### 模型参数支持矩阵（A2 / v0.13.2 起：默认 fail-closed）

**白名单：只有下列参数真正进入 native 方程**（其余一律视为未建模）：

| 模型族 | 支持的 `.model` 参数 | 说明 |
|---|---|---|
| D（二极管） | `Is`, `N`, `BV`, `IBV` | 指数模型 + 连续反向击穿 knee |
| Q（仅 NPN） | `Is`, `Bf`, `Br` | Ebers-Moll；衬底节点忽略；PNP 极性 fail-closed |
| M（仅 NMOS） | `Vto`, `Kp`, `Lambda` | 固定平方律；PMOS 极性 fail-closed |

**默认 fail-closed 矩阵**（任何分析 `.op` / `.dc` / `.tran` / `.ac` 一致处理；错误信息列出
模型名、参数名、影响类别、分析类型，并指路 LTspice/ngspice 与离线开关）：

| 未支持参数（示例，非全部） | 所属 | 影响 | 默认行为 |
|---|---|---|---|
| `CJO`/`CJ`/`CJSW`/`TT`/`TR`/`TF`/`FC`/`PE`/`MJ`/`MJSW`/`XC` | D/Q/M | 器件电容/电荷/渡越时间 → AC/TRAN 动态 | **error** |
| `RS`/`RD`/`RSH`/`RB`/`RC`/`RE` | D/Q/M | DC 导通电阻/增益 | **error** |
| `VAF`/`VAR`/`GAMMA`/`PHI`/`IKF`/`IKR`/`ISE`/`NE`/`NK`/`ISC`/`NC` | Q/M | Early 效应/体效应/大注入 | **error** |
| `W`/`L`/`AD`/`AS`/`PD`/`PS` | M | 几何/面积（未乘入电流） | **error** |
| `LEVEL` | M | 模型级别选择（native 固定平方律，不解析 Level） | **error** |
| 实例级 `TEMP`/`DTEMP`/`m`/`area`/`off` | 实例 | 实例温度/面积/并联数 | **error** |
| `TNOM`/`XTI`/`EG`/`XTB` | D/Q/M | 温度标注（温度依赖未实现，不影响本次数值） | **warning**（列入本矩阵，不改变结果） |
| 其他未知参数 / 未知模型类型 | — | 无法判断语义 | **error** |

- **实例级参数**：只允许对白名单参数做实例覆盖（如 `Q1 ... Is= Bf=`，历史文档行为）；
  其余实例参数（`TEMP`/`m`/`area`/`W`/`L` 等）默认 error。
- **入口**：`parseNativeNetlist`（默认严格解析）+ `runNativeAnalysisOn`（按分析类型二次校验，
  防止调用方先 lenient 解析绕过）；两处都会给出可操作错误。
- **离线诊断开关**（**结果不可交付**）：`allowUnsupportedModelParams` →
  CLI `spicehappy sim <netlist> -s native --allow-unsupported-model-params`；
  HTTP `POST /sim { nativeOptions: { allowUnsupportedModelParams: true } }`；
  MCP `sim_run { allowUnsupportedModelParams: true }`。开启后降级为 warning，并在结果
  `warnings` 中写 `NON-DELIVERABLE: ...`（benchmark/回归/发布禁用）。
- **迁移**：旧网表若含上表 error 类参数会开始报错——删/改模型参数、换 LTspice/ngspice，
  或仅在离线诊断时显式开关。A2 实测受影响的仓库 benchmark：`bench/solver-comparison`
  的 `mos_inverter`、`mos_diffpair` 与 `bench/complex-scenarios` 的 `boost_open_loop`
  （均因 `NMOS(Level=1 ...)`），留给 Lead 重跑 benchmark 时处理，不伪造 native 结果。
- **温度**：温度依赖仍未实现；`.temp` / `.options temp` 只要不是 27 °C 就
  **显式 fail-closed**（旧版静默按 27 °C 计算，独立审计实测 100 °C 二极管 VF 偏差 21.2%）。
- **缺省 IBV**：SPICE 默认 `IBV=1e-3`；v0.12 修正了旧版误用 `IS` 的静默错误
  （`D(BV=5.1)` 无 IBV 时 5.7919 V → 5.14087 V，与 ngspice 一致）。
- **极性**：native 只支持 NPN/NMOS；`.model PNP` / `PMOS` 显式 fail-closed（旧版会
  静默按 NPN/NMOS 计算，结果严重错误）。
- **齐纳收敛**：连续 BV/IBV knee；瞬态 Newton 从 DC 工作点初始化、limiter 0.2 V、
  迭代预算 300；`.op/.dc(0→10)/.tran` 均有 `tests/native-zener.test.ts` 回归，参数
  fail-closed 有 `tests/native-model-params.test.ts` 回归。

### 指标种类（`metrics.plots[].kind`）

plotname 分类是显式的（白名单 + 词边界），不是子串匹配：`ac` / `dc` / `tran` /
`op` / `noise` / `other`。`.dc` 的指标走实数波形语义（final/min/max/mean/rms），
`riseTime1090` 恒为 null（横轴是扫描变量）。跨求解器比较只配对同 kind 的 plot。

## 2. 数值实现

- MNA 装配；电压源/VCVS/CCVS/电感使用额外支路行。
- 非线性：阻尼 Newton（结点电压每步限幅 0.2 V），收敛判据 `max|Δv| < 1e-8`。
- 瞬态：固定步长；`trap` 为默认，首步用 BE 起步；线性电路矩阵不变时复用 LU。
- AC：复数 MNA；线性器件 + D/Q/M 在 DC 工作点线性化的实电导/跨导（v0.13），无器件电荷/电容项。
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
| `.meas`（native↔ngspice） | tran `vmax/vavg/t10/FIND AT`、ac `f3db/gain_dc` 1% 内一致（`tests/native-meas.test.ts`） |
| LC tank 振荡（`.ic v(out)=1`, UIC） | 频率 native 5032.966 Hz vs ngspice 5032.966 Hz（解析 5032.921；相对差 <1e-9） |
| RC 相移振荡（`.ic v(n1)=0.1`, UIC） | 频率 native 38983.43 Hz vs ngspice 38983.54 Hz（相对差 2.9e-6；解析 38984.84） |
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
  --analysis ".tran 10u 5m uic" \
  --runs 1000 --seed 7 \
  --measure "v(out):final" \
  --spec "4.8:5.0"
```

- 示例是 RC 充电：`uic` 让电容从 0 V 起充。若网表本身用 PULSE 源做阶跃，
  且不希望强制初值，可按需去掉 `uic`；DC 源 + 无 `uic` 的瞬态会从已充满的
  工作点开始，`final` 恒为电源值，MC 结果没有意义。
- 容差是相对值：`0.01` = ±1%；`normal` 时按 3σ 处理；
- 采样：`--sampling mc`（默认）或 `lhs`；同一 seed 完全可复现；
- 测量：`final/max/min/mean/rms/riseTime1090`（瞬态/OP）或
  `bw3dB/peakGainDb/dcGainDb/unityGainFreq/phaseAtBw`（AC）；
- 统计：mean/std(ddof=1)/min/max/p1/p5/p50/p95/p99；给了 `--spec` 就输出 yield；
- 失败的样本计入 `failed` 并给出首个错误，不会静默变成 0。

实测（DC 分压器 4000 样本，R1/R2 ±1%，seed=7）：本引擎 mean=6.66674、std=0.018214、yield=80.65%（规范 6.64–6.69 V）；独立解析（二维偏差积分）σ=0.018145、yield=80.71%，抽样误差内一致。

> 口径注记：v0.2.0 文档曾引用 tina-re Python 原型的 `std=0.01830 / yield 80.1%`，那不是本引擎实测；两者差异在抽样噪声内，但引用时应使用上面本引擎/解析的数字。

## 7. 明确不做（v0.1 基线；后续已落地项以 §1 为准）

- 层次化子电路、`.include/.lib` 文件加载。
- 非线性器件的**高频** AC：v0.13 起支持 D/Q/M 在 DC 工作点线性化后的低频小信号；
  器件无电荷/电容模型，高频滚降与寄生不建模（见 §1）。
- `.meas` 只支持 §1.1 的常用子集：`PP`/`INTEG`/`DERIV`/`PARAM`/`PERIOD` 等类型、
  层次化/参数表达式、`.meas` 相互引用均 fail-closed（明确报错）。
- `.noise/.tf/.pz`、`.control`。
- 自适应步长/LTE 控制；瞬态是固定步长。
- 传输线、开关、JFET、耦合电感、行为源。
- **器件寄生**：二极管/BJT/MOS 无结电容/扩散电荷/RS/Early/体效应；因此 `.ic` 振荡器验证
  只覆盖外部 LC/RC（§1.2），真实晶体管振荡器仍不在可信范围。
- `.ic` 只支持 `v(node)`/`i(Lname)` 且必须配 UIC；`.nodeset` 只支持 `v(node)`；
  差分 `v(a,b)`、参数表达式与未列出的 `.ic` 形式 fail-closed。

这些路径全部 **fail-closed**：给出可执行的错误信息，不会静默近似。

## 8. 代码位置

| 文件 | 作用 |
|---|---|
| `src/core/native/netlist.ts` | 网表/器件/模型/波形解析（保留 `.meas`；`.ic`/`.nodeset` 解析与 fail-closed 校验） |
| `src/core/native/circuit.ts` | MNA 装配、Newton、DC/TRAN/AC（UIC 初值、nodeset 初值猜测） |
| `src/core/native/analyze.ts` | 分析卡 → 引擎 → RawFile/metrics + `.meas` 求值接线 |
| `src/core/native/meas.ts` | `.meas` 解析/求值（tran/ac/dc 常用子集，fail-closed） |
| `src/core/native/montecarlo.ts` | MC/LHS 采样、统计、良率 |
| `src/core/native/backend.ts` | WASM/稠密后端选择 |
| `src/core/sim/sparse-solver.ts` | SparseSolver 接口、WASM 加载、稠密回退 |
| `src/core/sim/contract.ts` | `SimRequest/SimResult` |
| `src/core/sim/split.ts` | 分析拆分与 `.meas` 归属 |
| `src/core/sim/execute.ts` | 任务矩阵、并行、结果合并（native `.meas` → `measurements`） |
| `wasm/sparse_solver.cpp` | Eigen SparseLU C ABI（实数 + 复数） |
| `scripts/bench-native.ts` | 规模基准 |
