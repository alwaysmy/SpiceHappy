# Known Issues & Resolution Ledger

> 本文件追踪 SpiceHappy 原生仿真引擎、Monte Carlo、TSC 导入与厂商宏模型回归中定位到的已知问题、修复证据与当前边界。

---

## 1. 当前未解边界（Open / Explicit Fail-Closed）

| 编号 | 范围 | 现象与边界 | 当前策略 / 规避方式 |
|---|---|---|---|
| **KI-2** | `native` 无 `.model` 卡的 D/Q/M | 紧凑网表若直接写 `Q1 c b 0 NPN Is=1e-14` 而省略 `.model`，原生引擎允许按隐式族名解析；但外部求解器（LTspice / ngspice）要求显式 `.model`。 | 交付网表请始终声明完整 `.model` 卡，以确保多求解器可移植性。 |
| **KI-3** | 历史 Python 原型 | 仓库早期存在独立 Python 原型脚本，与当前 TypeScript + WASM 引擎无代码共享。 | 生产与回归统一以 `src/core/native/`（TS + WASM SuiteSparse KLU 2.3.6 / Eigen 3.4.0 回退）为准。 |
| **KI-8** | 高阶厂商行为宏模型精度验收（外部厂商样本 `buf634a.lib` / `ad8330.cir`，未入库） | `S`/`W` 压控/流控开关、`G/E TABLE` 分段查表、`VALUE={IF/LIMIT/pwr/10**}` 与 `uramp`/`sgn`/`u`/`floor`/`ceil`/`tan`/`atan`/`atan2`/`pow` 行为源均已在原生引擎实现；实测本机归档 **TI `BUF634A`**（`buf634a.lib`）与 LTspice 24.1.3 对拍：`.op` 偏差 `v(out)=33 nV`、`i(vcc)=-0.30 nA`，`.ac`（1 kHz–200 MHz）最大幅度偏差 `0.058 dB` / 相位 `0.413°`，`.tran`（`tstep=0.1n`）`maxErr=6.27 mV`、`rms=1.24 mV`；**ADI `AD8330`**（`ad8330.cir`）原生可收敛完成 `.op`/`.ac`（~37 ms），LTspice 24.1.3 自身因宏模型内部浮空节点 `x1:n662042` 报错（`L_L2` + `G_G2`）。剩余长尾（如 B 源 `V=TABLE(...)`）未覆盖。 | 命中未支持表达式函数或参数时原生显式 fail-closed，`-s auto` 自动路由至 LTspice / ngspice。 |
| **KI-9** | 高阶器件模型与实例级参数 | 实例级 `TEMP`、MOS `Level ≠ 1`（BSIM/Level 2/3）、普通 Level-1 MOS `RSH`/`CJSW`/`MJSW` 等高阶模型参数未建模（`.temp`、D `Rs`/`Cjo`/`Tt`、BJT `Rb`/`Rc`/`Re`/`Ikf`/`Ikr`/`Cje`/`Cjc`/`Tf`/`Tr`、普通 Level-1 MOS `Rd`/`Rs`、J/Z `Rd`/`Rs`/`Cgs`/`Cgd`/`AREA`/`M` 与 LTspice `VDMOS` 含 `Rd`/`Rs`/`Rg`/`Rb` 均已原生支持）。 | 默认严格 **fail-closed**，列出具体模型/参数/影响与外部求解器建议；离线诊断开关 `--allow-unsupported-model-params` 仅用于排查且结果标记 `NON-DELIVERABLE`。 |

---

## 2. 已修复问题（Fixed & Verified）

