# TSC 纯静态导出：计划与决策

> 目标、阶段、状态、决策、开放问题都放这里。
> 格式事实与架构见 [`tsc-static-design.md`](tsc-static-design.md)；
> 历史批跑与修复记录见 [`tsc-static-history.md`](tsc-static-history.md)。
>
> 当前日期：2026-10-20（已合入主线，v0.3.0 集成 checkpoint）

## 1. 目标与范围

做一个不依赖 TINA/Frida 的 `.TSC` → SPICE 网表导出器：

- 正式入口：`spicehappy tsc-export`
- 输出：按分析拆分的网表 + manifest
- oracle：`tina-export` / TINA XML，仅开发期使用
- `tina-run`：维护/兜底，不删除
- 覆盖范围：可验证子集；未支持记录必须失败，不能静默生成错误网表

## 2. 当前状态

已落地：

- 组件/导线/引脚扫描，数值按记录版本固定字段读取
- R/C/L/V/I/D、子电路、地、标签、测点/箭头
- type16：SIN / PULSE / PWL(type9) / 六段 PWL(type3) / 方波(type5) / 三角波(type6)
- 模型名按类型固定字段读取；`SPICELIB` 依赖内联（X 行的 `PARAMS:` 参数不当作模型名）
- 重复 designator 生成 `_2/_3`
- 未映射波形/缺失字段/0 组件由 `tsc-export` 非零退出；外部模型缺失默认拒绝，
  `--allow-missing-models` 显式放行并在 manifest 记 warning

验证结果：

- `npm test`：50 个测试文件 / 495 个测试（494 passed / 1 skipped：QSPICE beta 过期，环境不可用；本机 TINA 在 D: 时 TSC/真实库测试全部真实运行）
- **389 oracle 缓存已丢失（未入库）**，历史 MATCH/DIFF 数字无法复现；2026-10-20 重建抽样归因见
  `audit/exec/research-tsc-coverage.md`（仓库外）
- 全量 1482 个 TSC 静态构建：PWL(type9) 多对打包修复后（旧口径：强制 `.TRAN 1U 1M`）
  build error **319 → 206** / ok 1151→1264；**分析属性解码后**（新口径：用 TSC 解出的
  `.TRAN/.AC`）build error **206 → 90** / ok **1264 → 1380**，`周期波形…超出可展开范围`
  **116 → 0**，分析卡解码覆盖 **1482/1482** 文件（2026-10-20 task-24）
- 分析解码 oracle 对账（20 个 tina-export 样本）：AC 起止频率 **20/20** 一致、
  TRAN 终止时间/步长 **19/20** 一致（1 例为不同 TSC 版本的 83f2 布局变体未解码）
- typeId 覆盖：仪器/虚拟符号 **12 个 typeId**（32/35/46/47/52/59/60/61/81/83/86/96）按 TINA 行为跳过（128 文件）；\r\n  **真实器件一律 fail-closed**（不再静默跳过）：64 已映射（D + 内嵌模型卡），43/44/87/88/89/161/12/20/36/85/17 等报错；\r\n  2026-10-21 修复 v0.9 跳过集误分类（P0，见 history §11 与 `audit/exec/fix-tsc-skipset-risk.md`）
- 0 组件旧布局与缺外部模型已 fail-closed（非零退出；`--allow-missing-models` 显式放行）
- Divider 全流程：LTspice f3dB 465903 Hz，ngspice 465904 Hz，相对差 <0.01%

已知边界：

- type1 波形未映射
- 未支持器件 typeId：只有仪器/虚拟符号（12 个）按 TINA 行为跳过（warning）；
  真实器件不能忠实映射时一律 fail-closed error（43/44/87/88/89/161/12/20/36/85/17），
  保证不会再静默丢器件；typeId64 已可映射（见 design §2.6）
- 2 引脚器件引脚几何仍有候选评分误判
- 分析属性：`.TRAN`/`.AC` 已从 TSC 尾部 F2 记录解码（`--analysis` 显式卡优先；
  `--no-analysis-from-tsc` 可关闭）；**`.DC` 只解出 start/stop，扫描源与“分析启用”
  标志未解码 → 不生成 `.DC` 卡**；TRAN 的 tstart/tmax/UIC 同理
