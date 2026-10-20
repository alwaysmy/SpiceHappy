# 测量闭环流程经验（Simulation Measurement Playbook）

> 来源：examples/tia-ada4530-composite 完整实战（带宽/噪声/MC/FFT 全部跑通）。
> 面向"用 LTspice 无头批量做设计验证"的自动化管道。

## 四类测量的落地方式（全部无头、批量模式）

| 测量 | 指令 | 输出位置 | SpiceHappy 后处理 |
|---|---|---|---|
| **带宽/增益** | `.ac dec <pts> <f1> <f2>` | `.raw`（复数） | `measureAc()`（工具 `tools/ac-measure.mjs`）：DC 增益、-3dB、相位、峰值 |
| **噪声** | `.noise v(out) <src> dec <pts> <f1> <f2>` | `.raw`（含**每个器件**的贡献分量 + `v(onoise)`/`i(inoise)` 总噪声） | `tools/noise-report.mjs`：**输出+输入双报告**（spot 密度、积分 RMS、Rf 热噪声地板对比） |
| **蒙特卡洛** | `.step param seed list ...` + `.param X=nom*(1+tol*(2*rand(seed*k)-1))` | `.log`（每个 step 一组 .meas 值） | 从 log 提取数列 → mean/sigma/3sigma |
| **FFT/THD** | `.four <f0> v(out)` | `.log`（DC 分量/1..9 次谐波/THD 全表） | 直接读 log |

## 关键经验（实测踩坑）

### 通用
1. **`.options plotwinsize=0` 必须写**：LTspice 默认有损压缩 raw（300 点窗口），
   解析器读二进制 raw 会错位；压缩设置每次程序调用后重置。
2. **.meas 引用不存在节点 → LTspice 26 静默跳过整个瞬态分析**，所有 .meas 退化为
   对 DC 工作点求值（现象：改拓扑结果 8 位小数不变）。**改网表后先 grep 错误**。
3. `.include` 放网表**头部**；尾部时子电路解析可能失败。
4. 批量模式结果全在 `.log`：`.meas`、`.four` 谐波表、`.step` 扫描表——
   比传大 raw 给下游省得多。**优先 .meas 后处理，其次 raw 解析**。

### 带宽（.ac）
5. TIA 用电流源 `AC 1` 激励，输出即跨阻（dB 值记得换算 Ω）。
6. `.meas ac ... WHEN v(out)=0.707` 是绝对阈值；**相对 -3dB 不好用 .meas 直接表达**
   （需先 FIND 到峰值再比较）——用 `measureAc()` 在 raw 上算更灵活。
7. 含伺服/积分器的 TIA，AC 分析在直流点线性化，低频端会被伺服零点影响
   （实测 -3dB 从理论的 530Hz 变到 1.41Hz）——**这是真实行为不是错误**。

### 噪声（.noise）——必须双报告：输出噪声 + 等效输入噪声
8. **两个都要报，不能只报输出**（实测教训：606nV/√Hz@1kHz 是输出噪声，
   对 TIA 无意义——关键指标是**等效输入电流噪声 fA/√Hz**，它决定最小可测电流）。
9. 变量命名：`v(onoise)` = 输出噪声密度（V/√Hz，随环路极点滚降）；
   `i(inoise)` = 等效输入电流噪声（A/√Hz，**电流源激励时**）；
   `v(inoise)` = 等效输入电压噪声（电压源激励时）。其余 `v(x1:q1.rc)` 等是
   每器件每类噪声源的分量——用于找主导噪声源。
10. **输入归算噪声的积分必须声明带宽**：过环路极点后其谱密度随频率上升，
    全带积分发散。DC 应用典型取 0.1-10Hz；测量带宽内取信号带。
    输出噪声可以全带积分（它会自然滚降）。
11. **地板校验**：TIA 的输入电流噪声理论地板 = √(4kT/Rf)。实测接近 1.0x 即
    说明运放贡献可忽略、设计在理论极限（本例 100MΩ：12.87 fA/√Hz 理论，
    实测 12.92 fA/√Hz = 1.00x）。
12. 噪声源与参考：`.noise v(out) Iin` 时输入噪声以 Iin 为参考；换电压源参考则
    inoise 变 V/√Hz——报告的物理量取决于激励类型。
