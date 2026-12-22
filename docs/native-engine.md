# 原生仿真引擎（v0.1）

> 状态：可用（M2）。入口 `spicehappy sim <netlist> -s native`。
> 目标不是复刻 TINA 的数值缺陷，而是用标准 MNA + 稳健稀疏 LU 得到可对拍的结果。
> 仍存在的缺陷与历史修复清单见 [`known-issues.md`](known-issues.md)。

## 1. 能力边界

### 器件

| 器件 | 语法 | 说明 |
|---|---|---|
| R | `R1 a b 1k` / `R1 a b R=1k` | 支持 `R=val` 赋值；0 Ω 跳线自动钳位为 `1e-6 Ω` |
| C | `C1 a b 1u` | 瞬态用 BE/梯形积分 |
| L | `L1 a b 1m` | 瞬态/直流有支路电流 |
| V / I | `V1 a 0 5`、`V1 a 0 AC 1` | 直流值 + 交流幅值/相位 + 时域波形 |
| K | `K1 L1 L2 0.8` | 互感耦合电感（`M = k·sqrt(L1·L2)`，支持正/负耦合与多绕组，AC & 瞬态） |
| T | `T1 p1 p2 p3 p4 Z0=50 TD=10n` | 无损传输线（Branin 时域延迟线 + 频域精确 ABCD 矩阵 AC） |
| E / G | `E1 out 0 in 0 100k` / `VALUE={...}` / `TABLE` / `POLY(n)` | VCVS / VCCS；支持通用表达式 `VALUE={...}`、`TABLE`、`IF`、`LIMIT` 与 `POLY(n)` 降阶 |
| F / H | `F1 a 0 V1 2` / `POLY(n)` | CCCS / CCVS，控制源必须是 V/E/H/L；支持 `POLY(n)` 降阶 |
| B | `B1 out 0 V=0.5*V(in)^2` / `I=...` | 通用非线性行为电压/电流源（支持 `time`、`ddt()`、`idt()`/`sdt()` 与数值雅可比 AC 小信号线性化、DC 与瞬态） |
| S / W | `S1 a b c d SWMOD` / `W1 a b Vctrl ISWMOD` | 平滑压控/流控开关（支持 `Vt`/`Vh`/`Ron`/`Roff` 及反转 `Ion < Ioff`） |
| D | `D1 a 0 [model] [Is/N/BV/IBV/Rs/Cjo/Vj/M/Tt/Fc]` | 指数模型 + BV/IBV 击穿 + 串联电阻 `Rs` 展开 + SPICE3 电荷守恒结电容/渡越时间（AC & 瞬态） |
| Q | `Q1 c b e [s] [model] [Is/Bf/Br/Vaf/Nf/Nr]` | Ebers-Moll + Forward Early（`Vaf`）+ `Nf`/`Nr`；完整支持 **NPN & PNP** 极性 |
| M | `M1 d g s b [model] [Level=1 Vto/Kp/Lambda/W/L/Gamma/Phi]` | Shichman-Hodges Level 1 + `W`/`L` 缩放 + `Gamma`/`Phi` 体效应 + 源漏反转对称；支持 **NMOS & PMOS** 及 LTspice 3 端 `VDMOS` 降阶 |
| J / Z | `J1 d g s NJFMOD [area] [AREA=a] [M=m]` / `Z1 d g s NMFMOD` | JFET（**NJF & PJF**）与 GaAs MESFET（**NMF & PMF**），含 SPICE3f5 `CGS`/`CGD`/`PB`/`FC`（`m=0.5`）栅结耗尽电容（TNOM 下，AC & 瞬态）及 `AREA`/`M` 缩放 |
| A | `A1 in1 in2 0 0 0 qb q 0 AND Vhigh=5 Vlow=0` | LTspice 数字门原语（`BUF`/`INV`/`AND`/`OR`/`XOR`/`SCHMITT`，标准 8 引脚顺序 `in1..in5, qbar, q, com`），经方言层平滑降阶为行为源 |