- TINA 6/7 旧布局静态扫描得到 0 组件，导出时 fail-closed 拒绝（支持旧布局仍是开放项）
- 层次图/多页/总线、晶体管/受控源/数字器件未完整覆盖
- 比较器（`tests/probes/`）：历史 `netlist-signature.ts` 口径不合并 `+` 续行、不做
  V/I 隐式 0 值归一，会把 TINA oracle 误判成 DIFF；研究/复核请用
  `tests/probes/tsc-coverage/signature.ts`（续行 + 数值 + 表头语义已归一）。

## 3. 阶段

| 阶段 | 状态 | 内容 |
|---|---|---|
| P0 语料与 oracle | ✅（首批） | 1494 个 TSC inventory；389 个第一批文件批跑；1251 个类型白名单文件尚未全部跑 oracle |
| P1 记录与组件 | ✅（当前版本） | 记录扫描、组件/值/模型字段；TINA 6/7 旧布局未做 |
| P2 连接关系 | 🚧 | 导线并查集、标签、地、子电路引脚；2 引脚几何仍不完整 |
| P3 分析与模型 | 🚧 | 模型内联完成；`.TRAN/.AC` 分析属性已解码（DC 源/启用未解）；波形 type1 未完成 |
| P4 接入 sim | ⏳ | `CircuitSource { kind: 'tina-tsc' }` 未实现 |

## 4. 决策记录

| 决策 | 依据 |
|---|---|
| 运行时零 TINA/Frida，静态读取 `.TSC` | 生产环境不依赖 GUI；TINA 仅作 oracle |
| `tina-run` 保留 | 维护、导出对照、静态路径失败时兜底 |
| 组件值按记录版本固定字段读取，禁止 `scanValue()` | 扫描“附近像数字的 double”会把 10k 读成 10000、把 2.1e9 读成电容 |
| `tsc-export` fail-closed | 未映射波形/缺失字段/模型名缺失必须非零退出 |
| 0 组件（TINA 6/7 旧布局）必须非零退出 | 42B 空网表配 exit 0 与 fail-closed 声明矛盾（audit P1-3） |
| 外部模型缺失默认拒绝，`--allow-missing-models` 才放行 | 缺模型的网表不可仿真，静默成功会误导用户（audit P1-3） |
| TSC 测试路径经 helper 解析（env → C:/D: known path） | 硬编码 `C:\...` 让非 C: 安装机的 15 项测试全 skip（audit P1-4） |
| PWL(type9) 支持 TINA 的全部点表打包变体 | 单记录多对/逗号分隔/`(time,value)` 括号/末尾空记录；只认单对会让 117 个文件误报“未支持的波形类型 9” |
| oracle 比较器先合并 `+` 续行并归一数值/表头语义 | TINA 长行续行、`1K` vs `1000`、ammeter 无值 V 源会把等价网表误判 DIFF |
| X 行模型名在 `PARAMS:` 处截断 | 参数键值被当成模型名，manifest 出现假 `modelsMissing`（audit P2-7） |
| 重复 designator 生成 `_2/_3` | 同名器件不能互相覆盖 `pinMap`，SPICE 也不允许重复 designator |
| type33 是测点/标签，type34 是电流箭头 | TINA oracle：type33 不生成源；type34 导出 0V 测点 |
| type16 的 `_DC` 源写 `AC 0` | 否则 `ensureAcSources()` 会给主源和 DC 源同时加 AC 1 |
| type3/5/6 按 `.TRAN` 展开有限 PWL | LTspice/ngspice 不支持 TINA 的 `PWL REPEAT FOREVER` |
| 模型名按类型固定字段 | type57 在 `+0x05`，type23 在 value 同位置；不再扫描字符串 |
| 电阻接地候选权重 0.5 | 权重 0 会让 REF3312 的 R1 地端悬空 |
| 分析卡从 TSC 尾部 F2 记录解码，用户 `--analysis` 优先 | 1482 文件全部含分析记录；解码后周期波形 error 116→0，oracle 对账 AC 20/20、TRAN 19/20 |
| 仪器/虚拟符号（32/61/64/83/87/88）跳过而不报错 | 20 个 tina-export 样本中这些符号均**不出现在 oracle 网表**，报 unsupported 反而偏离 TINA 行为 |
| typeId20(VCVS/E) 识别但默认 fail-closed | 字母/4 引脚/增益已由 oracle 确认，但两实例镜像方向不同、引脚顺序不可靠 → 不生成可能接错节点的 E 器件 |

