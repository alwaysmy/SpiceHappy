# 补丁账本（Patch Ledger）

> SpiceHappy 解密/兼容流水线对模型文件所做的**每一处修改**的来源、性质与风险声明。
> 原则：确定性修复必须注明机制与证据；启发式补丁必须标注"猜测"并给溯源计划。

## 修改分类定义

- **A 类 · 确定性修复**：修复解密/导出的机械性损伤，规则可机械验证，不改电气语义
- **B 类 · 语义等价转换**：方言翻译，语义一一对应，有转换规则依据
- **C 类 · 启发式补丁**：为通过解析而引入的**推测内容**，参数未经源头验证 —— 使用时须知
- **D 类 · 结构性去重**：跨库同名冲突消解，机制确定但保留哪份是决策

## 当前补丁清单

| # | 补丁 | 类 | 机制/证据 | 风险 |
|---|---|---|---|---|
| 1 | 顶层 `SUBCKT` → `.SUBCKT`（补点号） | A | TINA 宏风格与标准 SPICE 的写法差异；正则仅匹配行首裸 `SUBCKT ` | 无 |
| 2 | `.SUBCKT` 续行（`+` 引脚表）合并为单行 | A | ngspice 不接续 .SUBCKT 引脚表；合并后引脚数与 .TLD 索引核对（TPS61376: 13、DAC8820: 29 均验证） | 无 |
| 3 | 注释化 `------`/`======` 分隔装饰行 | A | 顶层装饰行不是合法 SPICE 语句（LTspice 报"Expected device instantiation"）；加 `*` 不改语义 | 无 |
| 4 | `.MODEL` 参数续行合并（丢失 `+` 号的换行） | A | spice-crypt 解密丢失续行标记（上游 v3.0.2 "Fix PSpice overflow-block line reconstruction" 同类 bug 的残留）；触发规则：`.MODEL` 行后紧跟 `(` 或已知参数键（VTO/KP/W=/L=/IS= 等）；已在 generic_blocks 修 4 处、Mbreakp 1 处，修复后 LTspice 解析通过 | 低：规则白名单式，未覆盖的参数键会漏（表现为解析错误，可发现可修） |
| 5 | 跨库同名 `.subckt` 去重（generic_blocks 让位主库，**大小写敏感**匹配） | D | duplicate 定义 LTspice 直接报 ill-formed 必须消解；优先保留主库（型号专用定义优先于通用块） | 中：若两版同名块电气不同（如 one_shot T=40 vs ONE_SHOT T=100 大小写不同则共存不冲突），保留哪份影响行为。已发生案例：误删主库 `one_shot` 导致 X_U882 未定义 → 教训改为大小写敏感匹配 |
| 6 | PSpice `IF(cond,a,b)` → ngspice 三元 `(cond) ? a : b` | B | 语义等价转换（条件求值）；平衡括号扫描 + 嵌套递归 + 容忍 `IF (` 空格 | 无（转换语义严格等价） |
| 7 | **补 `.model Dbreak D(IS=10f RS=0.1 CJO=100f)`** | ~~C~~ → **A（已溯源）** | 初版是猜测（通用默认二极管）。**已溯源**：TI 官方 zip 内 `TPS61376_TRANS-PSpiceFiles/SCHEMATIC1/Test/Test.out`（PSpice 编译输出）打印了真实模型卡：`IS=10f RS=.1 CJO=100f`，其余参数取默认。已替换为溯源参数 | 低：参数来自 TI 自己的编译输出；但 Test.out 只打印了这 3 个参数，若原模型还有非默认参数未打印则不可知（PSpice 打印惯例是全量非默认参数，风险很小） |
| 8 | `.model Mbreakp PMOS(VTO=-0.7 KP=10 W=450n L=10n LAMBDA=0.12)` | ~~C~~ → **A（已溯源）** | 非猜测：该定义**本就存在于解密产物** generic_blocks.lib，只是续行断裂（属 #4 同类损伤），修复规则合并后自然恢复 | 无 |
| 9 | TINA 加密库解密（纯静态 Blowfish-CBC + CFB8 尾） | A（算法等价） | 2026-10-17 逆向确认 key/IV；2026-10-19 CFB8 尾修正后 DAC882X 与地面真值 11626/11626 逐字节一致 | 无（标准算法，逐字节对账） |
| 10 | spice-crypt `_split_block` 行末判定补全（**工具修复**，非模型文件补丁） | A | 见 [spice-crypt-issues.md](spice-crypt-issues.md) SC-1/SC-3；依据规范 §2.2–§2.4 对字节 62–63 与 f=63/64 内容行的定义；全量重解 1,882 件（原 1,884 件中 2 件原件已移走）：161 修复 / 1,721 逐字节不变 / 无内容级收缩（non-whitespace 一致）；f=63/64 丢字节（92 文件 / 267 B）一并修复；重拆后 0 dangling、380/380 通过 | 低：13 个未归类填充块（<0.002%）与 f=62 行尾空格歧义；全量重解为同一实现自证，非地面真值 |

