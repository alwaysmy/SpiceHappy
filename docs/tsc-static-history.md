# TSC 纯静态导出：历史结果与修复记录

> 本文件只记录历史，不作为当前计划或验收依据。
> 当前状态见 [`tsc-static-plan.md`](tsc-static-plan.md)；
> 格式与架构见 [`tsc-static-design.md`](tsc-static-design.md)。

## 1. 第一轮 389 文件批跑（2026-10-19）

- 1494 个 `.TSC` 全盘 inventory：1494 个可扫描，1482 个有组件。
- 389 个第一批文件的 TINA oracle 批跑：

```text
MATCH 5 / DIFF 282 / ONE_EMPTY 97 / EMPTY 2 / ERROR 3
```

- ONE_EMPTY：
  - 88 个 oracle 只有 `.LIB/.AC` 等，没有顶层器件；
  - 9 个静态侧 0 器件：8 个 TINA 6.02 + 1 个 TINA 7.0.15 旧记录布局。
- 3 个 ERROR 重试后：2 个可导出（TPS51200 只有文件头，TPS5430 为 DIFF），
  `LPF Type Comparison` 仍失败，疑似空图/说明页。
- 早期脚本把“两侧都 0 器件”误判为 MATCH；后来改为 `EMPTY`。

## 2. 修复与静态重建

以下 MATCH/DIFF 都是复用已有 389 个 oracle 重新静态构建后的结果，
不是重新调用 TINA 的全量批跑。

| 提交 | 改动 | MATCH / DIFF |
|---|---|---:|
| `13c934d` | 第一轮批跑补跑、空网表误判修正 | 5 / 282 |
| `bca7d8f` | 停用 `scanValue()`，按记录版本取字段；fail-closed；type16 SIN/PULSE/PWL | 6 / 281 |
| `c966cff` | type5 方波 / type6 三角波按 `.TRAN` 展开 | 7 / 280 |
| `150010f` | 电阻接地候选权重 0→0.5，修 REF 系列引脚 | 14 / 273 |
| `648ee9f` | type3 六段 PWL | 16 / 271 |

## 3. 关键修复记录

- **C1 归属**：电容符号长度是 56（不是 64）；orientation 270 后接到
  `368,288` 与地，输出与 TINA `C1 0 3` 一致。
- **通用 record magic**：不再只认 `02 36 00`/`02 42 00`，按 `02 ?? 00`
  扫描并做字段合法性过滤。
- **数值字段**：按版本固定偏移读取，停止“扫描像数字的 double”。
- **模型名**：type57 在属性块 `+0x05`；type23 在 value 同位置。
- **type33/34**：type33 不再当电压源；type34 输出 0V 测点。
- **AC 双源**：type16 的 `_DC` 源写 `AC 0`。
- **重复 designator**：同名器件生成 `_2/_3`。
- **type3**：`d1/d2` 电平、`d3..d8` 六段时长、`d9` 初始延时；
  47 个 oracle 样例验证电平序列。

## 4. 全流程验证

`Precise Active Voltage Divider`：

```text
tsc-export（纯静态）
  → 内联 A3_132E
  → AC 自动补 AC 1
  → LTspice / ngspice
  → f3dB
```

- LTspice：`-6.02 dB @ 10 Hz`，`f3dB = 465903 Hz`
- ngspice：`-6.02 dB @ 10 Hz`，`f3dB = 465904 Hz`
- 相对差 <0.01%

## 5. fail-closed 补齐（2026-10-20，`fix/tsc-failclosed`）

审计 §6 P1-3/P1-4、P2-7/P2-8 修复：

- 0 组件（TINA 6/7 旧布局）不再 exit 0 写 42B 空网表：`tsc-export` 非零退出并报
  `error: no components decoded (legacy TINA 6/7 layout not supported; header reports TINA <ver>)`。
  全量 1482 个 EXAMPLES 中的 12 个 0 组件文件全部被拒绝（TINA 6.02 / 7.0 两种版本头）。
- 外部模型缺失默认非零退出（列出缺失的 `.LIB`/子电路）；`--allow-missing-models`
  放行时保留 manifest `modelsMissing`，并在 `warnings` 追加一条记录。
- 全量 1482 个 EXAMPLES 复跑影响面：原本 exit 0 的 525 个导出中，452 个仍成功、
  12 个 0 组件改判拒绝、61 个因缺模型改判拒绝（其中 51 个引用本机不存在的开发者路径/
  TINA-TI 未随装的 `.LIB`，10 个是 TSC 文本里缺模型名的 X 行——网表本身不可运行，
  fail-closed 方向正确，但诊断措辞会把最后节点名当作模型名）；0 个因构建错误误判。
- model-resolver：X 行在 `PARAMS:` 处截断并跳过 `=` 参数，本机全量扫描 `=` 型假依赖 0 例
  （修复前 TLV342 报 3 条 `R=1000000000`）。同时停用 `_0` 后缀剥离：全量 1482 例中该剥离
  无任何收益、14 例把已内嵌的 `.SUBCKT xxx_0` 误判为缺失。
- 测试路径：TSC 测试改用 `tests/support/tina-env.ts`（env → C:/D: known-path），本机
  15 项从全 skip 变为真实运行；`KNOWN_TINA_PATHS` 增加 D: 盘安装路径，`doctor` 与
  `tina-decrypt all` 不再需要 `-c` 配置即可找到 D: 安装。

## 6. PWL(type9) 打包变体 + oracle 比较器归一（2026-10-20，`fix/tsc-pwl-comparator`）

来自 task-16 覆盖率归因研究（`audit/exec/research-tsc-coverage.md`，仓库外）的 TOP1 + TOP3：

- **PWL 多对打包**：TINA 9 部分文件的 type9 点表把多个 "time value" 对塞进同一条记录
  （`count=1`, text=`"0 0 10u 5 1.00001 5 …"`），旧解析只认单对 → 117 个文件报
  `未支持的波形类型 9`。现在支持：单记录多对、多记录单对、逗号分隔、PSpice 括号
  `(time,value)`、末尾空记录（len=1/2）；奇数 token / 非数值仍 fail-closed。