## 5. 开放问题

1. **type1 波形**：4 个样例，payload 未映射。
2. **2 引脚符号几何**：不同符号的长度/方向不同，当前候选评分会选错。
3. **比较器**：需要补 E/M/Q/S/F/H/U/K 等顶层器件；X 需要比较引脚顺序。
4. **分析属性剩余**：`.DC` 扫描源/“分析启用”标志未解码；TRAN 的 tstart/tmax/UIC 未解码；
   0x83f2 旧版本布局（stop 在 +12）已识别并回退解码（921fd9 样本 → `.TRAN 2N 1U`）。
5. **typeId 剩余**：43/44/64 已实际生成（v0.13，见 history §12）；“可见未覆盖”文件 75 个（87/88/89/161/12/20/36/85/17）。这些内置符号的**引脚坐标不在 TSC/XML 中**（XML 仅 component position/orientation），是剩余映射的主要阻塞点；下一步需符号几何标定（TINA 二进制资源/CLCF.CAT 或受控 oracle 标定）。
   typeId20 的引脚顺序需更多 oracle（含镜像实例）才能安全生成。
6. **TINA 6/7 旧布局**：本机 EXAMPLES 有 12 个 0 组件文件，主要是旧记录格式；
   导出已 fail-closed 拒绝，解码旧记录格式仍是开放项。
7. **1251 个类型白名单文件**：尚未全部跑 oracle，现有静态对账只基于 20 个抽样。
8. **层次图/多页/总线/数字器件**：未支持。

## 6. 下一步

1. type1 波形字段表。
2. 2 引脚符号几何：从符号定义或更多 oracle 反推固定引脚表。
3. 比较器补器件类型与 X 引脚顺序。
4. `.DC` 扫描源/启用标志 + TRAN tstart/tmax/UIC 解码；补 83f2 变体。
5. 剩余 typeId（36 引脚顺序/Percent 字段、37 模型名、85 引脚、17 巨大文件）与 typeId20 引脚顺序。
6. 支持 TINA 6/7 旧布局。
7. 重跑 1251 个文件的 oracle 批跑，更新 MATCH/DIFF 基线。

## v0.8 更新（2026-10-20）

- **TRAN 全参数解码**：`0x83f2 +6` = tstart、`+3` = UIC（1=关，0/2=开）、`0x8cf2 +176` = tmax（1e10 = 未设置）；
  输出 `.TRAN step stop [tstart [tmax]] [UIC]`。26 个 tina-export oracle 样本：AC 24/24、TRAN 全参数 23/24
  （TPS40007 `.TRAN 5U 2.5M 0 25N UIC`、UCC3803、TPS2491 均逐参数命中；1 例旧版本 0x83f2 布局变体保持 warning）。
- **`.DC` 边界**：扫描源/分析启用标志在 20+13 个 oracle 样本中无可信承载字段 → 只解 start/stop，不生成 `.DC` 卡
  （warning 保留，避免写入用户未启用的扫描）。
- **typeId 收尾**：新增 13 个 oracle 样本，47/161/59/43/81/35/52/44 均为 TINA 不导出的仪器/虚拟/开关符号 →
  跳过集扩到 14 个 typeId（190 文件受益）；含未覆盖 typeId 的文件 **87 → 21**（Top：typeId 36 电位器宏 6 文件）。
- 全量 1482 静态 survey：build error **90** / ok **1380**（与 v0.7 相同，TRAN 扩展不改变 error 数）；分析卡解码 1482/1482。
- 测试：`tsc-analysis` 13 项、`tsc-typeid` 17 项；报告 `audit/exec/fix-tsc-remaining.md`。

