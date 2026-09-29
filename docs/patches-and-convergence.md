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
| 9 | TINA 加密库解密（Frida 截获解密缓冲） | A（构造性完整） | 截获的是 TINA 自己刚解析用的原文缓冲，非重建 | 无（完整性由构造保证） |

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