时域波形：`PULSE(v1 v2 td tr tf pw per)`、`SIN(vo va freq td theta phase)`、
`PWL(t1 v1 t2 v2 ...)`、`EXP(v1 v2 td1 tau1 td2 tau2)`、`SFFM(vo va fc mdi fs)`。`AM` 明确报错。

`.model NAME TYPE (...)` 的白名单内参数可按实例参数覆盖；**白名单外参数默认
fail-closed**（见 §1.3，v0.13.2 起不再"warning 后继续按简化模型计算"）。

### 分析

| 卡片 | 支持 | 备注 |
|---|---|---|
| `.op` | ✅ | 工作点；未写分析卡时默认执行 |
| `.tran tstep tstop [tstart [tmax]] [UIC] [startup]` | ✅ | 默认 LTE 自适应步长（支持 `.options method=trap\|modtrap\|gear\|be` + 断点锁定 + 步长折半重试，也支持固定步长）；`tstart` 只裁剪输出窗口（采样 ≥ tstart），`tmax` 钳制最大步长；`UIC` 时电容初压/电感初流默认 0（可由 `.ic` 指定），`startup` 复用 LTspice 语义（独立直流源在 `0→20 µs` 线性爬坡并从零初态起步，等价 `UIC`） |
| `.fra [startup]` | ✅ | LTspice 24 兼容的时域频率响应分析（`@` 注入源 / `&` 探针、`dec/oct/lin/flist/fcoarse`、分段 `nmax`、斜坡 `pp`、环路增益/输出阻抗与相位/增益裕度） |
| `.ic v(node)=x [i(L)=y …]` / `.nodeset v(node)=x` | ✅ | `.ic v(node)=x` 同时支持无 UIC（DC 瞬态初值 Norton 钳位）与 `UIC`（电容初压由两端节点电压差决定）；`.ic i(L)=y` 仅支持 `UIC`（无 UIC 时 fail-closed）；`.nodeset` = DC 工作点 Newton 初值猜测，详见 §1.2 |
| `.ac dec|oct|lin N fstart fstop` | ✅ | 线性器件（含 `K` 互感、`T` 精确频域传输线）+ D/Q/M/J/Z/S/W/B 在 DC 工作点线性化小信号 AC（含 D `Cjo/Vj/M/Fc/Tt`、Q `Cje/Cjc/Tf/Tr`、M Meyer/结电容、J/Z `Cgs/Cgd/Pb/Fc`） |
| `.four freq [var …]` | ✅ | 瞬态最后一整周期的 1–9 次谐波/THD 后处理，结果进 `measurements`（`four(v(out))_dc/_h1../_thd`）；不是通用 FFT 分析卡 |
| `.dc [lin] src1 start stop step [src2 start2 stop2 step2]` | ✅ | 单源、`TEMP` 温度扫描与 2D 嵌套线性扫描（支持 `source×source`、`source×TEMP`、`TEMP×source`）；指标 kind=`dc`（final/min/max/mean/rms），不产出 AC 指标 |
| `.tf outVar inSrc` | ✅ | DC 小信号传递函数（`transfer_function`、输入阻抗 `input_impedance`、输出阻抗 `output_impedance`，支持电压/电流输入输出与差分 `v(a,b)`） |
| `.noise v(out[,ref]) inSrc dec|oct|lin N fstart fstop [pts_per_summary]` | ✅ | 伴随 AC 噪声分析（输出/等效输入噪声谱密度 `onoise_spectrum`/`inoise_spectrum` 与梯形积分 RMS 总噪声，含电阻热噪声、`noiseless` 排除及 D/Q/M/J/Z 散粒与 `KF`/`AF` 闪烁噪声） |
| `.pz` | ❌ | 明确报错，请用外部求解器 |
| `.control` | ❌ | 明确报错 |
| `.meas` | ✅ 常用子集 | tran/ac/dc 的 `MAX/MIN/AVG/RMS/FINAL/WHEN/FIND/TRIG-TARG`（含 `CROSS`/`LAST`），结果进 `SimResult.measurements`；不支持的类型 fail-closed，详见 §1.1 |
| `.subckt / X / .param / .func / .include` | ✅ | 递归子电路展平（局部节点/器件/F/H/局部 `.model`/`PARAMS:`）、`.func` 内联与 `{expr}` 求值；提供 `baseDir`（或通过网表路径运行）时支持 `.include`/`.lib` 外部库展开 |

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
`.ic v(node)=x` 同时支持无 UIC（瞬态 DC 工作点 Norton 钳位）与 `.tran ... UIC`；`.ic i(L)=y` 必须配 `.tran ... UIC`（无 UIC 报错并提示加 `UIC`；`.ic` 用于 `.op` 只给 warning）；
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