## v0.9 更新（2026-10-20）

- **80x 83f2 旧布局**：921fd9 样本的 `0x83f2` 比常规布局前移 2 字节（stop 在 +12、tstart 在 +4）。
  解码器先试 +14（要求 stop ≥1e-15 以排除次正规垃圾），失败回退 +12，并标记 `legacyLayout`；
  真实样本 921fd9 现解出 `.TRAN 2N 1U`（与 oracle 一致），合成回归用例覆盖两种布局。
- **`.DC` 结论（固化）**：扩展扫描 0x80..0xff 的 F2 标签（实际只出现 0x80..0x92）、原始字符串定位、
  组件索引/启用位分离（20+15 个 oracle 样本）后仍无可信“扫描源 + 启用位”字段：
  源名只作为组件记录名出现；旧版本 81f2 尾部在 3 个样本里带源名字符串，但**关闭 DC 的样本同样带**
  → 无法区分启用状态。结论：**不解码 .DC 源/启用位**，只保留 start/stop 与 warning。
- **剩余 typeId**：新增 10 个 oracle 样本定性为 TINA 不导出符号（89/12/46/60/86/96）→ 跳过集扩到 20 个；
  typeId36 = TINA `PotMeter` 宏（Res 可解、Percent 恒 10M、3 引脚顺序不可信）、typeId37 = 带内部模型名的
  电容、typeId85 = 运放宏（无引脚记录）→ 三者明确 fail-closed + 专用 warning；
  typeId17 只出现在 1 个 5.4MB 文件，未定性。含未覆盖 typeId 文件 **21 → 10**。
- 全量 1482 survey：build error **90** / ok **1380** 不变；跳过符号覆盖 200 文件。
- 测试：`tsc-analysis` 14 项、`tsc-typeid` 26 项。报告 `audit/exec/fix-tsc-finish.md`。

## v0.10 更新（2026-10-21）

- **typeId36 PotMeter（6 文件）**：Res/Percent 字段已定案并 6/6 oracle 对账通过
  （Res 在属性块值字段；Percent 在值字段 +0x0e，块内 1.0 ⇒ oracle `Percent=10M`=0.01，
  用 δ 改写实验 0.25⇒2.5M 验证）；宏行为 `R1=A-C=Res·P`、`R2=B-C=Res·(1-P)` 来自
  TINA `TSPICE.LIB` 的 `.SUBCKT PotMeter A B C PARAMS: Res,Percent`。
  **仍 fail-closed**：A/B/C 三引脚的符号几何/顺序未解（TSC 不存引脚记录；TINA 符号模板
  不在 TSC/库文本；XML 导出命令 0x1C 本机导出失败；用 oracle 节点映射 + 附近导线端点
  做跨 6 样本几何拟合无一致解）。→ 6 文件保留明确 warning（含已解 Res/Percent）。
- **typeId37（2 文件）**：oracle 为 `C3 V+ 0 C_CAP_2 47U IC=0`；属性块值字段解出 47µ
  （2/2 文件、4/4 电容命中）；`C_CAP_1/2` 的 `.MODEL` 参数是惰性 TC（≈1.4e-293≈0），
  语义等价于纯电容 → 按 `C name n1 n2 47u` 导出（不带模型），2 文件清零。
- **typeId85（1 文件）**：属性块解出模型名 `OP-07C` + 描述 `Macro NPN input`；
  但 TSC 无引脚记录（5 引脚顺序不可解），且模型子电路只在 TINA 模型库
  （TI.LIB 定义 `OP-07C/301`，与 oracle 行引用的 `OP-07C` 名字不同）→ fail-closed + warning。
- **typeId17（1 文件）**：组件名 `CCCS1`，typeId17 = 电流控制电流源（CCCS，4 引脚），
  增益 0.8 已解码；SPICE F 器件需要“控制电压源名”，TSC 未存该引用 → fail-closed + warning。
- **.DC**：仍维持“只解 start/stop、不出卡”。本轮补充排除：F2 标签实际只到 0x92（无更高
  标签）、源名只作为组件记录名出现、旧版本 81f2 尾部带源名但 DC 关闭样本也带；
  字段改写（mutation）方法已用于 PotMeter 字段验证（见上），DC 缺少可枚举的候选启用位。