| 编号 | 原问题 | 修复方案 | 验证证据 |
|---|---|---|---|
| **KI-1** | Monte Carlo 扰动仅修改独立源的 DC 值，未缩放 `PULSE` / `SIN` / `PWL` 时域波形幅值。 | `src/core/native/montecarlo.ts` 在采样时同步按比例缩放 `PULSE(v1,v2)`、`SIN(vo,va)` 与 `PWL` 纵坐标。 | `tests/native-robustness.test.ts`（`KI-1` 用例） |
| **KI-4** | 原生引擎不支持 `.subckt` / `X` 实例与 `.param` / `{expr}` 参数求值（导致含层次或参数化的 TSC/SPICE 网表无法走原生）。 | 新增 `src/core/native/preprocess.ts`：递归展开 `.subckt ... .ends` 与 `X`（含局部节点、器件名、`F`/`H` 控制源、局部 `.model` 与 `PARAMS:` 作用域）、安全递归下降 `{expr}` 求值器、以及仿射 `E ... VALUE={a*V(n1,n2)+b}` 精确线性化；放开 `canNativeHandleCircuit` 的 `.subckt`/`X` 路由。 | `examples/regression/34_subckt_param_sallenkey.net`、`35_max44246_dual_opamp.net`（ADI 双运放宏模型 110 节点三方对拍误差 `<= 0.01%`）、`tests/native-robustness.test.ts` |
| **KI-5** | 原生二极管/BJT/MOS 缺乏真实分立器件参数与极性（无 `PNP`/`PMOS`、`RS`/`CJO`/`VJ`/`M`/`TT`/`FC`、`VAF`/`NF`/`NR`、`W`/`L`/`GAMMA`/`PHI`）。 | `src/core/native/netlist.ts` + `circuit.ts` 完整实现：`PNP` / `PMOS` 物理极性、二极管 `RS` 内部串联电阻展开、SPICE3 电荷守恒结电容与渡越时间（`Cjo`/`Vj`/`M`/`Fc`/`Tt`，AC + 瞬态）、BJT `Vaf` Early 效应与 `Nf`/`Nr`、MOSFET `W`/`L` 与 `Gamma`/`Phi` 体效应（含源漏反转对称性）、`Kf`/`Af` 标注降级。 | `examples/regression/31..35*.net`（1N4148、NPN/PNP Class-AB、CMOS 反相器、Sallen-Key、MAX44246）三方对拍全绿（`npm run bench:native` 35/35：仓库自带 `ngspice-46` 及 LTspice 24.x/26.x 均通过；其中 31/32 案例在 LTspice 24.x 下因默认 `.raw` 波形压缩导致理想源 `v(in)` 与偏置节点 `v(b1)`/`v(b2)` 梯形均值/RMS 偏移 0.69%–3.68%，故 `bench-native.ts` 仅对物理输出节点 `v(d)`/`v(out)` 设门禁，而与 ngspice 全节点一致 ≤ 0.01%）；`tests/native-zener.test.ts` & `tests/native-robustness.test.ts` |
| **KI-6** | 原生瞬态采用纯固定步长，大步数非线性开关/斩波电路既慢又易在陡峭沿不收敛。 | `circuit.ts` 实现 LTE 自适应步长 + `PULSE`/`PWL` 断点锁定 + 硬切换首步 BE 阻尼，并将结果精确插值回 `.tran` 输出网格（零破坏 `.meas`/`.four` 契约）。 | `examples/regression/11..19*.net`（Buck/Boost/LED/PWM 斩波/开关电容/LIA/斩波稳零放大器）全量收敛且稳态误差 `<= 0.50%` |
| **KI-7** | `bench/solver-comparison` 中 `mos_inverter` 与 `mos_diffpair` 因 `.model` 显式写 `Level=1` 或迭代收敛受阻而失败。 | `netlist.ts` 白名单放行 `Level=1`（同时保持 `Level ≠ 1` 严格 fail-closed）；`circuit.ts` 引入 SPICE3 `pnjlim`/`fetlim` 限幅与 Stage 4 伪瞬态延拓（PTC）DC 收敛。 | `tests/native-robustness.test.ts`（`KI-7`：`mos_diffpair` 2ms、`mos_inverter` 52ms 精确收敛） |
| **NEG-21..30** | 10 类 ngspice/LTspice 可通但原生曾报错或不收敛的负向案例（浮空电容分压、理想电感并联 DC 环、0Ω 跳线、行内 `C/L IC=`、零边沿 `PULSE`、`DC=`/`AC=` 语法、无括号波形/无括号 `.model`、`R=1k` 赋值 + `$` 注释 + 单参数 `.tran`）。 | 逐项在 `netlist.ts` / `circuit.ts` / `analyze.ts` 中按 SPICE3 标准语义修复。 | `examples/regression/21..30*.net` + `tests/native-robustness.test.ts`（35/35 回归基准全绿） |
| **NH-01..16** | 原生引擎数值加固与非线性提速（断点跳过、MOSFET 缺失寄生体二极管、`NaN`/`Inf` 静默穿透、LTE 步长下限锁死、稀疏非线性每步重排 CSC、缺 `.temp` 热缩放、缺无 UIC `.ic` Norton 钳位、缺 BJT `CJE/CJC/TF/TR` 与 MOSFET Meyer/结电容）。 | 统一断点锁定 + 二阶差分 LTE 自适应积分器（Dense + `RealFastPattern` Sparse KLU 符号复用 + SPICE3 器件 Bypass）；补齐 MOSFET 内禀 D-B/S-B 体二极管、`.temp` 热缩放、无 UIC `.ic` Norton 钳位、BJT Gummel-Poon 电荷/电容（`CJE/VJE/MJE/CJC/VJC/MJC/FC/TF/TR`）与 MOSFET Level-1 Meyer 栅电容及体结电容（`LD/TOX/CGSO/CGDO/CGBO/CBD/CBS/PB/VJ/MJ/FC`）。 | `scripts/bench-torture.ts`（T01–T11 **11/11 PASS，0 静默失真**）、`npm run bench:native`（44/44 全绿）、`scripts/bench-sparse-nonlinear.ts`（140 级 CMOS 反相器链与 150 级二极管钳位 RC 梯形网络）、`tests/native-zener.test.ts` |
