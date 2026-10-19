# TSC 纯静态导出设计稿（v0.1）

> 目标：**运行时零 TINA / Frida**，直接解析 `.TSC` 生成 SPICE 网表。
> 现有 `tina-export`（TINA GUI 自动化）只作为**差分 oracle**，不进入最终运行时。
>
> 状态：逆向/实现中。本稿记录已确认的格式事实、边界和分阶段计划。

## 1. 为什么这不是“再解一个算法”

模型解密是单点算法（Blowfish + key/IV）；`.TSC` 是 **TINA 原理图 GUI 文档**，
不是网表。纯静态导出要重建 TINA 的 schematic compiler：

```
.TSC record stream
  ├─ 组件实例（名称/位置/符号 ID/值/引脚数）
  ├─ 导线/节点/标签（几何连接）
  ├─ 符号引脚表（pin offset / pin number）
  ├─ 内嵌模型文本（.SUBCKT/.MODEL）
  └─ 分析设置（.AC/.TRAN/... 的二进制参数）
        ↓ 重建
  拓扑（netlist connectivity）+ 器件值 + 模型 + 分析
        ↓ 生成
  SPICE 网表（每个分析一份）
```

其中**连接关系不是缓存的网表**，需要从组件引脚坐标 + 导线 + 标签重建；
这是本项目的主要工作量，也是与“模型解密”最大的区别。

## 2. 已确认的格式事实（2026-10-19，TINA 9.3.150）

### 2.1 文件头

```
OBSS 1a 01 ...
```

前部是长度前缀的文本记录（标题、版本、日期、版权等），之后是组件/导线/属性记录。

### 2.2 组件记录（已提取成功）

两个样例中出现两种记录魔法（可能随文件版本变化）：

- `02 36 00`（2007 年的 `Precise Active Voltage Divider.TSC`）
- `02 42 00`（1994 年的 `RTD3.TSC`）

记录字段（经验证，RTD3 + Divider 两个样例可解析）：

```
u8  tag              // 记录前一个字节；组件 tag = typeId + 1
u8[3] magic          // 02 36 00 / 02 42 00
u32 x
u16 y
u16 w
i16 h          // 可为负（方向/镜像）
i16 f1
u8  flags
u8  nameLen
u8[nameLen] name     // 含结尾 NUL
u16 flags2
u16 pinCount
u16 reserved
u8  symbolIdLen
u8[symbolIdLen] symbolId   // T_... 或 08...
```

**tag = typeId + 1**（RTD3 / Divider 两样例、7 种器件全部吻合）。
已确认的 typeId（与 TINA XML 导出对照）：

| typeId | 含义 | 例子 |
|---|---|---|
| 2 | 地/导线类 | ground 符号、wire |
| 4 | 网络标签 | `Vout` |
| 5 | 电压表/测点 | `V-RTD`、`VM1` |
| 6 | 电流表/测点 | `I-RTD` |
| 9 | 电阻 | `Rbias` |
| 10 | 电容 | `C1` |
| 57 | 子电路/宏 | `U1` |
| 67 | 电压源 | `V2`、`VT`、`Vref`、`V1` |

**位置映射（重要）**：TSC 记录里的 `(y, w)` = TINA XML 的 `(x, y)`。
例如 TSC `V2`：y=456, w=280 → XML `position="456,280"`。
`x` / `h` / `f1` / flags 还需要继续解码（疑似符号尺寸/方向/镜像）。

已从 RTD3 提取到：

```
VM1      pins=2  symbol=T_0E0D1BA...
VT       pins=2  symbol=T_0F797EC...
I-RTD    pins=2  symbol=T_0F79730...
V-RTD    pins=2  symbol=T_0F79906...
V2       pins=2  symbol=T_0F79D10...
Rbias    pins=2  symbol=T_0F79DCC...
U1       pins=6  symbol=T_0F7955A...
```

与 TINA 导出的顶层网表对照：