- 全量 1482 个 EXAMPLE 静态构建（统一补 `.TRAN 1U 1M`）：build error **319 → 206**
  （-113），build ok **1151 → 1264**（+113），PWL 类错误 **117 → 0**。
  剩余 error 主因不变：周期波形展开 116、方波 type5 32、二极管/子电路模型名 19+31。
- **比较器归一**（`tests/probes/tsc-coverage/signature.ts`）：合并 `+` 续行（旧口径把
  TPS40007 的 12 条续行当 10 个假器件）、数值归一（1K/1000、1u/1e-6、10M=0.01）、
  V/I 源无显式值按 0（TINA ammeter 导出形态）。抽样 11 例 A/B：
  - 只换修正比较器（缓存静态网表）：MATCH 6 / DIFF 3 不变——2 个 DIFF 在比较器修复后
    暴露出**真实静态缺陷**：RTD3 表头（typeId 5/6）引脚几何错（VM1 跨两个网络，
    oracle 是 ammeter 5→0）；TPS40007 的 X 子电路引脚解析 10/12；
  - 修正比较器 + 新静态导出（PWL 修复后）：**DIFF 3→2 / MATCH 6→7**
    （TLV70218 由 PWL 解析失败转为 MATCH）。
- 结论：比较器归一不改变本样本 MATCH 数，但消除续行/数值/表头三类假差异机制；
  剩余 DIFF 是真实引脚几何/引脚解析缺陷（对应研究报告 TOP4 与"2 引脚几何"开放项）。

## 7. 分析属性解码 + typeId 映射（2026-10-20，`feat/tsc-analysis-typeid`）

task-24（研究 TOP2 + TOP4）：

- **分析属性**：TSC 尾部记录

  `u8 tag(0x80..0xbf) | 0xf2 | u16 n | u32 len | payload`

  用 20 个 tina-export oracle 样本拟合字段：`0x82f2` +8/+40 = AC 起止频率、+0 u16 =
  总点数；`0x83f2` +14 = TRAN 终止时间（TINA 导出步长 = stop/500）；`0x81f2` +4/+20 =
  DC 起止。AC 的 DEC 点数 = floor(总点数 / 十倍频程数)（10 个样例吻合）。
  解码卡默认写入网表，用户 `--analysis` 优先；`tsc-export --no-analysis-from-tsc` 可关闭；
  `.DC` 只解数值不生成卡（扫描源/启用标志未解码）。
- 全量 1482 个 TSC：旧口径（强制 `.TRAN 1U 1M`、不解码分析）error **206** / ok 1264 /
  `周期波形…超出可展开范围` **116**；新口径 error **90** / ok **1380** / periodic **0**；
  分析卡解码覆盖 **1482/1482** 文件。
- oracle 对账（20 个 tina-export 样本）：AC 起止 **20/20**、TRAN 终止/步长 **19/20**
  （1 例为不同 TSC 版本的 83f2 布局变体，保持未解码）。
- **typeId 监督映射**（同批 20 样本，同名器件对齐）：
  - `20` = VCVS（`E`，4 引脚，增益在属性块 +0x34）——已识别，但两实例镜像方向不同、
    引脚顺序不可靠 → **fail-closed 跳过**（不生成可能接错节点的器件）；
  - `32/61/64/83/87/88` = TINA 仪器/虚拟测试符号，oracle 网表中**不出现** →
    跳过 + warning（125 个文件受益，不再报 unsupported）；
  - 剩余 **87 个文件**含未覆盖 typeId（Top：47/161/59/43/81/35/36/52/44）。
- 测试：`tests/tsc-analysis.test.ts`（10 项：合成 F2 记录/周期波形展开/显式卡优先/真实样例）、
  `tests/tsc-typeid.test.ts`（9 项：typeId20 识别与 fail-closed、仪器跳过、未知类型仍 warning）。

## 8. TRAN 全参数解码 + 剩余 typeId 收尾（2026-10-20，`feat/tsc-remaining`）

task-28（v0.8 收尾）：

- **TRAN tstart/tmax/UIC**：`0x83f2 +6` = tstart（double）、`+3` = UIC 标志字节
  （1=关，0/2=开）、`0x8cf2 +176` = tmax（double；`1e10` 为“未设置”哨兵）。
  解码后写 `.TRAN step stop [tstart [tmax]] [UIC]`；对 26 个 tina-export oracle 样本：
  AC 24/24、TRAN 全参数 **23/24**（TPS40007 `5U 2.5M 0 25N UIC`、UCC3803
  `10U 5M 0 10N UIC`、TPS2491 `38U 19M 14M` 均逐参数命中；1 例 83f2 版本变体未解码）。
- **`.DC` 扫描源/启用标志**：对 20+13 个 oracle 样本做了字段拟合（81f2/83f2/8af2/92f2 等
  全记录、字符串/组件索引/启用位分离），**未找到稳定承载字段**（源名仅在 2 个旧版本
  样本里以字符串出现，且与 oracle 源名不一致）→ 保持“只解 start/stop、不生成 .DC 卡 +
  warning”，避免把未启用的扫描写进网表。
- **剩余 typeId**：新增 oracle 覆盖 47/161/59/43/81/35/52/44（13 个新样本），
  这些符号在 TINA 网表中**均不出现**（仪器/虚拟/开关符号）→ 加入跳过集，
  skip 类型共 14 个（32/35/43/44/47/52/59/61/64/81/83/87/88/161）；
  typeId36 = 电位器宏（oracle `XP1 … PotMeter PARAMS:`）仍需引脚/参数映射，保持 warning。
- 全量 1482 survey：build error **90** / ok **1380**（与 v0.7 相同，TRAN 扩展不改 error 数）；
  **含未覆盖 typeId 的文件 87 → 21**（目标 ≤40 达成）；190 个文件含被跳过符号、
  220 个文件只含“已处理/已跳过”类型。剩余 typeId：36(6 文件) + 89/12/37/46/60/86/17/85/96。
- 测试：`tests/tsc-analysis.test.ts` 扩到 13 项（UIC / tstart / tmax+UIC / 哨兵 /
  真实 TPS40007/TPS2491）；`tests/tsc-typeid.test.ts` 扩到 17 项（14 个跳过类型）。

## 9. TSC 收官：typeId36/37/85 定性 + 83f2 旧布局 + DC 结论（2026-10-20，`feat/tsc-finish`）