原生引擎现已实现二极管（`Rs`/`Cjo`/`Vj`/`M`/`Fc`/`Tt`）、BJT Gummel-Poon（含 `Cje`/`Cjc`/`Tf`/`Tr` 与 `Rb`/`Rc`/`Re`）、MOSFET Level-1 Meyer/结电容与 JFET/MESFET `Cgs`/`Cgd`（见 §1.3），但 **BSIM/MOS Level≥2 与更精细的射频封装/衬底寄生仍未原生支持**——依赖先进工艺紧凑模型的高频电路仍应使用外部求解器（LTspice/ngspice）。

### 1.3 模型参数支持矩阵（默认 fail-closed，与 `src/core/native/netlist.ts` 同步）

**白名单：只有下列参数真正进入 native 物理方程**（其余未支持参数一律 fail-closed，不再静默忽略）：

| 模型族 | 支持的 `.model` 参数 | 说明 |
|---|---|---|
| D（二极管） | `Is`, `N`, `BV`, `IBV`, `Rs`, `Cjo`, `Vj`, `M`, `Tt`, `Fc`, `Tnom`, `Xti`, `Eg`, `Kf`, `Af` | 指数模型 + 连续反向击穿 + `Rs` 内部串联电阻展开 + SPICE3 电荷守恒结电容/渡越时间（AC & 瞬态）+ 温度缩放 + 散粒/闪烁噪声 |
| Q（**NPN & PNP**） | `Is`, `Bf`, `Br`, `Vaf`, `Var`, `Ikf`, `Ikr`, `Ise`, `Ne`, `Isc`, `Nc`, `Nf`, `Nr`, `Rb`, `Rc`, `Re`, `Cje`, `Vje`, `Mje`, `Cjc`, `Vjc`, `Mjc`, `Fc`, `Tf`, `Tr`, `Itf`, `Vtf`, `Xtf`, `Tnom`, `Xti`, `Eg`, `Xtb`, `Kf`, `Af` | Gummel-Poon（含 Early/大注入/非理想复合/`Rb`/`Rc`/`Re`/结电容与渡越时间/温度缩放/散粒与闪烁噪声）；完整支持 NPN & PNP 极性 |
| M（**NMOS & PMOS / VDMOS**） | `Level=1`, `Vto`, `Kp`, `Lambda`, `W`, `L`, `Ld`, `Gamma`, `Phi`, `Tox`, `Cgso`, `Cgdo`, `Cgbo`, `Cbd`, `Cbs`, `Pb`, `Mj`, `Fc`, `Is`, `Rd`, `Rs`, `Tnom`, `Kf`, `Af`（及 VDMOS 参数） | Shichman-Hodges Level 1 + `W`/`L` 几何缩放 + `Gamma`/`Phi` 体效应（含 `gmb`）+ `Rd`/`Rs` 内部串联电阻展开 + Meyer/结电容 + 温度缩放 + 沟道热/闪烁噪声（NLEV=2）+ LTspice VDMOS |
| J / Z（**NJF/PJF/NMF/PMF**） | `Vto`, `Beta`, `Lambda`, `Alpha`, `B`, `Is`, `Rd`, `Rs`, `Pb`, `Cgs`, `Cgd`, `Fc`, `Tnom`, `Betatce`, `Vtotc`, `Kf`, `Af` | Shichman-Hodges JFET / Statz MESFET + `Rd`/`Rs` 寄生电阻 + SPICE3f5 `Cgs`/`Cgd`/`Pb`/`Fc`（`m=0.5`）栅结电容（AC & 瞬态）+ 全量温度缩放（`Vto`/`Beta`/`Is`/`Pb`/`Cgs`/`Cgd`）+ 沟道热/闪烁噪声 + 实例 `AREA`/`M` 缩放 |