```
V2 6 0 5
VINegRTD 5 0 ; AmperMeter
VT 1 0 25
XU1 1 0 2 3 4 5 RTD3_0
Rbias 6 4 1K
```

组件名称/引脚数能对上；`VM1 → VINegRTD` 这类重命名需要符号类型映射。

### 2.3 导线记录

导线与组件共用记录头，但 `nameLen=0`、无 `flags2/pinCount`，字段为：

```
u32 x
u16 y
u16 w
i16 h
i16 f1
u8  flags
u8  nameLen=0
u8  symbolIdLen
u8[symbolIdLen] symbolId
```

RTD3 提取到 4 条：

```
y=136  x 91..387
y=184  x 91..371
y=328  x 91..411
y=456  x 91..411
```

这些是**线段包围盒**（水平线 h=0）；连接关系还需与组件引脚坐标求交。

### 2.4 符号引脚表 / 标签

- 子电路实例（U1）在记录后有一组 **pin 记录**：pin 名称（`4,5,6,7,1,2`）
  与图形/坐标字段；顺序与 `.SUBCKT RTD3_0 4 5 6 7 1 2` 一致。
- 子电路符号还有 `VT+ / VT- / Mon+ / Mon- / RTD+ / RTD-` 等标签记录。
- 2 引脚器件（V/R/C）的引脚偏移目前没有独立文本，可能来自符号库/固定
  symbol 表；需要从多个样例反推或从 TINA 符号定义中提取。

### 2.5 分析设置

TINA 导出（命令 0x19）会带出分析卡。RTD3 样例：

```
.AC DEC 20 10 1MEG
.TRAN 2N 1U
```

文件中有对应的二进制属性记录（双精度参数 + 类型字节），需要继续解码
`AC/TRAN/DC/NOISE/OP/TF/PZ` 的参数顺序。**不要把“TSC 不存分析”当成前提**：
至少导出结果里有，且可做 oracle 对照。

### 2.6 内嵌模型文本

`tina-extract` 已能静态提取 `.SUBCKT/.MODEL` 文本；这部分可直接复用。
它不等于完整电路网表，但能提供模型/子电路定义。

## 3. 目标架构

```
src/core/tina/tsc/
  reader.ts      记录流/字段读取（容错、版本差异）
  components.ts  组件实例（名称/值/符号/引脚数）
  wires.ts       导线/标签
  symbols.ts     符号 ID → 器件类型/引脚偏移（可复现表）
  netlist.ts     几何连接 → 节点；标签命名
  analyses.ts    分析设置 → 原始分析卡
  emit.ts        SPICE 网表生成（复用 export.ts 的拆分/规范化）
  verify.ts      差分对照（oracle）
```

运行时入口（最终）：

```bash
spicehappy sim circuit.tsc ...
```

`sim` 内部调用纯静态 `tscToNetlist()`；**不调用 TINA**。

## 4. 差分 oracle

保留 `tina-export` 仅用于开发期：

```bash
spicehappy tina-export circuit.tsc -o oracle/
```

另外，TINA 的 **XML 导出**（`--export-cmd 0x1C`）是更细的 oracle：
包含 `<component position/orientation/typeid/id>`、`<pin position/text>`、
`<wire points>`。它已经用于确认：

- TSC `(y,w)` 就是 XML `position(x,y)`；
- `tag = typeId + 1`；
- 子电路引脚偏移（RTD3 U1：`(-48,-16),(-48,8),(-16,40),(16,40),(48,-16),(48,8)`）；
- 导线折线点（TSC 只存包围盒，XML 存完整 points）。

XML 只在开发期用于学习/对账，不进入运行时。

### 4.1 回归流程（已落地）

1. **静态导出**：`spicehappy tsc-export <file.tsc> -o outdir`
   （纯静态，不调用 TINA；可 `--analysis/--meas` 追加原始卡）
2. **oracle**：`spicehappy tina-export <file.tsc> -o oracle`
   （仅开发期；TINA GUI + XML/网表导出）
