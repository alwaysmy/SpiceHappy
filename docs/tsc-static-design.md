# TSC 纯静态导出：格式与架构

> 目标：运行时零 TINA / Frida，直接解析 `.TSC` 生成 SPICE 网表。
> 本文只记录格式事实、实现架构、边界和验收标准。
>
> 状态、计划、决策记录见 [`tsc-static-plan.md`](tsc-static-plan.md)；
> 历史批跑结果与修复记录见 [`tsc-static-history.md`](tsc-static-history.md)。

## 1. 范围与不变量

- `tina-export` / TINA XML 导出只作为开发期 oracle，不进入生产运行时。
- `tina-run` 保留为维护/兜底工具，不删除。
- 静态导出是一个可验证子集。遇到未覆盖记录必须明确失败，不能生成“能跑但电气含义错误”的网表。
- fail-closed 出口：未支持/不可解码的记录、0 组件（未支持的 TINA 6/7 旧布局）→ 非零退出且不写网表；
  外部模型缺失默认同样拒绝，只有显式 `--allow-missing-models` 才放行（manifest 的 `warnings` 记录缺失项）。
- **已知边界（2026-10-20 独立验证记录）**：未支持器件 **typeId**（例如 TPS2041B 的 `typeId=32 (S10)`）
  当前对**真实器件**是 **fail-closed error**（导出非零退出，绝不静默丢器件）；仅 TINA 仪器/虚拟符号保留 warning + 跳过；历史 v0.9 的“真实器件 warning + 跳过”已按 P0 修复（见 history §11）——这是在不阻断
  "可解析的其余子集" 与 "不得静默删器件" 之间的折中。若后续要求严格 fail-closed，应改为
  "有可解析引脚但 typeId 无映射 → 非零退出"，并同步更新回归测试。
- 分析卡当前由 `--analysis` / `--meas` 追加；TSC 二进制分析属性尚未解码。

## 2. 文件格式

### 2.1 文件头

```
OBSS 1a 01 ...
```

前部是长度前缀的文本记录（标题、版本、日期、版权等），之后是组件/导线/属性记录。

### 2.2 组件记录

常见记录头：

```
u8  tag              // 记录前一个字节；组件 tag = typeId + 1
u8[3] magic          // 02 36 00 / 02 39 00 / 02 42 00 等
u32 x
u16 y
u16 w
i16 h                // 可为负（方向/镜像）
i16 f1
u8  flags
u8  nameLen
u8[nameLen] name     // 含结尾 NUL
u16 flags2
u16 pinCount
u16 reserved         // 旧 TINA 6/7 记录没有该字段
u8  symbolIdLen
u8[symbolIdLen] symbolId
```

- 组件 tag = `typeId + 1`。
- 位置映射：TSC 记录的 `(y, w)` 对应 TINA XML 的 `(x, y)`。
- `x` / `h` / `f1` / `flags` 还包含符号尺寸、方向、镜像等信息，未完全解码。

主要 typeId：

| typeId | 含义 |
|---|---|
| 2 | 地/导线类 |
| 3 | power port |
| 4 | 网络标签 |
| 5 | 电压表/测点 |
| 6 | 电流表/测点 |
| 9 | 电阻 |
| 10 | 电容 |
| 11 | 电感 |
| 13 | 电流源 |
| 14 | 电压源 |
| 15 | 电流源 |
| 16 | 电压发生器（波形源） |
| 23 | 二极管 |
| 33 | 电压测点/标记 |
| 34 | 电流箭头/测点 |
| 57 | 子电路/宏 |
| 58 | 地/电源端口 |
| 67 | 电压源 |

### 2.3 数值与模型字段

组件记录在 `symbolId` 之后是：

```
u8 descLen + desc[descLen] + 固定属性块
```

数值 double 在固定属性块内，偏移由记录版本决定：

| 版本 | value 偏移 |
|---|---|
| `0x36/0x37/0x39` | `+0x34` |
| `0x42` | `+0x36` |

有数值字段的类型：R/C/L、V/I 源、type16 发生器。
type33/34 是测点/标记，不取数值。

模型名字段：

- type57 子电路：属性块 `+0x05` 的长度前缀字符串；
- type23 二极管：属性块中 value 同位置的字符串。

不再使用“扫描附近像数字的 double”或“扫描第一个像模型名的字符串”的启发式。

### 2.4 导线与连接

导线有两种记录：

- 线段包围盒记录：`nameLen=0`，无 `flags2/pinCount`；
- 折线记录：带 symbolId 的 `25B` 变体，以及无 symbolId 的 `01` 变体。