task-32（v0.9）：

- **typeId36（PotMeter 宏，6 文件）**：oracle 形如 `XP1 9 10 5 PotMeter PARAMS: Res=50 Percent=10M`；
  宏定义在 TINA `EXAMPLES/SPICE/TSPICE.LIB`：`.SUBCKT PotMeter A B C PARAMS: Res=1, Percent=1`
  （R1 A C {Res*Percent}，R2 B C {Res*(1-Percent)}）。TSC 属性块值偏移处可解 **Res**
  （3 个 oracle 样本 50/50/50000 全部命中）；**Percent 在 3 个样本中恒为 10M(0.01)**，
  但 TSC 内没有可区分的 Percent 字段（double/float32 扫描无 0.01，flags/f1/h 与 Percent 不相关）；
  3 引脚几何/顺序无法与 oracle 节点可靠对齐（位置解释多义）。→ **fail-closed + 专用 warning**
  （不在错误节点上生成 R/抽头；warning 带解出的 Res）。
- **typeId37/85（2+1 文件）**：37 的 oracle 是 `C3 … C_CAP_2 47U IC=0`（模型名由 TINA 内部宏库生成，
  TSC 无字符串）；85 是运放宏（属性块有模型名 OP-07C，但无 pin 记录、5 引脚顺序不可靠）→ fail-closed + 专用 warning。
- **其它剩余 typeId（89/12/46/60/86/96）**：新增 10 个 oracle 样本，对应符号（T1/M1/TR1/SP1/IOP1/NTC1）
  在 TINA 网表中**均不出现** → 加入跳过集（共 20 个 typeId，200 文件）。
  typeId17 只出现在 1 个 5.4MB 文件（UC28600），未导出 oracle，保留 warning。
- **0x83f2 旧布局**：921fd9 样本 payload 28B，常规 +14 读出次正规垃圾（~1e-310）；
  回退 +12 得 stop=1e-6、tstart 0、UIC off → `.TRAN 2N 1U`（与 oracle 一致）。
  解码器按“候选偏移 + stop≥1e-15 合理性”选择，并输出 `legacyLayout: true`；合成回归覆盖两布局。
- **.DC 结论（固化）**：扩展标签扫描（0x80..0xff 实际只到 0x92）、原始字符串、组件索引、启用位分离
  （20+15 oracle 样本）均无可信字段。旧版本 81f2 尾部在 06e0/LMH6553/OP07C 三个样本带源名，
  但**关闭 DC 的 d3e648/fd581 也带源名字符串** → 不能作启用位 → 继续“只解 start/stop、不出卡”。
- **survey**：build error 90 / ok 1380（不变）；分析卡解码 1482/1482；
  含未覆盖 typeId 文件 **21 → 10**（36×6、37×2、17×1、85×1）；跳过符号覆盖 200 文件。
- 测试：`tsc-analysis` 14 项（+旧布局）、`tsc-typeid` 26 项（20 个跳过 + 36/37/85 专用 warning）。

## 10. TSC 最后 10 文件：PotMeter 字段定案、带模型电容导出、宏/CCCS 证据（2026-10-21，`feat/tsc-final10`）

task-38（v0.10）：

- **typeId36 PotMeter（6 文件，oracle 抽样 6 个）**：
  - `Res` = 属性块值字段（ver0x36 → +0x34）：6/6 样本命中（50/50/50/50000/20000/100）；
  - `Percent` = 值字段 **+0x0e** 处 double / 100：6/6 命中（块内 1.0 ⇒ oracle `Percent=10M`=0.01）。
    用 TSC 字节改写实验（把 0x8fe8+0x42 的 1.0 改成 0.25 再 tina-export）得到 oracle
    `Percent=2.5M`，把 Res 改成 12345 得到 `Res=12.345K`，确认字段语义与 tina-export 一致。
  - 宏行为见 TINA `EXAMPLES/SPICE/TSPICE.LIB`：`.SUBCKT PotMeter A B C PARAMS: Res=1, Percent=1`
    （R1 A C {Res*Percent}，R2 B C {Res*(1-Percent)}）。
  - **引脚顺序未解**：TSC 不存 typeId36 的引脚记录；TINA 符号模板不在 TSC/库文本内；
    XML 导出（cmd 0x1C）本机没有产出；“oracle 节点映射 + 附近导线端点”的跨 6 样本
    几何拟合（8 种朝向）无一致解。→ 保持 fail-closed，warning 携带已解 Res/Percent。
- **typeId37（2 文件）**：`C3 V+ 0 C_CAP_2 47U IC=0` / `C4 0 V- C_CAP_1 47U IC=0`；
  值字段 47µ 全命中；`C_CAP_*` 模型卡参数为惰性 TC（TC1=TC2=T_REL_GLOBAL≈1.4e-293，
  等价 0），按纯 C + 容值导出（带 warning 说明模型名未内联）。
- **typeId85（1 文件）**：属性块按“长度前缀字符串”解出模型名 `OP-07C`、描述
  `Macro NPN input`；无引脚记录、5 引脚顺序不可解；模型子电路只在 TINA 模型库
  （TI.LIB `.SUBCKT OP-07C/301`，与 oracle 行引用名不同）→ fail-closed + 专用 warning。
- **typeId17（1 文件）**：`CCCS1` = 电流控制电流源（4 引脚，增益 0.8 已解码）；
  SPICE F 器件需要控制电压源名，TSC 未存引用 → fail-closed + 专用 warning。
- **.DC**：维持“只解 start/stop、不出卡”。本轮排除：F2 标签 0x80..0xff 实际只到 0x92；
  源名仅作为组件记录名出现；旧版 81f2 尾部带源名但 DC 关闭样本 d3e648/fd581 也带；
  字段改写方法已在 PotMeter 上验证可行，但 DC 没有可枚举的启用位候选。
- **survey**：1482 文件 build error 90 / ok 1380（不变）；含未覆盖 typeId 文件 **10 → 8**
  （36×6、17×1、85×1）；typeId37 的 2 文件清零。
- **旧跳过集审计**：v0.9 的跳过集里 43/44/64/87/88/89/12/161 经 oracle 复核是真实器件
  （D/Q/M/E 行），当前会被静默丢弃；映射修复需要引脚顺序（Q/M 3~4 引脚）与模型名，
  列入后续任务（见 `audit/exec/fix-tsc-final10.md`）。