3. **拓扑/值差分**：`npx tsx tests/probes/tsc-diff.ts <static.cir> <oracle.cir>`
   - 忽略节点名/器件名/注释
   - 对器件类型+值+模型做颜色细化（WL）签名
   - 输出 `MATCH` 或 `DIFF`
4. **golden 回归测试**：`tests/tsc-reader.test.ts` / `tests/tsc-netlist.test.ts`
   / `tests/tsc-export-cli.test.ts`（真实 TSC 存在时跑，否则 skip）
5. **仿真验收（可选）**：静态网表喂 LTspice/ngspice，和 oracle 测量值对比；
   目前受模型库内联/AC 源语义影响，尚未作为门禁。

当前差分结果：

- `Precise Active Voltage Divider`：**MATCH**（4 器件，拓扑+值）
- `All-Pass Filter 455kHz`：**MATCH**（9 器件）
- `RTD3`：DIFF（meter VM1 的网名/方向；核心 V/R/C/U1 已对账）

### 4.3 全流程验证（2026-10-19）

`Precise Active Voltage Divider` 已跑通：

```text
tsc-export（纯静态）
  → 自动内联 A3_132E（从 SPICELIB）
  → AC 分析自动补 AC 1
  → LTspice / ngspice
  → 测量 Vout 的 f3dB
```

结果：

- LTspice：`V(vout) = -6.02 dB @ 10 Hz`，`f3dB = 465903 Hz`
- ngspice：`V(vout) = -6.02 dB @ 10 Hz`，`f3dB = 465904 Hz`
- 两求解器 f3dB 相对差 < 0.01%

回归测试：`tests/tsc-full-flow.test.ts`（本机求解器不可用时 skip）。
`tina-run` 保留，作为维护/兜底工具，不删除；生产导出走 `tsc-export`。

### 4.2 全盘 inventory 与批量抽样（2026-10-19，初版；修正见 4.3）

本机共找到 **1494 个 .TSC**（TINA 安装 1482 + WorkDesigns 12）。

- 纯静态 inventory：**1494/1494 无异常**，1482 个能扫出组件；
  组件类型分布（top）：R 6848、C 3986、power port 3041、subckt 2446、
  V source 2262、label 1556、voltage generator 1441、L 433。
- 仅含“已支持类型”的文件：**389 个**（第一批）。
- 389 个 oracle 批跑已补完，按“非空 + 拓扑签名”重新判定：
  - **MATCH 5**
  - DIFF 282
  - ONE_EMPTY 97（静态/ oracle 一侧 0 器件）
  - EMPTY 2（两侧都 0，不算 MATCH）
  - ERROR 3（初版；重试后 2 个可导出，`LPF Type Comparison` 仍失败且疑似空图）
- 其中 ONE_EMPTY：
  - 88 个是 **oracle 导出的网表只有 .LIB/.AC 等，没有顶层器件**
    （层级图/导出不完整，属于 oracle 侧问题，不是静态解析器可修）；
  - 9 个是静态侧 0 器件：8 个 TINA 6.02 + 1 个 TINA 7.0.15 旧记录布局（见 4.3）。
- 严格字段解析后重建，真 MATCH 6 个（AC/拓扑口径）：
  `All-Pass Filter 455kHz`、`Precise Active Voltage Divider`、
  `TLV431_AC`、`TLV431_TRANS`、`TLVH431_AC`、`TLVH431_TRANS`。
- 修复 C1 后，Divider 从 DIFF → MATCH；修复通用 record magic 后，
  DAC8831/All-Pass 等之前 0 组件的文件也能解析。
- 注意：早期脚本把“两侧都 0 器件”误判成 MATCH；已修为 `EMPTY`，
  `tsc-diff` 也会显式报 `EMPTY`/`ONE_EMPTY`。

批量工具：

```bash
npx tsx tests/probes/tsc-inventory-all.ts <list.txt> <out.json>
npx tsx tests/probes/tsc-batch-regress.ts <list.txt> <workdir> [--limit N]
```