## 明确不做的"补丁"

- **不修改解密产物的模型参数/拓扑**（#7 这类引入缺失定义除外，且必须溯源）
- **不用通用模型顶替型号专用定义**（除非确认同名同义）

## 启发式补丁的转正流程

C 类补丁的溯源路径：TI 官方 zip 内的 `*-PSpiceFiles/SCHEMATIC1/Test/Test.out`
（PSpice 编译输出，打印全部非默认模型参数）→ 按打印值替换 → 升级为 A 类。
dbreak 是第一个完成此流程的案例。

# 仿真收敛技巧手册（Convergence Playbook）

> 实测来源：TPS61376（691 节点开关电源行为模型）、TPS62130、四款 GWL 运放/缓冲器。

## 技巧表（按启用顺序）

| 技巧 | 语法 | 适用场景 | 实测证据 |
|---|---|---|---|
| PSpice 兼容模式 | ngspice: `.spiceinit` 写 `set ngbehavior=ps` | 喂 PSpice 方言模型（TI 全系） | 必开，否则 TABLE/PARAMS 全错 |
| 跳过 DC 工作点 | LTspice: `.tran ... uic`；ngspice: `.tran ... uic` | 开关电源模型 `.op` 阶段 gmin/source stepping 全失败时（TPS61376 实测 Gmin failed → 卡死数分钟） | uic 后瞬态直接推进，零奇异 |
| 关 gmin 步进 | `.options gminsteps=0` | gmin stepping 白白耗时（反正会失败） | 配合 uic 使用 |
| 源步进兜底 | ngspice: `.options srcsteps=10` | OP 阶段必要时（保留默认即可，日志确认走了 source stepping） | TPS61376 日志确认 |
| 大仿真用 ASCII raw | LTspice `-ascii` | LTspice 二进制 raw 可变长记录（f32→f64 自动升级）固定 stride 读必错位 | 14GB raw 事故的教训 |
| OPA892 类失补偿模型 | `.options gminsteps=0`（OP 阶段 gmin 失败后 source stepping 成功，但输出需正确供电） | 失补偿高速运放 | 实测 |

## 已知难例与解法

1. **TPS61376 `.op`**：Gmin 失败 → source stepping 成功但极慢 → **改用 `.tran + uic`**（300µs 瞬态正常推进）
2. **TPS62130 最小测试电路软启动不动**：手搭外围配置不足（SS_TR/DEF/FSW 引脚配置），非模型问题；用 TINA 自带参考设计的外围参数
3. **TPS62130 在 ngspice 瞬态极慢**：LTspice 同模型 611s 完成 → 后端选型依据
4. **开关电源模型不要用 `.op` 验证**：直接 `.tran` 看软启动/稳态

## 求解器分工（实测结论）

- **LTspice = 主力**：PSpice 方言原生、收敛最强、速度最快（同模型 611s vs ngspice 跑不完）
- **ngspice = 交叉验证**：`ngbehavior=ps`；两引擎失败集合不重叠，专抓"收敛但结果错"
- **QSPICE = 备选**：未深度验证（.qraw 解析已就绪）

## TPS61376 验证状态（2026-09-29，未完结）

- 解密 ✓、LTspice 解析 ✓（0 错误）、瞬态推进 ✓（9796 点 / 560s 墙钟 = 仅 50µs 电路时间，模型含数字门计算极慢）
- **调节验证未完成**：最小测试电路 ILIM 接 0 疑似关闭过流保护 → 电感电流失控（VOUT 冲到 601V——boost 失控的物理行为，模型在"正确地"响应错误的外围）
- **后续**：按 TINA 参考设计（TSC 可用 tina-extract 提取外围参数）搭数据表典型应用电路 + 后台长算力 .tran（预计 10ms 电路时间需数小时）→ 验证 VOUT=5V 闭环
- 溯源成果：dbreak 真实参数（IS=10f RS=.1 CJO=100f）来自官方 zip 内 Test.out 模型卡

## 补丁审计与 LTspice 手册遗漏项（2026-09-29 补）

### 剩余 C 类（启发式）补丁清点

| 补丁 | 状态 |
|---|---|
| VF_F1 感流源串 1mΩ（TPS61376） | **C 类**：阻值启发式选择（电气论证：感流支路 1mΩ vs 电路 kΩ 级，可忽略），已入账 |
| 其余 | **A/B/D 类，无 C 类残留**；TPS61376 修复后 LTspice 解析 0 错误（0 undefined 残留） |

### LTspice 手册遗漏项（通读 LTspiceHelp 后发现，均已实测验证）

1. **`.options plotwinsize=0`**（compression.htm + options）——**raw 解析问题的真正根因**：
   LTspice 默认做**有损压缩**（300 点窗口），这才是二进制 raw 固定 stride 读失败的主因
   （此前误判为"f32→f64 变长"）。设 0 后二进制 raw 可被 SpiceHappy 解析器直接读，
   **取代 -ascii 方案**（体积小 ~40 倍、无 ASCII 解析开销）。
   实测：BUF634A AC 141 点固定 stride 解析成功，BW 84.2MHz 与 ASCII 版一致。
   **已批量应用到全部四模型网表**。注意：压缩设置每次调用后重置，须写进网表。