**默认 fail-closed 矩阵**（任何分析 `.op` / `.dc` / `.tran` / `.ac` / `.tf` / `.noise` 一致处理；错误信息列出
模型名、参数名、影响类别、分析类型，并指路 LTspice/ngspice 与离线开关）：

| 未支持参数（示例，非全部） | 所属 | 影响 | 默认行为 |
|---|---|---|---|
| `CJSW`/`MJSW`/`PB`/`MJ` 侧壁电容与 `AD`/`AS`/`PD`/`PS` | M | 源漏扩散区面积/周长寄生 | **error** |
| `RSH` | M | MOS 方块电阻（D `Rs`、Q `Rb/Rc/Re`、普通 Level-1 M `Rd/Rs` 与 J/Z `Rd/Rs` 已支持） | **error** |
| `LEVEL ≠ 1`（如 Level 2/3、BSIM） | M | 高阶 MOSFET 紧凑模型（未启用 `importCompactModels` 时） | **error** |
| 实例级 `TEMP`/`DTEMP`/`off`；非 J/Z 的 `m`/`area` | 实例 | 实例温度/面积/并联数（注：J/Z 已支持正数 `AREA`/`M`，D/Q/M 实例级 `m`/`area` 仍 error） | **error** |
| `VCEO`/`ICRATING`/`MFG`/`VPK`/`IAVE`/`TYPE` | D/Q/M/J/Z | 器件手册标注（不影响 DC/AC/TRAN/NOISE 方程） | **warning**（列入本矩阵，不改变结果） |
| 其他未知参数 / 未知模型类型 | — | 无法判断语义 | **error** |

- **实例级参数**：允许白名单参数（含 MOS `W`/`L` 与 J/Z 正数 `AREA`/`M`）的实例覆盖；其余实例参数（`TEMP`/`DTEMP`/`off`、非正 `AREA`/`M` 等）默认 error。
- **入口**：`parseNativeNetlist`（默认严格解析）+ `runNativeAnalysisOn`（按分析类型二次校验，防止调用方先 lenient 解析绕过）。
- **离线诊断开关**（**结果不可交付**）：`allowUnsupportedModelParams` →
  CLI `spicehappy sim <netlist> -s native --allow-unsupported-model-params`；
  HTTP `POST /sim { nativeOptions: { allowUnsupportedModelParams: true } }`；
  MCP `sim_run { allowUnsupportedModelParams: true }`。开启后降级为 warning，并在结果 `warnings` 中写 `NON-DELIVERABLE: ...`（benchmark/回归/发布禁用）。
- **温度**：已支持 `.temp` / `.options temp=<T>`（含 `{expr}` 与 `.param` 延迟求值）对 R（`TC1`/`TC2`）、D、Q、M、J/Z（含 `Vto`/`Beta`/`Is`/`Pb`/`Cgs`/`Cgd`）的温度缩放。
- **缺省 IBV**：SPICE 默认 `IBV=1e-3`（与 ngspice 一致）。
- **齐纳与强非线性收敛**：连续 BV/IBV knee + 四级 DC 收敛（Newton `pnjlim`/`fetlim` → Gmin stepping → Source stepping → PTC），详见 §9；回归见 `tests/native-zener.test.ts`、`tests/native-model-params.test.ts` 与 `tests/native-robustness.test.ts`。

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

> 回归门禁：`npm run bench:native` 已固化 `examples/regression/` 全部 **35 个电路**（覆盖线性、非线性、开关电源、斩波器、开关电容、LIA、10 类 SPICE3 负向案例与 5 类真实分立器件/子电路/MAX44246 宏模型），自动与 ngspice / LTspice 交叉对拍并检验 200 样本 LHS 正态蒙特卡洛。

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