- 全量 1482 survey：build error **90** / ok **1380** 不变；含未覆盖 typeId 文件 **10 → 8**。
- **旧跳过集审计（重要风险）**：oracle 复核发现 v0.9 跳过集中的
  43(ZenerDiode)/44(RLED)/64/87(Bipolar_NPN)/88(Bipolar_PNP)/89(NMOS)/12/161
  在 TINA 网表中**是真实器件**（如 `DZ1 … D_BZV80_1`、`QT1 … Q_QN2907A_P_1`、
  `MT1 … ME_2N6756_N_1`、`ECS1 … VALUE={…}`），当前被跳过会丢器件；修复映射需
  引脚顺序/模型名解码，列入后续任务（证据见 `audit/exec/fix-tsc-final10.md`）。

## v0.11 更新（2026-10-21，P0 修复）

- **跳过集误分类修复（P0）**：oracle 复核证明 v0.9 `SKIP_TYPE_IDS` 中的 12/43/44/64/87/88/89/161
  是真实器件（D/Q/M/E/K 行）。已从跳过集移除；仪器符号集收窄到 12 个 typeId。
- **typeId64 二极管已映射**：属性块内嵌的 TINA `.MODEL` 文本（分段 + `+` 续行）解析后按
  `D_<base>_1` 命名生成 `D` 行并内联 `.MODEL`；TPS61000 oracle 逐字对账一致。
- **不可解真实器件 fail-closed（error）**：43/44（模型卡只在 TINA 库）、87/88（3 引脚几何）、
  89（模型参数缺失 + 4 引脚几何）、161（别名映射）、12（L/K 展开）；另把 20/36/85/17 与未知
  typeId 的 warning 跳过改为 error，彻底消除“静默丢器件”。
- 1482 survey：build error **90 → 185** / ok **1380 → 1285**；含缺失真实器件的文件
  **8 → 88**（从静默覆盖变为显式错误）；仪器符号仍覆盖 128 文件。


## v0.13 更新（2026-10-21，task-43 完成映射）

- 43/44/64 二极管类**实际生成器件行**：属性块型号名 + 内置模型卡（15 型号，来自 tina-export
  oracle 与解密 SPICELIB 交叉核对）→ D + `.MODEL`；2 引脚 A/K 顺序用 oracle 对账。
- 1482 survey：error 185 → **165**、ok 1285 → **1305**、含未覆盖真实器件的文件 88 → **75**。
- 剩余 75 文件（87/88/89/161/12/20/36/85/17）的阻塞证据：内置符号引脚坐标不在 TSC/XML，
  符号模板在 TINA 二进制资源/CLCF.CAT（目录项/名字可解，模型记录不透明）；161 的别名映射
  已有块内线索（V_N1/V_N2、表达式），可配合符号几何标定继续。

### v0.13 标定更新（task-49）

- 符号 pin 几何标定流水线落地：Q（87/88）标定表 + flags2 朝向解码，BJT 已实际生成
  （1482 survey：error 165 → 152、ok 1305 → 1318；87/88 移出未覆盖口径，75 → 62 文件）。
- 89/161/12/17/85 的标定失败证据（样本数不足/欠定）见 history §13；20/36 样本充足，下一轮直接复用。

### v0.13 VCVS 收口（task-52）

- typeId20（VCVS/E）标定矩形 pin 布局并实际生成：1482 survey error 152 → 115、ok 1318 → 1355，
  含未覆盖真实器件文件 62 → 25；剩余 161/36/89/12/17/85（25 文件）的下一步见 history §14。

### v0.13 161 收口（task-55）

- typeId161（E VALUE/G TABLE）用块内 pin 记录 + 别名/表达式实际生成：13/13 文件 ok；
  1482 survey error 115→102、ok 1355→1368、含未覆盖真实器件文件 25→12。
- 剩余 36/89/12/17/85（12 文件）：属性块无内嵌 pin；下一步=符号库 pin 表解析或差分标定。
