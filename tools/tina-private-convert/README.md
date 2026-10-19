# tina-private-convert — TINA 私有模型 → 标准 SPICE 转换原型

把 TINA（DesignSoft）SPICELIB 中**只能由 TINA 引擎执行**的私有模型，离线改写为
标准 PSpice / ngspice 可解析的等效网表。

纯离线 Python（3.9+，无第三方依赖）；不启动 TINA / Frida / 任何 GUI。

## 背景

`spice-crypt` 静态解密后，SPICELIB 里绝大多数库是"标准 PSpice 行为级 ABM 网表"
（A 类，解密即可用）；少数文件含 TINA 引擎专有构造（C 类），无法直接喂给其它引擎：

```spice
Y1 In1+ In1- In2+ In2- Out Gnd  _Comp
.Model _Comp COMP_GR_2INP (RIN={RIN} DELAY={DELAY} VOUTH={VOUTH} ... )
```

`Y` 是 TINA 私有器件，`.MODEL` 类型 `COMP` / `COMP_GR` / `COMP_GR_nINP` / `AMPLI` /
`AMPLI_GR` 只有 TINA 引擎认识。本工具把它们改写成 `E`/`G` 行为源 + `R`/`C` 的等效
`.SUBCKT`；跨库依赖（`COMP2INPAND`、`AMPLIGNDREF` 等，定义在 `TINA_SMPSM.lib`）
可用 `--smpsm` 内联。

## 快速开始

```bash
# 1) 解密 TINA SPICELIB（静态解密，无需 TINA）
npx tsx src/cli/index.ts tina-decrypt all --check --allow-known -o decrypted-tina

# 2) 转换一个 C 类文件（完整可转换情形）
python tools/tina-private-convert/tina_private_convert.py \
    decrypted-tina/TPS61020_AVG.lib --out out/TPS61020_AVG.lib \
    --report out/TPS61020_AVG.report.json

# 3) 同时产出 ngspice 方言（IF→三元、LIMIT→min/max、VSWITCH→SW、X 参数去 PARAMS:）
python tools/tina-private-convert/tina_private_convert.py \
    decrypted-tina/TPS61020_AVG.lib --dialect ngspice \
    --out out/TPS61020_AVG.ngspice.lib --report out/TPS61020_AVG.ngspice.report.json

# 4) B 类跨库依赖：从 TINA_SMPSM.lib 内联
python tools/tina-private-convert/tina_private_convert.py decrypted-tina/TPS61000.lib \
    --smpsm decrypted-tina/TINA_SMPSM.lib --on-unsupported reject-block \
    --out out/TPS61000.lib --report out/TPS61000.report.json

# 5) 自测（合成数据，不依赖厂商文件）
python tools/tina-private-convert/selftest.py
```

## 映射规则

| TINA 私有构造 | 等效输出 | 说明 |
|---|---|---|
| `Y ... _Comp` + `.MODEL _Comp COMP_GR` | `_TPC_COMP_GND`：`RIN` + `E` 比较器（`VOUTH`/`VOUTL`，`VTHRES`） | 输出级轨到轨限幅 |
| `COMP`（5 节点 V+/V-） | `_TPC_COMP`：输出电平由 `V(V+)−VDROPOH` / `V(V−)+VDROPOL` 决定 | 输出以 GND 为参考 |
| `COMP_GR_2/3/4INP` | `_TPC_COMPnINP_GND`：每对输入一个 `E` 比较器，再按 `LOGICFUNC` 组合 | `LOGICFUNC=0` → AND，`1` → OR（依据子电路命名相关性；其它值 fail-closed） |
| `Y ... _Amp` + `AMPLI` / `AMPLI_GR` | `_TPC_AMPLI` / `_TPC_AMPLI_GND`：`GAIN` 线性级 + `FPOLE1` 单极点 + 输出限幅 | `ROUT` 以 `ROUT+1M` 串联电阻实现（避免 0 Ω） |
| `VSWITCH` 模型（PSpice 专有） | ngspice 方言下翻译为 `SW(VT=,VH=,RON=,ROFF=)` | `VT=(VON+VOFF)/2`，`VH=|VON−VOFF|`；参数化 `VON/VOFF` fail-closed |
| 跨库名（9 个 B 类） | `--smpsm TINA_SMPSM.lib` 内联其已转换定义 | 无定义/不可转换 → fail-closed |

**近似项**（都会进入 warnings，绝不静默）：`VHYST` / `DELAY*` / `SLEWRATE*` /
`IOUTMAX*` / `IBIASNOM` / `IOFFSNOM` / `CURRDOUB` / `DCTRANSFER` / `TCOVOFFS` /
`VOUTOFFS` / `FPOLE2`。见 `--report` 输出的 `warnings` 数组。

## Fail-closed 策略

默认 `--on-unsupported reject-file`：只要有一个块不能忠实转换，**不写输出文件**，
退出码 2，report 列出全部拒绝原因。这包括：

- TINA 私有 VCO / `SINE_VCO` / `TRI_VCO` / `SQUARE_VCO` / `CNTN_UDSR`（无等效行为模型）；
- 未知 `LOGICFUNC` 值（>1）；
- 未定义子电路（既不在文件内、也不在 `--smpsm` 提供的 `TINA_SMPSM.lib`）；
- ngspice 方言下 PSpice 数字原语（`U`/`UEFF`）、`POLY()`、`TABLE`、`LOG()`；
- 参数化 `VSWITCH` 阈值。

`--on-unsupported reject-block`：写出可转换的块（退出码 3），并在 report 中列出被拒块；
引用了被拒块的块会级联标记为拒绝，避免产出带悬空引用的"假模型"。

## 方言说明

- `--dialect pspice`（默认）：保留 PSpice ABM 语法（`IF()`、`LIMIT()`、`VSWITCH`、
  `PARAMS:` 关键字），供 PSpice 族（PSpice / LTspice 部分语法）使用。
- `--dialect ngspice`：额外做等价翻译，使输出可被随仓库内置的**控制台版**
  `tools/ngspice/Spice64/bin/ngspice_con.exe -b` 直接仿真：
  `IF()`→三元、`LIMIT()`→与参数顺序无关的 `min/max` 限幅、`VSWITCH`→`SW`、
  `X` 实例参数去掉 `PARAMS:` 关键字。

> **注意：禁止使用 `ngspice.exe`（GUI 版）**，批处理一律用
> `tools/ngspice/Spice64/bin/ngspice_con.exe -b`。

## 目录

```
tools/tina-private-convert/
├── tina_private_convert.py   # 转换器 CLI
├── selftest.py               # 合成数据自测（26 项）
└── README.md
```

## 已知边界

- 只覆盖 `COMP` / `AMPLI` 家族；VCO / 计数器 / 数字原语显式拒绝（不做"猜一个模型"）。
- 比较器的迟滞、延时、压摆率、输出限流没有行为级建模（`warnings` 逐参数列出）。
- `LOGICFUNC` 的 AND/OR 语义来自 TPS61020/25 本地副本的命名相关性
  （`COMP2INPAND`→0、`COMP2INPOR`→1），未由 TINA 文档确认；值 >1 fail-closed。
- PSpice 方言输出未在商业 PSpice 上回归（本机无 PSpice），只做语法级检查；
  ngspice 方言有实际仿真证据（见审计报告）。
- 转换产物来自受版权保护的 TI/DesignSoft 模型文本，**不要提交进仓库**。
