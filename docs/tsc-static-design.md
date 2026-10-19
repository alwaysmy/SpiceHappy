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

## 7. 当前进度

- 已确认组件记录/导线记录字段，并能在 RTD3、Divider 两个样例上提取
  组件名称、引脚数、符号 ID、导线包围盒。
- 已确认 TINA 导出包含分析卡；`tina-export` 已能作为 oracle。
- 下一步：把 scratch 扫描器固化为 `tsc/reader.ts` + inventory probe，
  再补 5 个样例的组件对账；连接关系（P2）在组件对账稳定后开始。