- 测试：`tsc-typeid` 27 项（新增 typeId37 导出、typeId85 证据化 warning）。

## 11. P0：跳过集误分类修复（真实器件不得静默丢失，2026-10-21，`feat/tsc-final10`）

task-41：修复 v0.9 `SKIP_TYPE_IDS` 把真实器件当仪器跳过的 P0 可信度问题。

- **复核证据（tina-export oracle 抽样，实例数/文件数）**：
  - 43 ZenerDiode：3 文件 / 5 实例 `DZ1/DZ2 → D_1N5228B_1 / D_BZV80_1`
    （VoltageLimiter、WienBridge、WienBridge started with PS）；
  - 44 RLED：3 文件 / 5 实例 `DLED1..3 → D_CQX35A_1`（LED Controller、TL4242、Fast LED Driver）；
  - 64 二极管：TPS61000_STEP `DSD1 … D_MBRM120L_1`（模型卡逐字一致）；TLC551 `DSD1 1 2 D_BAS40_1`
    （TSC 未存模型文本 → 按新策略 fail-closed）；
  - 87 NPN：3 文件 `QT4/QT1 → Q_QN2222A_N_1 / Q_BD237_N_1`（UCC3803 ×2、4-20mA Loop Analyzer）；
  - 88 PNP：3 文件 `QT1 → Q_QN2907A_P_1 / Q_PN2906A_P_1`（UCC3803 ×2、Active Current Mirror）；
  - 89 NMOS：3 文件 `MT1/MT2/MIRFRC20 → ME_2N6756_N_1 / ME_IRFR222_N_1`（4 引脚 + 模型参数）；
  - 161 受控源：4 文件，同一 typeId 有 **E VALUE** 形态（`ECS1 … VALUE={(V(VSS,0)+V(VDD,0))*0.5}`）
    与 **G TABLE** 形态（`GCS1 VIN_DC 0 TABLE {…}`，BQ25504）；
  - 12 变压器：2 个文件（该类型全部文件）`LM1_1/LM1_2/KM1`；
  - 17 CCCS：oracle `VCCCS1_in 18 20` + `FCCCS1 Top_FB 0 VCCCS1_in 800M`（F + 0V 控制源形态）。
- **止血**：真实器件 typeId {12,43,44,64,87,88,89,161} 从 `SKIP_TYPE_IDS` 移除；
  另把 20/36/85/17 与未知 typeId 的“warning 后静默丢器件”改为 **fail-closed error**；
  仪器/虚拟符号保留跳过（12 个 typeId：32/35/46/47/52/59/60/61/81/83/86/96）。
- **已实现映射**：**typeId64 二极管**——属性块内嵌 TINA `.MODEL` 文本（分段 + `+` 续行），
  解析后按 oracle 命名 `D_<base>_1` 生成 D 行并内联模型卡。TPS61000 oracle 对账：
  `DSD1 VSW VOut D_MBRM120L_1` 与 `.MODEL D_MBRM120L_1 D(IS=1.52E-8 N=0.638 BV=20 IBV=0.0004
  RS=0.0406 CJ=3E-10 VJ=0.374 MJ=0.379 TT=0.0)` 完全一致；30 个含 typeId64 的文件中
  19 个不再因该类型报错（其余 11 个如 TLC551 模型文本不在 TSC → 仍 fail-closed）。
- **证据化 fail-closed**（不静默）：43/44 模型卡只在 TINA 模型库（TSC 仅存型号名）；
  87/88 有内嵌模型但 3 引脚 C/B/E 几何未解；89 无模型参数文本且 4 引脚几何未解；
  161 需把表达式里 N1/N2 别名映射到网名，且存在 E VALUE/G TABLE 两形态；
  12 需展开 L1/L2+K（绕组节点配对未解）；17 需生成 F + 0V 控制源，但 4 引脚顺序未解。
- **survey 前后（1482 文件）**：
  - build error **90 → 185**、ok **1380 → 1285**（新增 error 均为真实器件 fail-closed，
    不再有静默丢器件；其中 typeId64 已修复 19 文件，43/44/87/88/89/161/12 及 20/36/85/17 报错可见）；
  - 含“未覆盖/被跳过真实器件”typeId 的文件 **8 → 88**（从“假装覆盖”变为显式错误）；
  - 仪器符号仍覆盖 128 文件跳过（与 tina-export 一致）。
- 测试：`tsc-typeid.test.ts` 27 项——仪器 skip 参数化、真实器件 fail-closed 参数化、
  typeId64 合成/真实样例（DSD1+模型卡）、typeId37 导出、未知 typeId fail-closed。

## 12. task-43：真实器件完成映射（43/44/64 二极管类实际生成，2026-10-21，`feat/tsc-complete`）

延续 §11 的 P0 止血：把“真实器件 fail-closed”推进为**实际生成器件行**（不以报错当完成）。

- **模型卡来源（不再依赖 TINA 运行时）**：TINA 内置符号的模型卡在私有模型库 `CLCF.CAT`
  （二进制，非 SPICELIB 明文），用 `tina-export` oracle 提取 + 解密后的 SPICELIB 交叉核对
  （如 `MBR340` 在 `TPS54331.lib` 的 `D_MBR340_1`），固化到 `src/core/tina/model-cards.ts`
  （15 个型号：1N5228B/BZV80/CQX35A/MBRM120L/BAS40/1N4753/BAT17/MBR330/MBR340/1N2810/
  BZV37/CQX36A/CQY74L/1N4148/2N6756），导出时按型号名内联 `.MODEL`。
- **typeId43/44/64 已生成**：属性块 `01 <len> <型号+NUL> <descLen> <描述+NUL>` 解析出型号；
  typeId64 优先用内嵌 `.MODEL`，缺文本时回退内置卡（11 个缺卡文件补齐）。
  2 引脚 A/K 顺序：oracle 对账（TPS61000 `DSD1 VSW VOut D_MBRM120L_1` 逐字一致；
  VoltageLimiter `DZ1 … Vout D_1N5228B_1` 与 oracle 同向）；二极管的接地权重与电阻同类
  （0.5，不再把“碰到地”误当最佳候选）。