13. **噪声已进 M2 交叉验证**：变量名归一（LTspice `v(onoise)`/ ⇄
    ngspice `onoise_spectrum`/inoise`）；比对项为
    1kHz/10Hz 谱密度 + 积分 RMS。实测 RC 网络两求解器噪声差 7e-7（相对），
    且数值与 √(4kT·R) 理论吻合（4.0714 nV/√Hz for 1kΩ）。

### 蒙特卡洛（LTspice 无内建 MC）
11. LTspice **没有** HSPICE 的 AGAUSS，也没有 `frac()`——用 `.step param seed list`
    + `.param X = nom*(1+tol*(2*rand(seed*prime)-1))` 做确定性伪随机抽样。
12. `rand()` 存在且可用于 .param；`frac()` 不存在（会报 "No such function defined"）。
13. `.meas` 在 .step 下自动生成多行表（每 step 一行），从 log 直接解析。
14. 容差来源示例：Rf ±1%、Cf ±10% → 输出 σ=28.5%（含模型失调散布）。

### FFT/THD（.four）
15. **必先 plotwinsize=0**，否则压缩伪影进频谱。
16. `.four` 取**最后 N-Period=1 个基波周期**：若含上电/伺服稳定段，THD 数字会
    完全失真（实测 163228%——不是失真，是瞬态主导）。
    **正确做法**：先仿真到稳态（或长 .tran + 后段），保证取窗在稳态。
17. 输出含 DC 分量、基波幅相、2..9 次谐波归一化值、THD/Partial THD。

## 工具清单（SpiceHappy 仓库）

- `tools/ac-measure.mjs <raw> <node>` —— AC 带宽/增益/相位
- `tools/noise-report.mjs <raw> [--band lo hi] [--rf R]` —— 输出+输入噪声双报告
- `tools/read-op.ts <raw> <node...> [--last]` —— OP/瞬态节点值（含首/末点选择）
- `src/core/measure/measure.ts` —— measureAc/measureTran（库形态）

## 自动化管道建议（M2 落地形态）

```
网表 → .options plotwinsize=0 注入
     → LTspice -Run -b
     → 解析 .log（.meas/.four/.step 表）← 首选路径
     → 需要波形细节时再解析 .raw（measureAc/measureTran/noise-integrate）
     → 结构化测量值（供 MCP 工具面直接返回给 LLM）
```

## 参数扫描与蒙特卡洛（`spicehappy sweep`，2026-09-29 落地）

### 两种执行模式（自动选择）

| 模式 | 触发条件 | 特点 |
|---|---|---|
| **native-step** | 求解器支持 `.step`（LTspice）且是纯扫描 | **一次启动跑完所有点**，最快 |
| **external** | MC、或求解器无 `.step`（ngspice/QSPICE）、或 `--external` | 每组合一个网表分别跑，求解器无关 |

外部展开前会自动**剥离网表里已有的 `.step`** 与同名 `.param`（避免冲突，实测交互动网表会因此报错）。

### 用法

```bash
# 参数扫描（lin / log / list）
spicehappy sweep rc.net --sweep Rval=log:1k:100k:3
spicehappy sweep rc.net --sweep Rval=lin:1k:10k:11 --sweep Cval=list:1u,10u
spicehappy sweep rc.net --sweep Rval=log:1k:100k:3 --external   # 强制外部展开

# 蒙特卡洛（Name:nominal:tol，tol 是相对值）
spicehappy sweep rc.net --mc "Rval:1k:0.05,Cval:1u:0.1" --runs 100 --seed 42
spicehappy sweep rc.net --mc "R:1k:0.01" --runs 500 --distribution normal
```

**数值支持 SPICE 工程后缀**：`1k` `100Meg` `1u` `4.7n` `2.2p`。
注意 SPICE 约定：`M`/`m` 都是 milli，mega 必须写 `Meg`。

### 输出

每个 `.meas` 名称给出一组统计量 + 逐样本表：

```
out_step  (n=10)
  mean=-0.00503  σ=7.45e-4  CV=14.82%
  min=-0.00628  max=-0.00422  range=0.00206
  3σ=[-0.00727, -0.00279]
