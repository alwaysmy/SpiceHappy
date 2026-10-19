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