- **验证**：含 43/44/64 的 41 个文件中 **39 个 build ok**（2 个其它原因 error：
  type1 波形未支持、type23 二极管模型名缺失）；0 个“模型卡未内置”错误；D 行 202 条。
- **1482 survey（相对 §11 的 185 error / 1285 ok）**：error **185 → 165**、ok **1285 → 1305**、
  含未覆盖真实器件的文件 **88 → 75**（43/44/64 已移出该口径）。
- **仍不可解（有证据，不是暂时 fail-closed）**：20/36/87/88/89/12/17/85 的阻塞点是
  **TSC 不保存内置符号的引脚坐标**（`readTscPins` 仅对 type57 宏有 pin 记录；
  XML 导出只给 `component position/orientation`，内置符号无 `<pin>`；符号模板在 TINA
  二进制资源/CLCF.CAT 中，格式仅解到目录项/名字/指针层，模型记录仍不透明）；
  161 的阻塞点是表达式别名 N1/N2 → 网名映射（块内 `V_N1/V_N2` 与实例引脚名需符号几何），
  但其块内已见 `(V(N2)+V(N1))*0.5` 与引脚名 N1/N2/O(V)/Out(V)，可作为下一步符号几何标定的入口。

## 13. task-49：符号 pin 几何标定 — BJT（87/88）实际生成，2026-10-21，`feat/tsc-complete`

延续 §12：剩余真实器件的阻塞点是“内置符号 pin 坐标不在 TSC/XML”。本轮建立**标定流水线**并完成 BJT：

- **方法**：`build(debugNets)` 暴露任意坐标网名解析 + `componentPins` → 用支持器件/oracle 网表
  建立节点名映射；对每个 Q 实例取附近导线端点作为候选 pin 位置，按 oracle 节点名过滤；
  枚举 8 种正交变换，用 ≥5 实例联立求符号局部 pin 偏移表；留一交叉验证。
- **标定结果（87 NPN / 88 PNP 共用）**：`C=(16,-24) B=(-16,0) E=(16,24)`（局部坐标，y 向下）。
- **朝向解码**：TSC 组件 `flags2` — `orientation = (flags2 & 0x7) * 90`（0/90/180/270）、
  `mirrored = (flags2 & 0x100) != 0`（与 tina-export XML 的 orientation/mirrored 对账一致）。
- **生成**：Q 行 + `Q_<part>_<N|P>_1` 模型卡（内嵌 `.MODEL` 优先；缺文本回退内置
  `BUNDLED_Q_CARDS`：2N2222/MMBT3904TT1/BD237/PN2906A/QN2222A/QN2907A/TIP31）。
- **验收**：16 个 Q 实例 oracle 节点顺序核对 **15/16 完全一致**（1 例 CurrentSource20mA T1
  的 B/E 短接，待查该实例符号变体）；12 个 Q 文件转为 build ok；其它 3 个 TI 文件仍被 typeId161
  阻断，1 个 500mA Electronic Load 由 TIP31 卡片补齐。
- **1482 survey（相对 §12 的 165 error / 1305 ok）**：error **165 → 152**、ok **1305 → 1318**、
  含未覆盖真实器件文件 75 → **62**（87/88 移出）。

### 标定失败/未完成项（task-49 证据）

| typeId | 证据 | 结论 |
|---|---|---|
| 89 MOS | 语料仅 3 个实例（PowerSupplyLimit/CurrentSink/UC28600），其中 UC28600 的 type89 记录未能解析 → 有效样本 2 < 5 | 4 个 pin 偏移 + 8 变换自由度下欠定；无可信留出验证；需更多 TSC 来源或符号库解析 |
| 161 E/G | 4 引脚 + 表达式别名 `V_N1/V_N2`；oracle 至少 4 样本 | 本轮未完成两阶段拟合（先几何后别名）；块内已给出 pin 名/表达式，可直接接入标定流水线 |
| 12 变压器 | 全语料 2 实例（TPS65563A/UC1901） | L1/L2/K 参数 + 4 pin 配对，2 样本欠定 |
| 17 CCCS / 85 IC741 | 各 1 实例 | 单样本无法区分变换/引脚顺序；需符号库或合成标定样本 |
| 20 VCVS / 36 PotMeter | 样本充足（20:37 文件、36:6 文件），但本轮聚焦 Q；现有实验布局未做留出验证 | 下一轮可直接复用本标定流水线（4 引脚/3 引脚） |

## 14. task-52：VCVS（20）标定生成；剩余 25 文件收口，2026-10-21，`feat/tsc-complete`

- **typeId20 VCVS（E）已生成**：符号 pin 布局为 40×40 矩形角点，顺序 `out+=(40,0) out-=(40,40)
  in+=(0,0) in-=(0,40)`（局部坐标，y 向下）；朝向仍由 `flags2` 解码（低位 3 位=旋转象限、bit8=镜像）。
  标定/验证：THS4509/THS4513/THS4520/LME49726 等 **22/22 条 E 行节点顺序与 oracle 完全一致**
  （含 `E_E1/E_U2` 等内部 E 器件对照）；1482 survey 中 **37/37 个 type20 文件转 build ok**。
- **1482 survey（相对 task-49 的 152 error / 1318 ok）**：error **152 → 115**、ok **1318 → 1355**、
  含未覆盖真实器件文件 **62 → 25**。
- **剩余 25 文件**：typeId161（13：E/G 两形态 + 4 引脚别名，两阶段标定未完成；块内已有
  `N1/N2/O(V)/Out(V)`、`V_N1/V_N2`、表达式）；typeId36（6：oracle 导出为 `XPn A B C PotMeter
  PARAMS: Res= Percent=`，TSPICE.LIB 子电路 `R1 A-C / R2 B-C` 已知；结构标定用 flags2 朝向规则
  仅 3/6 命中，需符号 pin 表或 XML 朝向真值）；typeId89（3：4 引脚 D/G/S/S，样本只有 3）；
  typeId12（2：L1/L2/K 配对）；typeId17/85（各 1，单样本欠定）。
- 下一轮可直接复用标定工具（`struct-fit-36.ts` / `calib-q.ts` / `validate-20.ts`）并补 oracle 样本。