`tsc-batch-regress` 可断点续跑（`results.jsonl`），oracle 已存在时直接复用。

### 4.3 严格字段解析与失败策略（2026-10-19 核对后）

**不再使用 `scanValue()` 扫描“像数字的 double”。** 组件数值按记录版本的固定字段读取：

- 版本 `0x36/0x37/0x39`：`symbolId` 后有 `u8 descLen + desc`，value 在属性块 `+0x34`；
- 版本 `0x42`：value 在 `+0x36`（属性块多 2B 字段）。

已与 TINA oracle 对账：REF3312 的 `3 / 1u / 100n / 250`、Divider 的 `5 / 1n / 2.048`、
TLV431 的 `1k / 10k`、TPS40007 的 `C7=1.5n` 都按字段直接读出。

type16 的波形是“类型 + 变体 payload”，不是猜：

- `type=4` SIN（幅度/频率/内部相位；内部相位 `-90°` 对应导出相位 `0°`）；
- `type=2` PULSE（高电平/延时）；
- `type=9` PWL（`u32` 点数 + 长度前缀 ASCII `"time value"` 点表）；
- `type=5` 方波（幅度/频率/上升沿）和 `type=6` 三角波（幅度/频率）
  按 `.TRAN` 的 stop 展开成有限 PWL（LTspice/ngspice 不支持 TINA 的
  `REPEAT FOREVER` 语法）；
- `type=3` 六段 PWL：`d1/d2` 两个电平、`d3..d8` 六段时长、`d9` 初始延时；
  47 个 oracle 样例验证了电平序列；`type=1` 的 payload 尚未映射，进入 `errors`。

同时修正了两个会静默出错的地方：

- type33 是电压测点/标签，不再当电压源；type34 是电流箭头，输出 0V 测点而不是电流源；
- type16 的 `_DC` 源写 `AC 0`，否则 `ensureAcSources()` 会给主源和 DC 源同时加 AC 1，AC 分析双源激励。

重复 designator 生成 `_2/_3`，不再让同名器件互相覆盖 `pinMap`。
电阻引脚的接地候选权重从 0 改为 0.5：REF3312 的 R1 之前一端悬空，
现在正确落到地；REF3312/3318/3320/3325/3330/3333 等从 DIFF 变 MATCH。
未映射波形/缺失数值字段现在由 `tsc-export` 拒绝输出，而不是生成 DC 假源。

模型名也改为固定字段：type57 子电路在属性块 `+0x05`，type23 二极管在 value
同位置（长度前缀字符串）；缺字段直接报错。

仍待完成：type1 波形；引脚几何；TINA 6/7 旧布局。

对每个样例比较：

1. 组件集合（名称/类型/值/引脚数）
2. 顶层节点连接（忽略节点编号重命名，用同构匹配）
3. 内嵌模型文本（逐字节或 hash）
4. 分析卡（类型/参数）
5. 最终网表在 LTspice/ngspice 上的测量值（可选）

验收不要求注释/空行/节点编号完全一致；要求**拓扑与器件值等价**。

## 5. 分阶段

### P0 语料与 oracle

- 选 5 个样例：分压、运放、RC/滤波、开关电源小图、含子电路图。
- 用 `tina-export` 生成 oracle；记录组件/网表/分析。
- 目标：解析器对每个样例输出稳定的 inventory JSON。

### P1 记录与组件

- 完成 record reader（两种魔法、负坐标、版本差异）。
- 提取组件名称/引脚数/符号 ID/值（double 扫描 + 类型关联）。
- 与 oracle 组件集合对账。

### P2 连接关系

- 解析符号引脚偏移（先支持 R/C/L/V/I/地/受控源/子电路）。
- 导线端点/交叉点/标签 → 并查集生成节点。
- 子电路 pin 表 → 端口顺序。
- 与 oracle 网表做图同构对账。

### P3 分析与模型