- 示例是 RC 充电：`uic` 让电容从 0 V 起充。若网表本身用 PULSE 源做阶跃，且不希望强制初值，可按需去掉 `uic`；DC 源 + 无 `uic` 的瞬态会从已充满的工作点开始，`final` 恒为电源值，MC 结果没有意义。
- 容差是相对值：`0.01` = ±1%；`normal` 时按 3σ 处理；
- 采样：`--sampling mc`（默认）或 `lhs`；同一 seed 完全可复现；
- 测量：`final/max/min/mean/rms/riseTime1090`（瞬态/OP）或
  `bw3dB/peakGainDb/dcGainDb/unityGainFreq/phaseAtBw`（AC）；
- 瞬态 `mean/rms` 与单次分析共用输出时间轴上的梯形积分，分别对电压/电压平方积分；`.ic` 必须配合 `.tran ... UIC`。网表文件中的相对 `.include/.lib` 从网表目录解析；
- 统计：mean/std(ddof=1)/min/max/p1/p5/p50/p95/p99；给了 `--spec` 就输出 yield；
- 失败的样本计入 `failed` 并给出首个错误，不会静默变成 0。

CLI 使用串行 `runMonteCarlo`。库接口 `runMonteCarloParallel(req, { workers: 2 })` 先在主线程展开依赖并按 seed 采样，再把同一份已解析网表与有序样本分片交给 worker。以 `workersUsed` 核实实际并行度：默认少于 64 次或每个 worker 少于 16 次时减少并行度，无法跨线程复制的自定义求解器工厂回落串行并发出警告。主线程已选用 WASM 时，worker 必须成功加载同一后端，否则整批报错。

实测（DC 分压器 4000 样本，R1/R2 ±1%，seed=7）：本引擎 mean=6.66674、std=0.018214、yield=80.65%（规范 6.64–6.69 V）；独立解析（二维偏差积分）σ=0.018145、yield=80.71%，抽样误差内一致。

> 口径注记：v0.2.0 文档曾引用 tina-re Python 原型的 `std=0.01830 / yield 80.1%`，那不是本引擎实测；两者差异在抽样噪声内，但引用时应使用上面本引擎/解析的数字。

## 7. 明确不做（仍 fail-closed 的边界，与 `NATIVE_CAPABILITIES` 同步）

> 注：`.subckt`/`.param`/`.func`/`.include`、非线性 AC 小信号、LTE 自适应瞬态、通用器件（`K`/`T`/`J`/`Z`/`S`/`W`/`B`/`A`/`VDMOS`/`POLY(n)`）、`EXP`/`SFFM` 波形以及二极管 `Rs`/`Cjo`/`Tt` + BJT `PNP`/`Vaf` + MOS `PMOS`/`Level=1`/`W`/`L`/`Gamma`/`Phi` **均已落地**（详见 §1、§1.3、§9）。当前仍明确不做并保持 fail-closed 的边界如下：