## 15. task-55：161 E/G 生成 + 网络命名/default BJT 收口，2026-10-21，`feat/tsc-complete`

- **typeId161 已生成（13/13 文件 ok）**：块内自带的 pin 记录（`03 01 00 00 2a 00 00 00` + 名称 + dx/dy）
  直接给出几何：N1/N2 控制、O(...) 输出；别名 `V_N1/V_N2` 映射到 pin 网名，表达式按
  `V(Nx)`→`V(net,0)` 替换，生成 `E ... VALUE = {...}`；BQ25504 的表达式后 u16 count + doubles
  解码为 `G ... TABLE {V(net,0)} = (...)`。对账：LM7322/LM1875/LM1876 的 E 行与 oracle
  **逐字一致**；BQ25504 G 行节点与表值一致（4/4 样本校验）。
- **网络命名对齐 TINA**：电源/地端口（type3/33/58）与宏（type57）引脚名都参与网络命名
  （例如 VDD/VSS/VIN_DC），E/G 表达式因此与 oracle 同名；这同时改善其它类型对账可读性。
- **默认 BJT（SPICE-BJT）**：LM4702/LME49810/LME49811 的 T5/T6 未选型号，TINA 导出
  `Q__NPN_N_1`/`Q__PNP_P_1` 默认卡；已内置 `DEFAULT_Q_CARDS` 并修复符号 ID 误判为型号名
  （过滤 `T_<hex>`），3 文件恢复。
- **1482 survey（相对 task-52 的 115 error / 1355 ok / 25 未覆盖）**：error **102**、ok **1368**、
  含未覆盖真实器件文件 **12**；161 已移出该口径。
- **剩余 12 文件**：36（6）、89（3）、12（2）、17/85（1 文件，同属 UC28600）。
  这些类型的**属性块无内嵌 pin 记录**（不同于 161），几何需符号库/差分标定；证据与下一步见
  `audit/exec/fix-tsc-final-classes.md`。

## 16. task-56：36/89/12/17/85 差分标定尝试（负结果记录），2026-10-21

目标：用“平移/旋转组件位置 → tina-export 重导出 → 看哪个 oracle 节点脱开”反推最后 12 文件的 pin 偏移。
结论：**对 36（及同类无内嵌 pin 的宏）差分法无效**，几何仍缺；不要重复该路径。

### 36 PotMeter 实验（Diff Amp CMRR Trim，XP1 A B C）

- 位置平移：±8/16/24 与 ±40/80/120 px（x/y 各方向，共 24 次重导出）——**XP1 的 A/B 节点始终为 9/10**；
  仅 C 节点 5→11（自动网）变化。XML 导出确认组件 `position` 已随补丁移动（例如 664→704），
  即补丁生效但网表连接不变。
- 朝向补丁：flags2 = 0/1/2/3/0x100..0x103（8 次重导出）——XP1 节点全部保持 9 10 5，**无任何变化**。
- 解释：这类宏组件的 TSC 连接关系不在“组件位置 + 符号模板”上（由 TINA 内部/其它记录维持），
  单纯改位置/朝向不会让导出网表重新按几何布线；差分法只能观测到 C 这类无稳定连接的引脚。
- 布局搜索（6 样本 × oracle A/B/C + netAt + 8 朝向，候选 ±40/±80 网格）：176 组“全样本通过”布局，
  且多数仅靠结构分区（数值 net 映射缺失）成立 → **不唯一**，不能据此固化 pin 表。

### 其它类型

- 89（3 样本）：直接网名定位给出候选（如 PowerSupplyLimit pin0≈(-24,-16)/(-56,-16)、pin2≈(8,16)），
  但 4 pin 的 D/G/S/S 与样本数/映射缺失 → 欠定。
- 12/17/85（1-2 样本）：直接定位只有零散候选，单样本无法验证顺序/唯一性。

### 可执行下一步（符号库路径）

1. 解析 TINA 符号模板：`CLCF.CAT` 已解到目录项/名字/指针层；符号 pin 坐标在二进制记录中，
   需要继续逆向（或用 TINA 符号编辑器导出）。
2. 让 TINA 显式保存带符号定义的文件：161 的块内 pin 记录就是 TINA 自己写入的；如能让 TINA
   对这些内置宏执行“保存/转宏”，即可把 pin 表物化进 TSC（当前 tina-run 不支持保存命令）。
3. 若得到符号 pin 表，直接复用本仓库 `baseOffsets`/生成分支即可（36 的 XP/R 生成逻辑、89 的 M 卡、
   12 的 L+K、17 的 F+0V、85 的 X 都已就绪）。

## 17. task-58：TINA 符号 pin 物化调查（命令 ID / COM / 保存实验），2026-10-21

目标：让 TINA 自己把内置宏 pin 写进 TSC（路径 A）。结论：**保存命令不物化 pin**；
命令 ID 与 COM 结论如下，供下一轮直接使用。

### 菜单命令 ID（TINA 9.3.150 实测，GetMenu/GetMenuItemInfo）

- 文件(&F) id=4：新建 5 / 打开 6 / **保存 9** / **另存为 10** / 关闭 12；
- 导出(&E) id=22：子项 **Tina CIR 24 / PSpice CIR 25 / 图形 26 / XML 28**；
- 导入(&I) id=38：XML 39 / “导入TINA符号库” 40 / PSpice网表 44；
- 编辑(&E) id=56：全选 64；工具(&O) id=260：**新建宏 275 / 编辑宏 276 / 保存宏 277**。

### 保存实验（Diff Amp CMRR Trim，36 PotMeter）

- WM_COMMAND 9（File/Save）发送成功、无对话框；文件被重写：
  size 105060 → **105808**，PIN_PREFIX 计数 12 → **12**，P1 块内 pin 记录 **0 → 0**。
- diff：变化只是文件头 **TINA 7.0.26.22 → TINA 9.3.150.328** 的格式升级与记录偏移重排，
  **没有新增符号 pin 记录**（161 式 PIN_PREFIX 未出现）。
- 结论：文件保存/格式升级≠符号 pin 物化；内置宏仍以库引用形式存在。

### COM/ActiveX 调查