```

### 实测验证（理论对照）

| 测试 | 结果 | 理论 |
|---|---|---|
| RC 扫 R（1k→100k 对数 3 段，7 点） | f3db = 158.8 / 15.88 / 1.588 Hz | 159.15 / 15.92 / 1.592 Hz（**误差 <0.3%**，AC 网格分辨率） |
| RC MC（R±5%, C±10%, 20 样本） | mean=158.67Hz，σ=12.89Hz（CV 8.1%） | fc∝1/RC；均匀分布合成 σ≈6.4%（含逆关系，实测合理） |
| TIA MC（Rf±1%, Cf±10%, 10 样本） | mean=-5.03mV，σ=14.8% | mean 对应 50pA×100MΩ=5mV ✓ |

### 采样器设计（可复现性）

- **确定性 LCG**（Numerical Recipes 参数）+ Box-Muller 正态
- 同 `--seed` 完美复现；不同 seed 不同样本
- 均匀分布：`nominal × (1 + tol × U[-1,1])`；正态：`nominal × (1 + tol × N(0,1))`
- **与 LTspice `rand()` 的差异**：`rand()` 每次运行结果不同，无法复现——工具用 LCG 取而代之（实测 TIA 案例：LCG σ=14.8% vs rand 版 28.5%，样本集不同但都在容差带内）

### `.meas` 语法的坑（扫描/ MC 必读）

1. **`.meas ac` 不支持 `vdb()`**（报 `No such function defined`）→ 用 `mag(v(out))` 配合幅值阈值（-3dB = 0.7079）
2. **`WHEN` 型结果的值是横轴位置**（如频率），不是阈值 —— 解析时要取 `AT <x>` 后的数
3. **`FIND` 型结果的值是表达式值**，格式带括号与单位后缀
4. LTspice 的 `.step + .meas` 输出**表格**格式；单次运行的 `.meas` 是**逐行**格式；解析器需同时支持两者（已实现）
5. **LTspice 24.x 的 `WHEN` 型会返回哨兵 `999999` 而不是报错**（2026-10-20 双版本实测）：
   - LTspice XVII 17.0.36：`.meas ac f3db WHEN mag(v(out))=0.7079` → `f3db AT 158.808`（正常）；
   - LTspice 24.1.3：同语句 → 表格 `step f3db FROM TO` + `999999`（扫描窗口上界-1），
     **exit 0、无 warning**，测量被静默污染（`sweep` 看起来"成功"）。
   - 跨版本正确写法：`.meas ac f3db FIND mag(v(out)) WHEN mag(v(out))=0.7079`
     —— 两版都成功，**横轴值（频率）在步进表的 `at` 列**；`parseSweepLog` 对带 `at`
     列的表取最后一列（`tests/sweep.test.ts` 有双版本日志样本回归）。
   - 解析层兜底：`999999` / FROM-TO 回退表 / `Measurement "x" FAIL'ed` / QSPICE `nan`
     一律视为无效测量，**不写入 samples**，并上抛 `SweepReport.warnings`（`sweep`
     输出 + `accounting.noMeasures` 可见）；`native-step` 下无效样本过多时会额外 warning。
   - 示例方言分开：LTspice 用 `examples/sweep/rc_sweep.net`（FIND 形式）；ngspice 用
     `examples/sweep/rc_sweep_ngspice.net`（ngspice 的 `WHEN` 正常，而 `FIND` 返回
     表达式值而非横轴——**两个引擎不能共用同一行 `.meas` 表达横轴测量**）。
   - 幅度类测量（DC 增益等）用 `AVG/MAX ... FROM .. TO`：两版都打印普通数字值列；
     `FIND ... AT=` 在步进表里 `at` 列是坐标（会被解析成横轴值），不要用于幅度。

### ngspice 调用形态实验矩阵（审计 §3.3，2026-10-08 实测，ngspice 46 / Win）

结论先行：**`-b -o log -r raw net` 组合下 ngspice 无法执行 `.meas`**——log 明示
`No .measure possible in batch mode (-b) with -r rawfile set!`，raw 完整但测量全丢
（修复前 `sweep -s ngspice` 因此 7/7 组合 no-measures）。
修复：runner 检测到网表含 `.meas`（且无用户 `.control`）时，改写为 `.control` 控制流
（`src/core/sim/ngspice-control.ts`）并用 `-b -o log net` 运行；日志解析按引擎分派
（`parseNgspiceMeasLog` 认 `name = value` 方言，不再把所有引擎日志当 LTspice 格式）。

各形态实测（RC 1k/1u AC 网表，两例 `.meas`）：

| # | 形态 | raw | `.meas` 结果 | 退出码 | 判定 |
|---|---|---|---|---|---|
| E1 | `-b -o log -r raw net`（修复前） | 完整（121 点） | **无**，log 有上述拒测声明 | 0 | 波形可用，测量静默丢失 |
| E2 | `-b -o log net`（无 `.print`） | 无 | 报错 "no .plot/.print ... no simulations run" | 1 | 不可用 |
| E3 | 同 E2 但网表加 `.print` | 无 | 进 log；但 netlist `.meas` 不认 `mag(v(out))`（"no such vector"），且 meas 失败仍退 0 | 0 | 表达式方言不兼容且无 raw |
| E4 | `.control` + `meas ... when mag(v(out))=…` + `write` | 有 | meas 同样不认函数表达式（控制流亦然） | 0 | 需先 `let` 成向量 |
| E5 | 同 E6 再加 `-r` 参数 | write 产出 | 正常 | 0 | **有 `.control` 时 `-r` 被忽略** |
| E6 | `.control`：分析 → `write raw` → `let`+`meas` | 完整 | `f3db = 1.58808e+02` 等进 log（`name = value` 方言） | 0 | **采用** |
| E7 | E6 变体：无穿越 / AT 越界 | 完整 | ` meas ac <name> ... failed!` + `Error: measure <name> ...`，失败名不出值行 | 0 | 失败名可从 log 剔除 |
| E8 | 双分析（ac+tran） | 双 plot（`set appendwrite` 拼接） | 后续分析会顶掉当前 plot → **meas 必须紧跟所属分析** | 0 | 决定控制流编排顺序 |
| E10 | netlist `.meas` 与 `.control` 并存 | write 产出 | **两者都执行**：netlist `.meas` 仍跑且产出假 `name = 0` 值行 | 0 | 改写时必须移除正文 `.meas` |