- `.meas` 支持 §1.1 的常用子集（`MAX`/`MIN`/`PP`/`AVG`/`RMS`/`INTEG`/`FINAL`/`WHEN`/`FIND`/`DERIV`/`TRIG-TARG`）；`PARAM`/`PERIOD`、无 `=` 写法的 `FROM 1 TO 10` 及 `.meas` 相互引用均 fail-closed（使用 `-s auto` 时自动切至外部求解器）。
- `.pz` / `.control`（`.tran ... startup`、`.tf`、`.noise`、`.fra` 均已原生支持；`.step` 支持 `.step param ...` 与 `.step temp ...` 线性/`list`/`oct`/`dec` 扫描；温度扫描亦可通过 `.dc TEMP` 支持；`.dc` 仅支持 1D/2D 线性扫描，不支持 `oct`/`dec` 或 ≥3D 嵌套）。
- `AM` 调幅时域波形（`PULSE`/`SIN`/`PWL`/`EXP`/`SFFM` 已支持）。
- 高阶器件物理：默认模式下的 MOS `Level ≠ 1`（BSIM/Level 2/3 默认 fail-closed；显式开启 `importCompactModels: true` 时可降阶为 Level-1 近似并输出告警）、普通 Level-1 MOS 方块电阻 `RSH` 与侧壁电容 `CJSW`/`MJSW`、实例级 `TEMP`（`.temp`、D `Rs`/`Cjo`/`Tt`、BJT `Rb`/`Rc`/`Re`/`Ikf`/`Ikr`/`Cje`/`Cjc`/`Tf`/`Tr`、普通 Level-1 MOS `Rd`/`Rs` 与 Meyer/结电容、LTspice `VDMOS` 含 `Rd`/`Rs`/`Rg`/`Rb` 与 J/Z `Rd`/`Rs`/`Cgs`/`Cgd` 均已原生支持）。
- `.ic` 只支持 `v(node)`（无 UIC 支持 Norton 钳位，有 UIC 设电容初压）与 `i(Lname)`（必须配 `UIC`，无 UIC 时 fail-closed）；`.nodeset` 只支持 `v(node)`；差分 `v(a,b)` 与未列出的 `.ic` 形式 fail-closed。

这些路径全部 **fail-closed**：给出可执行的错误信息，不会静默近似；使用 `-s auto` 时会自动路由至 LTspice / ngspice。

## 8. 代码位置

| 文件 | 作用 |
|---|---|
| `src/core/native/netlist.ts` | 网表/器件/模型/波形解析（保留 `.meas`；`.ic`/`.nodeset` 解析与 fail-closed 校验） |
| `src/core/native/circuit.ts` | 电路拓扑编译、MNA 骨架与求解器调度 |
| `src/core/native/devices.ts` | D/Q/M/J/Z/S/W 器件物理评估与结压限幅 |
| `src/core/native/dc-solver.ts` | 四级 DC 收敛（Newton → Gmin → Source stepping → PTC）与 DC 扫描 |
| `src/core/native/tran-solver.ts` | 固定步长/LTE 自适应瞬态、断点锁定、Branin 传输线与互感推进 |
| `src/core/native/ac-solver.ts` | 复数 MNA 装配、非线性工作点小信号线性化、互感与传输线频域求解 |
| `src/core/native/behavioral.ts` | `B`/`E`/`G` 非线性表达式求值（`TABLE`/`IF`/`LIMIT`）与数值雅可比 |
| `src/core/native/dialect.ts` | 通用 SPICE 方言降阶（`.func`、`POLY(n)`、`VDMOS`、`A`-device、可选 BSIM 降阶） |
| `src/core/native/analyze.ts` | 分析卡 → 引擎 → RawFile/metrics + `.meas` 求值接线 |
| `src/core/native/meas.ts` | `.meas` 解析/求值（tran/ac/dc 常用子集，fail-closed） |
| `src/core/native/montecarlo.ts` | MC/LHS 采样、统计、良率 |
| `src/core/native/backend.ts` | WASM/稠密后端选择 |
| `src/core/sim/sparse-solver.ts` | SparseSolver 接口、WASM 加载、稠密回退 |
| `src/core/sim/contract.ts` | `SimRequest/SimResult` |
| `src/core/sim/split.ts` | 分析拆分与 `.meas` 归属 |
| `src/core/sim/execute.ts` | 任务矩阵、并行、结果合并（native `.meas` → `measurements`） |
| `src/core/native/tf-noise-solver.ts` | `.tf` 传递函数与伴随 `.noise`（热/散粒/闪烁噪声）求解器 |
| `src/core/native/fra-solver.ts` | LTspice 24 兼容时域频率响应分析（`@`/`&`/`.fra`） |
| `wasm/sparse_solver.cpp` | SuiteSparse KLU 2.3.6 WASM（默认，含融合分解求解与零拷贝 NR MOSFET 内核）+ Eigen 3.4.0 回退 C ABI |
| `scripts/bench-native.ts` | 规模基准 |