- 解码分析属性记录 → `.AC/.TRAN/.DC/...`。
- 复用 `tina-extract` 的模型文本；补 `.LIB`/模型引用。
- 生成网表，套用现有 `splitTinaAnalyses()`。

### P4 接入 sim

- `CircuitSource` 增加 `{ kind: 'tina-tsc'; path }`。
- 纯静态优先；TINA 路径仅作为开发期 oracle，不进入生产。
- 失败时明确报“未支持的符号/记录”，不静默生成错网表。

## 6. 风险与边界

1. **符号引脚表**：不同符号/版本可能不同；需要有限集合 + 明确 unsupported。
2. **层次图/多页**：先不做；检测到就报错。
3. **数字/混合信号**：TINA 数字器件与 PSpice 数字 IO 语义不同；后置。
4. **标签/总线/网络名**：标签是文本记录，需几何关联；总线后置。
5. **值/参数**：double 扫描可能误关联；需按记录边界和类型校验。
6. **分析设置**：二进制属性记录未完全解码；oracle 可先验证已有导出。
7. **不能保证 100% 覆盖**：目标是一个可验证的子集，遇到不支持项明确失败。

## 7. 当前进度（2026-10-19）

已落地：

- `src/core/tina/tsc-reader.ts`
  - 组件记录（两种 magic、tag=typeId+1）
  - 真正导线折线（两种记录变体：带 25B symbolId / 无 symbolId）
  - 子电路 pin 记录（text + 相对偏移）
  - TSC 文本记录严格解码（5×NUL + len + text），修复了长度字节污染
- `src/core/tina/tsc-netlist.ts`（原型）
  - 组件位置 `(TSC y, TSC w)`
  - 2 引脚器件方向候选（按导线/地接触评分 + 同线短路惩罚）
  - 导线并查集 → 节点；地=0；标签命名
  - 器件：V/R/C/子电路；meter 只在 flags2!=0 时输出 0V 源
  - 值扫描（V/R/C）；子电路模型名；只拼接 `.SUBCKT..ENDS`
- 回归：
  - RTD3：`VT 25`、`V2 5`、`Rbias 1000`、`XU1 ... RTD3`；
    VT/U1 pin4、U1 pin5=0、V2/Rbias、Rbias/U1 pin1 拓扑对账通过
  - Divider：`Vref 2.048`、`V1 5`、`XU1 ... INA132E`；
    Vref/U1 pin1、V1/U1 pin3、Vout 对账通过

修复记录：

- **C1 归属已修**：电容符号长度是 56（不是 64）；orientation 270 后
  C1 接到 `368,288`（V1/U1 pin3）与地，输出 `C1 0 n1`，与 TINA `C1 0 3` 一致。
- 纯静态 CLI 已落地：`spicehappy tsc-export <file.tsc> -o <dir>`，
  可 `--analysis` / `--meas` 追加原始卡，按分析拆分；不调用 TINA/Frida。
- Divider 静态网表现在与 TINA oracle 的节点拓扑一致（仅节点名不同）。
- RTD3 核心 V/R/C/U1 拓扑一致；meter（VM1）方向/网名仍不一致。

已知未闭环：

1. **meter/测点方向**：VM1 等 0V 测点的两脚仍可能和 TINA 不一致。
2. **分析设置**：尚未从 TSC 二进制属性解码；当前用 `--analysis` 外部卡。
3. **模型库依赖**：已实现 `SPICELIB` 依赖内联（Divider 的 A3_132E 已验证）；
   仍需覆盖更多库/缺失模型。
4. **器件/波形覆盖**：V/R/C/L/I/D、子电路、type16 SIN/PULSE/PWL(type9)、
   type3 六段 PWL、type5 方波、type6 三角波已做；type1 波形、
   部分 symbol 几何/晶体管/受控源/数字器件未做。
5. **层次图/多页/总线/旧版 TINA 6/7 布局**：未做。

下一步：type1 波形字段表、引脚几何，然后重跑 oracle 批跑。