其它实测细节（修复实现的依据）：

- `write f all` 会把 meas 结果标量也当列写进 raw（维度错位风险）→ **write 放在 meas 之前**
- ngspice 的 meas 命令只接受向量名；`mag(v(out))` 这类表达式先 `let __shmN = mag(v(out))` 再引用，语义全部由 ngspice meas 引擎执行（工具层只搬语法，不重实现测量）
- `PARAM "expr"` 翻译为 `let name = (expr)` + `print name`（print 输出同为 `name = value`，可解析）
- 失败剔除：缺向量时 when 型会打假 0 值行，`failed!`/`Error: measure` 行里的名字必须剔除
- 跨求解器一致性（LTspice vs ngspice 同网表扫 R，2026-10-08）：f3db 两引擎 3~4 位有效数字一致（158.800 vs 158.808 Hz），差异来自 AC 网格分辨率


## QSPICE .meas 链路（2026-10-09 实测，QSPICE 2026-09 build）

- **QSPICE64 内核不执行 `.meas`**——语句只嵌入 .qraw 作 plot suggestion（官方
  QSPICE.chm "Measure Statements" 明示 "executed by post processor QPOST.exe"）。
  直接跑完 log 里只有步骤与耗时，测量静默丢失（`-o`/`-r` 组合无关）。
- 正确链路两步：`QSPICE64 -r x.qraw -o x.log net.net` → `QPOST.exe net.net -r x.qraw`
  （**网表是位置参数必须在前**；`-o` 会整文件覆盖仿真 log，勿用）。
- **QPOST 结果写 stderr**（非 stdout）：终端手动跑混流不可辨，管道下现形。
- 方言：语句行 `.meas <an> <name> …:` 回显；结果行 `( value, phase )`，
  `.step` 多步时前缀 step 号（`  1 ( 158.808, 0)`）；失败步值为 `nan`。
- 与 LTspice 交叉：同 RC 网 f3db 158.808（LTspice 158.800，量级一致）。

## 外部求解器输出形态的测试策略（2026-10-20，LTspice 26 实证）

**现象**：LTspice 升级到 26.0.2.1 后，两处测试失败但**功能没有回归**：
- `-netlist` 对 AD4000 符号的 `X` 行由 12 列变 14 列（多展开 2 个附属/NC 节点，
  同文件 e2e tran 指标 ≤1% 对拍证明等价）；
- `.measure` 结果行把名字输出为小写（`bw=…`，旧版 `BW=…`），旧正则误判"测量缺失"。

**根因**：断言绑定了求解器自身的输出形态（列数/位置/大小写），而不是转换后的语义。

**策略**：
1. **语义断言优先**：比较模型名/参数 token、FLAG 命名节点与顺序、指标数值；
   不锁定列数、列位置、自动网络名（LTspice 版本会变）。
2. **方向性约束**：允许 oracle 比我们多展开，但**不允许更少**（更少意味着语义剧变，
   必须人工对账）；长度阈值只能作为辅助。
3. **解析器纯函数单测**：把 `measValues` 等日志解析抽成纯函数，在 CI（无求解器）
   也可覆盖大小写/锚定/边界；真实求解器测试只做端到端对拍。
4. **CI 绿 ≠ 求解器行为已验证**：LTspice/ngspice 缺失时用例自动 skip，CI 不覆盖
   真实输出形态；发布前必须在装有求解器的机器跑一次，并记录求解器版本。
5. **变异验证**：临时回退修复（如恢复大写正则）确认新测试会挂，证明防护真实有效，
   再还原。
6. 已知不做：`bw = 123`（等号带空格）等不稳定形态，明确记录为"刻意不支持"，
   未来版本出现再一起调整。

**落地**：`tests/asc-e2e.test.ts` 的 `measValues` 纯函数单测；`tests/asc-import.test.ts`
的 AD4000 oracle 语义对账（模型/参数/FLAG 节点顺序 + 方向性约束）。
