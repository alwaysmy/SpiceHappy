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
- 全量 1482 个 TSC 静态构建（统一补 `.TRAN 1U 1M`）：PWL(type9) 多对打包修复前
  build error **319** / ok 1151；修复后 error **206** / ok **1264**（PWL 类 117→0）
- 0 组件旧布局与缺外部模型已 fail-closed（非零退出；`--allow-missing-models` 显式放行）
- Divider 全流程：LTspice f3dB 465903 Hz，ngspice 465904 Hz，相对差 <0.01%

已知边界：

- type1 波形未映射
- 未支持器件 **typeId** 目前 warning + 跳过（导出仍 exit 0；如 TPS2041B `typeId=32 (S10)`），
  不是非零退出；严格 fail-closed 需改为"有引脚但 typeId 无映射 → 拒绝"，见 `tsc-static-design.md` §1
- 2 引脚器件引脚几何仍有候选评分误判
- 分析属性未解码，缺省无分析卡（周期波形依赖外部 `--analysis` 的 stop 展开）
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
| P3 分析与模型 | 🚧 | 模型内联完成；波形 type1、分析属性未完成 |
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

## 5. 开放问题

1. **type1 波形**：4 个样例，payload 未映射。
2. **2 引脚符号几何**：不同符号的长度/方向不同，当前候选评分会选错。
3. **比较器**：需要补 E/M/Q/S/F/H/U/K 等顶层器件；X 需要比较引脚顺序。
4. **分析属性**：需要从二进制记录解码 `.AC/.TRAN/.DC/...`。
5. **TINA 6/7 旧布局**：本机 EXAMPLES 有 12 个 0 组件文件，主要是旧记录格式；
   导出已 fail-closed 拒绝，解码旧记录格式仍是开放项。
6. **1251 个类型白名单文件**：尚未全部跑 oracle，现有 16 MATCH 只基于 389 个缓存 oracle。
7. **层次图/多页/总线/数字器件**：未支持。

## 6. 下一步

1. type1 波形字段表。
2. 2 引脚符号几何：从符号定义或更多 oracle 反推固定引脚表。
3. 比较器补器件类型与 X 引脚顺序。
4. 解码分析属性。
5. 支持 TINA 6/7 旧布局。
6. 重跑 1251 个文件的 oracle 批跑，更新 MATCH/DIFF 基线。