2. **`.meas` 无头可用**（measure.htm）：批量模式结果直接写 .log。
   实测：`out_max/out_min/out_avg/t_out1`（tran）与 `gbw AT`/`gain_1k AT`（ac）全部出值
   （BUF634A: GBW 73.4MHz@100pF、增益 -0.0007dB@1kHz）。
   注意：AC 测量表达式无 `vdb()`，用 `v(out)`（complex，meascplxfmt 控制格式）。
   **管道意义**：测量层可以生成 .meas 语句 → 解析 .log 拿结果 → 免去大 raw 传输；
   SpiceHappy 测量层保留作为跨求解器统一接口（ngspice .meas 语法不同）。
3. **`.options allow_ambiguous_models=true`**——重复 .subckt 从错误降级为警告。
   实测：未去重的原始解密库在该选项下通过解析（仅剩续行修复必须）。
   **保留去重补丁为默认**（哪份定义生效未文档化，语义不确定性）；
   此选项作为去重出问题时的备选。
4. 其他有价值项：`.options solver=alt`（备选求解器，精度 +3 量级）、
   `.options cshunt/gshunt/rseries 类比 ngspice RSHUNT`、`.options debugtran`
   （收敛难度评分写入 log）、`.keepnode`、`.SAVESTATE/.LOADSTATE`（断点续算）、
   `-FastAccess`/`-netlist`/`-PCBnetlist` 命令行、`.FRA` 时域频响、
   `.MEASURE ... meascplxfmt`、`allow_ambiguous_models`。

### 修正记录

- architecture.md 早前"raw 可变长（f32→f64 自动升级）"的判断**不完整**——
  主因是 plotwinsize 有损压缩；变长 f64 升级也存在但非主要障碍。

## HSPICE 兼容性评估

**结论：不值得为 HSPICE 专门做 LTspice 兼容层；HSPICE-only 模型路由给 ngspice。**

依据：
- TI 只有少量器件 HSPICE-only（多数同时提供 PSpice/TINA 版）；其他厂商同类
- HSPICE 方言差异点：`.lib 'file' corner` 角度选择（tt/ss/ff）、`$` 行内注释、
  AGAUSS/GOOGLE 蒙特卡洛分布、.ALTER、.PROT/.UNPROT、LAPLACE 表达
- LTspice 对上述多数不支持（无角度选择语义）；**ngspice 原生支持 .lib 角度选择**
  和多数 HSPICE 构造
- 策略：兼容层加 HSPICE 方言探测器（发现 .LIB corner 语法/AGAUSS/.ALTER →
  标记 hspice 方言）→ 路由 ngspice；`.lib 'file' corner` **原样保留**（不生成包装）并在 warning
  提示库内需要对应 corner 段。早期计划里的"自动生成角选择包装（默认 tt）"**未实现**——
  `makeNgspiceCornerWrapper()` 目前没有调用者（见 `docs/hspice-coverage.md` §3.1）。

### 实现记录（2026-10-20，`sim -s hspice`）

- 入口：`sim`/HTTP/MCP 的 `solvers` 接受 `hspice` 伪 id；编排在 `core/sim/execute.ts::simulate()`。
- 预处理：`.OPTION`→`.OPTIONS`、剔除 `.PROBE`/`.WIDTH`、整行 `$`→`*`；`.lib 'file' corner` 保留并提示
  ngspice 需要库里有同名 `.lib <corner>` 段。
- **fail-closed**：`.ALTER`（ngspice 实测 "unimplemented dot command"）、`.PROT/.UNPROT`（保护段无法展开）、
  `.TRAN ... SWEEP`（无等价语义）；未检测到 HSPICE 方言却请求 hspice 也直接失败，不静默换后端。
- 结果标注：`run.solver='ngspice'` + `run.routedFrom='hspice'`；路由 warning 进顶层/run warnings。
- 实测：ngspice-46 对含 `.option`/`.probe`/`$` 的 HSPICE 风格网表自动选 "Compatibility modes selected: hs"，
  最小 RC 网表 + `.meas` 经路由正常出波形/测量（`tests/sim-hspice-route.test.ts` 9 项 +
  `tests/hspice-detect.test.ts` 4 项，共 13 项；其中 2 个真实 ngspice e2e）。
- **范围与限制**：该路由是"**HSPICE 方言 → ngspice 单引擎**"的映射，不是模型混合仿真；
  模型/`.include`/`.lib` 原样交给 ngspice。检测只认 6 类信号；`.FUNC`/`.MACRO`/`.STEP` 等
  未拦截项可能被 ngspice 静默忽略（`.FUNC` 未求值、`.MACRO` 未展开但 run 仍可能 `ok`）。
  完整矩阵（44 合成样例 + 15 探针）、模型 LEVEL 实测与限制见
  [`hspice-coverage.md`](hspice-coverage.md)。