- TINA 注册了两个 ProgID：`Tina.Schematic`（仅文件关联，无 CLSID）与 **`Tina.TINA_AO`**；
  `TINA_AO` 的 CLSID = `{6BFF2907-3847-4F13-BF30-B6510568115B}`，LocalServer32 = `tina.exe`（无参数）。
- 64-bit pwsh 与 32-bit Windows PowerShell 均 `New-Object -ComObject Tina.TINA_AO` 失败
  （NullReference；服务器进程被启动但未完成激活，已按记录的 PID 清理）。
  无注册 TypeLib 条目 → 需要 `/Automation` 类命令行开关或注册修正；不对本机注册表做修改。

### 下一轮可执行步骤（按顺序）

1. 用已实测的菜单 ID：选中组件（编辑/全选 64）→ 工具/**新建宏 275**（或 编辑宏 276/保存宏 277），
   观察是否生成含 pin 定义的宏/TSC 段；这是“让 TINA 物化符号”的最短剩余路径。
2. 若宏路径仍不物化：从 `tina.exe` 字符串/导出表找自动化启动开关（`TINA_AO` 已见类型字符串），
   或解析 `CLCF.CAT` 符号模板二进制（目录项已解，符号记录未解）。
3. 拿到 pin 表后直接复用现有生成分支（36 XP/R、89 M、12 L+K、17 F+0V、85 X）。

## 18. task-60：TINA 宏向导（64→275）实测与失败点，2026-10-21

- **可复现**：对 TSC（Diff Amp CMRR Trim，36 PotMeter）先 WM_COMMAND **64（全选）** 再 **275（新建宏）**，
  TINA 弹出 **`TfMacroWiz`**（标题“新建宏”）向导：页 `tsSource`（radio：选中部分/文件/当前电路/空白电路、
  宏名 TEdit、VHDL 复选框、默认值 TEdit）与 `tsSubCkt` 页，按钮 **取消/帮助/>下一步/<上一步**。
- **失败点**：用 PostMessage **BM_CLICK（0xF5）** 点 `>下一步`（HWND 每次一致，如 2956932）连续 12 轮，
  向导页面不前进（始终 tsSource）；无新文件产生；TSC 未变（size 105060、PIN_PREFIX 12→12）。
  推断：按钮处于禁用态或向导要求真实输入/选中状态（PostMessage BM_CLICK 不足以驱动该 Delphi 向导）。
- **`/Automation`**：`tina.exe /Automation <tsc>` 进程可启动并存活（PID 记录后清理），但 32-bit/64-bit
  COM `New-Object -ComObject Tina.TINA_AO` 仍报 NullReference；未改注册表。
- **下一轮唯一动作**：用真实输入（SendInput/鼠标点击）或 Frida 直接调用向导按钮的 OnClick（而非
  BM_CLICK）驱动 `TfMacroWiz`，且先确认 64 全选后 TINA 内部 selection 非空；若向导仍不前进，
  则转路径 B（`CLCF.CAT` 符号模板 / Shaped.exe 导出 pin 表）。

## 19. task-61：宏向导真实输入（SendInput）终止证据，2026-10-21

- 真实输入驱动 `TfMacroWiz`：`SetForegroundWindow`（AttachThreadInput）+ `SendInput` 鼠标点击
  （画布中心；画布原点+(664,272)=(751,432) 的 P1 位置）+ 真实 Ctrl+A，向导 `>下一步` 始终
  **enabled=false**（rect [402,520,445,534]），页面停在 `tsSource`；25 步循环无进展，无新文件，
  TSC size 105060 / PIN_PREFIX 12→12。结论：自动化无法建立 TINA 内部 selection → **路径 A 终止**。
- 路径 B 实测线索：`SPMACROS.IND`（323,624B）= 4-byte LE offset + len + name 的宏索引
  （OP-07C @164388，前缀 `cb 50 00 00 0a "OP-07C/301"`）；`CLCF.CAT`（7.26MB）IRFR222 @2,043,835；
  `TSPICE.LIB` PotMeter 子电路 @195；`TINA.PDB` OP-07C @145,047；**PotMeter 不在两个索引中**。
- 下一轮第一步：解析 SPMACROS.IND 索引并用 offset 去 MACROLIB/SPMACROS.LIB/TINA.PDB 验证记录归属，
  解析 OP-07C pin 表并用 85 oracle 验证格式；再从 CLCF.CAT 取 IRFR222（89）、从 TINA.PDB/exe 找 PotMeter（36）。

## 20. task-62：TINA.PDB 解析为 part→pin（名称/顺序），2026-10-21

- 新增 `src/core/tina/pdb.ts`（+`tests/tina-pdb.test.ts`）：解析 TINA ASCII PDB
  `PART=PKG (1@NAME 2@NAME ...);`，支持 `number@name` 与无编号（按顺序编号）；7 个 PDB、15,499 个 part 可解析。
- 目标 pin 表（`audit/scratch/fix-tsc-last12/pdb-pins.json`）：OP-07C/uA741C=DIP8(NC In- In+ V- NC Out V+ NC)；
  IRFR222=TO252AA(G D S)；2N6756=TO204AA(G S D)；TPS65563A=QFN16；UC1901=DIP16。PotMeter/CCCS 不在 PDB。
- **仍不能生成**：PDB 只有 pin 名/顺序、无 dx/dy；85/89/12/17 的 TSC 属性块 dump 也只有型号/参数、无 pin 记录
  （`dump-blocks-85-89-12-17.ts`）；TSC/PDB 均无符号坐标，需符号模板或布局搜索。
- 下一轮：89 三样本（M 行 [D,G,S,S] + TSC 端点 + netAt 名称）搜索 4-pin 公共布局（8 朝向），
  85 用 OP-07C 5 pin（In-/In+/V-/V+/Out）同法；唯一则实现生成并用 3 个 oracle 对账。

## 21. task-63：89 MOS 布局搜索（IRFR222 通过，2N6756 失败），2026-10-21

- 端点 4-tuple 交集 0、标准网格布局 0；精选 canonical 变体 12 组结构通过，但按 oracle incident 器件验证：
  **IRFR222（UC28600）** 用 `D(16,-24) G(-16,8) S=B(16,24)`（恒等朝向）生成
  `MIRFRC20 Top_Drain Top_OUT n15 n15 ME_IRFR222_N_1 NRD=0 NRS=0`；n15 的 incident 器件 R10/R11
  与 oracle 节点 19 的 R10/R11 **完全一致** → 该布局成立。
- **2N6756（PowerSupplyLimit/CurrentSink）** 同一布局的 M 引脚网无其它顶层器件（孤立），
  与 oracle 的 5/3/1 连接集（C1 E1 R2 R3 VPOS 等）不符 → 2N6756 符号锚点/布局不同。
- 为避免输出错误网表，本轮 89 生成改动已回滚（仍 fail-closed）；下一轮用 `search89-incidence.ts`
  按 part 做 incident 匹配布局搜索（2N6756 两样本同时 jaccard=1 才启用）。

## 22. task-64：89 IRFR222 实际生成（2N6756 仍 fail-closed），2026-10-21

- typeId89：采用已验证布局 `D=(16,-24) G=(-16,8) S=B=(16,24)`，仅对 part=IRFR222 启用生成；
  UC28600 生成 `MIRFRC20 Top_Drain Top_OUT n15 n15 ME_IRFR222_N_1 NRD=0 NRS=0`，
  D/G 标签与 oracle 逐字一致，S/B incident R10/R11 == oracle 节点 19，模型卡已加回。
- 2N6756（PowerSupplyLimit/CurrentSink）同布局引脚孤立（incident 空）→ 保持 fail-closed；
  下一步用 `search89-incidence.ts` 按 incident jaccard=1 搜索其符号布局。
- 85/36 本轮未完成：85 用 PDB 名 + oracle X incident 搜索；36 用 TSPICE A/B/C + 已测 A/B + C wiper。
- 回归：`tests/tsc-typeid.test.ts` 32 passed（新增 IRFR222 M 行断言）。

## 23. task-65：2N6756 incident 搜索（未收敛），2026-10-21

- 候选=导线端点，incident jaccard 与 oracle 对比：CurrentSink 的 pin0/pin1 有部分命中
  （D≈(16,-80) incident VILOAD；G≈(-16,8)/(-48,8) incident R2/XU1），pin2/3 无命中；
  PowerSupplyLimit 三 pin 均无 ≥0.8 候选（本网表器件集/命名与 oracle 差异大）。
- 结论：2N6756 符号布局与 IRFR222 不同且当前网表覆盖不足，不能唯一确定 → 保持 fail-closed；
  下一步先修这两样本 incident 覆盖，再做 4-tuple×8 朝向双样本搜索。
- 85/36 未做；IRFR222 生成已在 task-64 落地（89 未覆盖 12→10）。

## 24. task-66：顶层覆盖 diff 与布局搜索（本轮未跑通），2026-10-21

- 已 merge master `7e44870`；本轮未改产品代码、未新增生成（上下文/时间上限）。
- 既定方向：先对比 PowerSupplyLimit/CurrentSink 与 oracle 的顶层器件集（E1/VPOS/VILOAD/I1 缺失或不同名），
  再修 typeId 生成/命名，之后 2N6756 4-tuple×8 朝向 incident jaccard≥0.95、85 OP-07C 5pin、36 PotMeter。
- `diff-top.ts` 已写但本轮 shell 引号损坏未跑通；下一轮用 write 工具落盘后重跑。
- survey 不变（error 102 / ok 1368 / 未覆盖 10）；IRFR222 仍是本会话唯一 89 增量。

## 25. task-67：P0 电源源 VPos/Vps_DC 根因定位（未修复），2026-10-21

- 实测 inventory：PowerSupplyLimit components = C1:t10 R1:t9 R2:t9 Iload:t34 T1:t89 RL:t9 U1:t57（**无 VPos/无 type3/33/58**）；
  CurrentSink = C1:t10 R1:t9 R2:t9 Iload:t34 T2:t89 R2:t9 Vps:t16 U1:t57（**无 Vps_DC**）。
  两样本 warnings 为空 → 电源源被静默丢失。
- 根因：这两个 power 符号不是任何已解析 typeId，`readTscInventory` 的组件扫描未收集这类记录；
  生成阶段“看不见”它们，无法只在生成分支检测。名称 VPos/Vps_DC 在 TSC 中不存在（TINA 自动命名）。
- 下一轮：在 TSC 搜 double 28.0/50.0 + wires nameLen=0 记录 + 与 XML/另存 diff，确定该记录 type/字段；
  扩展 reader 生成 V... 或对未知记录 fail-closed error。

## 26. Round4 A1：power-source 记录定位（未止血），2026-10-21

- PowerSupplyLimit.TSC VPos 符号记录 @0x3D31：`02 36 00` + blockLen 0x76 + x/y/h/f1 + nameLen 3 + name "V+"，
  属性块内 **28.0 double @0x3D9C**；C1 记录 @0x3DAF 同 magic 但被 reader 收集（typeId10）。
- 根因：readTscInventory 未收集该符号记录 → build 无 error/warning 静默丢源。
- 止血方案：reader 扫描全部 02 36 00 记录并与 components.offset 对账，未分类符号记录 → fail-closed error；
  先在 1482 文件验证误报=0；可解析则生成 V<name> node 0 value。本轮未实现（上下文耗尽）。

## 27. Round4 A1 完成：V+ 电源记录不再静默丢失，2026-10-21

- 根因：power 记录是合法 typeId=67 组件，name="V+"；`readTscInventory` 的名字正则
  `^[A-Za-z_][A-Za-z0-9_.-]*$` 不接受 `+`，整条记录被丢弃 → 网表静默缺 VPos。
- 修复：reader 名字允许 `+`/`-`；netlist 设计器名 sanitize（V+ → V_，按 sanitize 基名去重）。
- 实测：PowerSupplyLimit 生成 `V_ n1 0 28`（oracle VPos 5 0 28）；CurrentSink 生成
  `V_ n1 0 15`（oracle VPos 15）；CurrentSink 的 Vps 周期波形在无 `.TRAN` 时仍显式 error，
  不静默。1482 survey：ok 1368 / error 102 不变（无新误报）。
- 回归：`tests/tina-power-record.test.ts`（合成 V+ 记录 typeId/name/pin/value）。
- 剩余：2N6756 布局仍 fail-closed；未做全量 `02 36 00` 未收集记录对账。