## 9. 收敛算法、SPICE3 语法兼容与 Verilog/SV 数字端口联仿

### 9.1 四级 DC 收敛与 LTE 自适应瞬态
- **四级 DC 工作点收敛**：直解 Newton（SPICE3 `pnjlim`/`fetlim` 结压限幅）→ Gmin stepping → Source stepping → Stage 4 伪瞬态延拓（PTC，Pseudo-Transient Continuation），覆盖强滞回锁存器、高增益差分级与陡峭齐纳击穿电路。
- **LTE 自适应瞬态与断点锁定**：统一稠密与稀疏（`RealFastPattern`）二阶差分 LTE 自适应瞬态，支持 `.options method=trap|modtrap|gear|be`、自动锁定所有 `PULSE`/`PWL` 跳变断点、硬切换首步 BE 阻尼与步长折半重试，最终精确插值回 `.tran` 输出网格（保持 `.meas`/`.four` 契约不变）。
- **零分配稠密 LU 与 WASM KLU 稀疏路径**：中小电路启用零分配稠密 LU 快速路径，并按运行期求解器能力（`supportsNrSemiStepKernel` / `supportsNrMosStepKernel`）与器件族分层切换至 WASM SuiteSparse KLU 2.3.6 驻留 NR 内核（`slu_nr_mos_*` / `slu_nr_semi_*`，含 MOSFET Meyer/结电容）：含简单 Level-1 MOS 回路 `N > 4`、纯 Diode/BJT 回路 `N > 12` 直接进 WASM 驻留 NR，其余非线性/不连续源回路维持 `N > 64`；Phase 5A 起统一稀疏自适应瞬态已完整覆盖 `S`/`W`/`B`/`K`/`T` 器件，并引入 VACASK 风格 KCL 电流残差收敛判据。

### 9.4 工程经验与数值收敛排坑录（Phase 0–5B 审计沉淀）
本节记录 Phase 0–5B 双模型审计（DeepSeek + GPT）与基准对拍中暴露并修复的关键数值与工程坑，供后续迭代防回归：
1. **单例 Scratch 缓冲别名污染**：`evalMosLevel1`（`MOS_L1_SCRATCH`）、`evalSmoothSwitch`（`SW_EVAL_SCRATCH`）与 `evalBehavioralMna` 使用模块级单例对象避免 GC 分配；若同一函数内连续调用两次并比较前后结果（如 KCL 电流残差判据对比旧/新状态），第二次调用会原地覆写第一次返回值。**原则**：在二次调用前必须将标量字段与线性化增量拷贝到局部变量。
2. **行为源与体二极管 KCL 残差**：`checkNonlinearCurrentResidual` 除覆盖二极管/BJT/MOSFET 沟道/JFET/开关外，还必须校验 `B` 源表达式值与其线性化预测值（防止子微伏步长跨过 `if()`/`table()` 阈值时误收敛），WASM MOSFET 内核也必须同步校验 `hasBd`/`hasBs` 独立衬底体二极管 KCL 残差，失败时仅清 `cValid[m]=0` 并保留 `cStamp` 以维护增量加印一致性。
3. **`hMax` 物理上限、T 线延迟断点与步数预算**：自适应瞬态中 `PULSE` 最小周期、`SIN` 最高频率（`1/(40·f)`）与 `T` 线延迟（`0.5·td`）对应的物理步长上限**必须在**默认 `dtEff` 基准确定之后再取 `Math.min`；含传输线 `T` 时须将源边沿断点按 `t_event + k·td` 前向传播（有界级联/反射），避免远端窄脉冲被跨步跳过；`maxAdaptiveSteps` 须按 `Math.ceil(tstop / hMax)` 与断点数动态放宽（带失控上限）以免高频正弦长瞬态提前触发步数上限。
4. **Branin 传输线历史缓冲内存增长**：长瞬态仿真中 `tl.histT/V1/I1/V2/I2` 无界追加会导致 O(N) 内存膨胀；需按滑窗裁剪（`length > 4096` 时保留 1 个 `<= t - td` 的插值左锚点并丢弃更早历史）。
5. **WASM KLU 符号复用、常驻试算事务与跨 Epoch 隔离**：`klu_refactor` 复用枢轴可能因病态步发生数值漂移，必须配套 `klu_rcond > 1e-12` 守卫与残差校验，不达标时自动回退完全选主元 `klu_factor`；池化求解器在拓扑重建时必须递增 `pattern_epoch`，防止旧 `slu_nr_mos` 缓存跨电路串用；Phase 5B-2A 常驻状态步进接口（`slu_nr_mos_set_vm`/`solve_step`/`commit_vm`）采用显式试算事务契约——`solveNrMosStep`、`solveNrMos`、`setNrMosVm`、`setupNrMos`、`factorize`/`analyzePattern` 入口均须立即清零 `hasResidentTrial` / `has_trial_vm`，仅当 `solveNrMosStep` 收敛（`rc === 1`）时置位，且 `commitNrMosVm` 仅在本次试算收敛后允许提交一次；`stepData === null` 复用前必须已上传有效 `step_ax` 且 `is_identity_map` 路径须校验 `ax_len >= g_nnz_r`。
6. **时域 FRA 抗纹波与子电路重映射**：开关电源环路存在强开关纹波时，纯单频 DFT 会被直流偏置与高次谐波污染，改用带 DC/谐波基函数的最小二乘（OLS）解调可显著抑制纹波泄漏；`@`/`&` 探针展平后需同步重映射子电路内部节点，避免同名碰撞。
7. **行为源 `ddt()`/`idt()` 与 `Gear2` 断点复位**：`ddt(x)` 在表达式对消时需保持一致的导数雅可比；遇 `PULSE`/`PWL` 阶跃断点或 `idt` 触发复位时，Gear2（BDF2）历史必须重置并退回一阶 BE 首步阻尼，否则二阶外推会产生非物理振铃。
8. **跨平台 CI 与外部求解器守卫**：仓库内置 `tools/ngspice` 仅为 Windows 二进制，Linux CI（`ubuntu-latest`）无可用 ngspice；所有涉及真实外部求解器对拍的测试都必须用 `SOLVERS.<id>.detect({})` + `it.skipIf(!available)` 守卫。