连接重建：

- 折线点做并查集；
- 地符号 → 节点 `0`；
- 标签记录参与网络命名；
- 组件引脚落到导线上合并节点；
- 子电路引脚偏移来自 TSC 的 pin 记录；
- 2 引脚器件的引脚长度/方向仍用候选评分（导线/地接触、同线短路惩罚）。电阻的接地候选权重为 0.5，避免“只接一根线就丢掉地端”。

### 2.5 type16 波形

type16 在 value/DC 字段之后是波形类型字节 + 变体 payload：

| type | 含义 | 处理 |
|---|---|---|
| 2 | PULSE | 高电平/延时 |
| 3 | 六段 PWL | `d1/d2` 两个电平、`d3..d8` 六段时长、`d9` 初始延时 |
| 4 | SIN | 幅度/频率/内部相位；内部相位 `-90°` 对应导出相位 `0°` |
| 5 | 方波 | 幅度/频率/上升沿 |
| 6 | 三角波 | 幅度/频率 |
| 9 | PWL | `u32` 记录数（+14），每条记录 `u8 len` + ASCII 点表 + 4B 尾（+18 起）；点表变体：单记录多对 `"0 0 10u 5 …"`、多记录单对、逗号分隔 `"0,0"`、PSpice 括号 `"(0,0)"`、末尾空记录（len=1/2） |
| 1 | 未映射 | 明确报错 |

type3 的电平序列：初始电平非零时高电平在前两段，否则在后两段。
周期波形（3/5/6）按 `.TRAN` 的 stop 展开成有限 PWL。LTspice/ngspice 不支持 TINA 的
`PWL REPEAT FOREVER` 语法，不能直接照搬 oracle 文本。

### 2.6 模型与分析

- `extractSpiceFromTsc()` 提取内嵌 `.SUBCKT/.MODEL` 文本。
- `model-resolver.ts` 从 `SPICELIB` 按依赖顺序内联缺失子电路。
  X 行末尾可能是参数化实例的 `PARAMS: R=1e9`：模型名必须在 `PARAMS:` 处截断，
  不能把参数键值当模型名（否则 manifest 出现 `modelsMissing: R=1000000000` 之类的假依赖）。

分析属性（2026-10-20 task-24 解码）：TSC 尾部有一组
`u8 tag(0x80..0xbf) | 0xf2 | u16 n | u32 len | payload` 记录，用 20 个 tina-export
oracle 样本拟合出字段（`tsc.ts::readTscAnalysis`）：

| 记录 | 字段 | 含义 | oracle 对账 |
|---|---|---|---|
| `0x82f2` | `+8 double` / `+40 double` / `+0 u16` | AC 起始/终止频率、总点数（TINA 默认 100） | AC 起止 20/20 |
| `0x83f2` | `+14 double` / `+6 double` / `+3 u8` | TRAN 终止时间 / tstart / UIC 标志（1=关，0/2=开）；导出步长 = stop/500；**旧版本布局整体前移 2 字节（stop +12、tstart +4）** | TRAN 全参数 24/24 |`n| `0x8cf2` | `+176 double` | TRAN 最大步长 tmax（1e10 = 未设置） | 同上 |
| `0x81f2` | `+4 double` / `+20 double` | DC 扫描起点/终点（**扫描源与启用标志未解码**） | — |

AC 的 DEC 点数由“总点数 / 十倍频程数”反推（100/5→20、100/6→16、100/4→25、100/8→12，
10 个样例全部吻合）。解码出的 `.TRAN/.AC` 卡默认写入网表；用户 `--analysis` 显式卡优先，
`tsc-export --no-analysis-from-tsc` 可关闭。`.DC` 卡不生成（避免写入未启用的扫描）。

typeId 映射（v0.11，P0 修复后；oracle 监控）：

| typeId | 结论（v0.11） |
|---|---|
| 20 | VCVS(E)：4 引脚/增益已解码；引脚顺序不可靠 → **fail-closed error**（37 文件） |
| 36 | PotMeter：Res/Percent 已定案（6/6 oracle，δ 改写实验验证）；3 引脚顺序未解 → fail-closed error（6 文件） |
| 37 | 带 TINA 内部模型名电容：值 47µ 命中；C_CAP_* 只有惰性 TC → 纯 C + 容值导出（2 文件清零） |
| 64 | 二极管：属性块优先内嵌 `.MODEL`；缺文本回退内置模型卡（model-cards.ts）→ `D_<base>_1` + 内联；30 文件全部生成（TPS61000 逐字对账） |
| 43/44 | 二极管类：属性块型号名 + 内置模型卡（15 型号）→ 实际生成 D 行；含这两种类型的 8+5 文件已 build ok（2 引脚顺序经 oracle 对账） |
| 87/88 | BJT：pin 标定表 `C=(16,-24) B=(-16,0) E=(16,24)`（8 朝向由 `flags2` 解码，XML 对账）；内嵌/内置模型卡 → 生成 Q 行（16 实例 15 一致；12 文件转 ok） |
| 89 | NMOS：TSC 无模型参数文本、4 引脚 D/G/S/S 几何未解 → fail-closed error（3 文件） |
| 161 | E/G 受控源：块内 pin 记录（N1/N2 控制、O(...) 输出）+ 别名/表达式 → E VALUE 或 G TABLE 实际生成（13/13 文件 ok，oracle 4/4 对账） |
| 12 | 变压器/耦合：oracle 展开 L1/L2+K，绕组节点配对未解 → fail-closed error（2 文件） |
| 85 | IC741 宏：模型名 OP-07C 已解，无引脚记录/模型库名不一致 → fail-closed error（1 文件） |
| 17 | CCCS：增益 0.8 已解，缺控制电压源名 → fail-closed error（1 文件） |
| 32/35/46/47/52/59/60/61/81/83/86/96 | TINA 仪器/虚拟测试/开关符号：oracle 网表中不出现 → 跳过 + warning（128 文件） |
## 3. 实现架构

```
src/core/tina/
  tsc-reader.ts      记录扫描、组件/导线/引脚、字段取值
  tsc-netlist.ts     几何连接 → 节点；器件生成；波形展开
  model-resolver.ts  模型依赖内联；AC 源补全
  tsc.ts             .TSC 文本/模型提取
  export.ts          TINA 分析拆分/规范化
  static-decrypt.ts  TINA 加密库静态解密