### 9.2 SPICE3 语法兼容
- MOSFET `.model` 显式 `Level=1` 白名单放行（`Level != 1` 继续 fail-closed）。
- 支持行内 `$` 注释、`R=val` 赋值语法、无括号 `PULSE`/`SIN`/`PWL` 与无括号 `.model`、电容/电感行内 `IC=<val>`、零边沿 `PULSE`（`tr=0`/`tf=0` 按 SPICE3 语义取 `tstep`）、单参数 `.tran <tstop>` 以及 `.tran 0 <tstop> [tstart [tmax]]`（`tstep=0` 自动取 `tmax` 或 `tstop/200`）。
- 浮空电容节点自动注入微弱 DC 泄放电导，理想并联电感 DC 环与 `0 Ω` 跳线自动数值正则化。

### 9.3 Verilog / SystemVerilog 数字端口激励桥接
- **外部依赖**：需本机安装 Icarus Verilog（`iverilog` 与 `vvp` 在 `PATH` 中，可用 `spicehappy doctor` 检查）。
- **网表标注协议**：在模拟网表注释中声明数字顶层与端口映射：
  - `* @digital_top <module_name>`：指定导出的 Verilog 顶层模块名。
  - `* @digital_port <port_name> [input|output] [width] [node=<spice_node>] [vdd=<V>] [tr=<t>] [tf=<t>]`：将 SPICE 控制节点投射为数字端口（总线 `sel[1:0]` 默认映射到 `sel_0`、`sel_1`）。
- **CLI 用法**：
  - `spicehappy verilog top <netlist> -o top.sv`：根据网表标注生成数字顶层接口。
  - `spicehappy verilog sim <netlist> --tb <tb.sv> -s native --json`：编译并运行 Verilog/SV Testbench，提取 VCD 跳变转换为 SPICE `PWL` 源并驱动仿真。