src/cli/
  tsc-export.ts      纯静态导出入口
  tina-run.ts        TINA 维护/兜底入口
```

`tsc-export` 是正式静态入口。`sim` 的 `{ kind: 'tina-tsc' }` 接入尚未实现，计划见
[`tsc-static-plan.md`](tsc-static-plan.md)。

## 4. 验证与验收

开发期 oracle：

- `tina-export` 生成 TINA 网表；
- TINA XML 导出用于确认坐标、tag、引脚偏移和折线点；只用于学习/对账。

差分比较：

- 忽略节点名/器件名/注释；
- 对器件类型、值、模型做 WL 签名；
- 输出 `MATCH` / `DIFF` / `EMPTY` / `ONE_EMPTY`。

验收要求：

- 拓扑与器件值等价，不要求注释/空行/节点编号完全一致；
- 未支持记录必须非零退出，不能静默生成假源/假值；
- 0 组件输入（TINA 6/7 旧布局）必须非零退出，不能写出空网表
  （`tests/tsc-fail-closed.test.ts`）；
- 外部模型缺失默认非零退出；`--allow-missing-models` 放行时 manifest 必须带 warning；
- 真实样例至少通过 `tests/tsc-reader.test.ts`、`tests/tsc-netlist.test.ts`、
  `tests/tsc-export-cli.test.ts`；
- Divider 的静态导出 → LTspice/ngspice AC → f3dB 全流程作为端到端验收。

## 5. 边界

1. 2 引脚器件的引脚几何仍依赖候选评分，部分符号会选错。
2. 分析属性：`.TRAN`（step/stop/tstart/tmax/UIC）与 `.AC` 已解码；`.DC` 只解出起止值（扫描源/启用标志未解码，不生成卡）；1 例不同 TSC 版本 83f2 布局变体未识别。
3. type1 波形未映射。
4. TINA 6/7 旧记录布局未支持：静态扫描得到 0 组件，`tsc-export` 以
   `no components decoded (legacy TINA 6/7 layout not supported)` 非零退出，不写空网表。
5. 层次图/多页/总线未支持。
6. 晶体管、受控源、数字/混合信号器件未完整覆盖：**真实器件一律 fail-closed error**（不再静默跳过）；typeId64 已映射；43/44/87/88/89/161/12/20/36/85/17 待补引脚几何/模型（可见 88 文件）。仪器符号（12 个 typeId）按 TINA 行为跳过。
7. 比较器当前只解析 R/C/L/V/I/D/X 顶层器件，且不比较 X 引脚顺序；
   对含其他类型或引脚顺序敏感的图，MATCH 不能当作完整等价。
8. 不保证 100% 覆盖；目标是一个可验证子集，未覆盖项明确失败。









