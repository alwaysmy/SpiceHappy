# 复核报告：spicehappy-universal-wasm-mc-v2.patch

- **日期**：2026-12-06
- **Patch**：`C:\Users\AlwaysTS\Downloads\spicehappy-universal-wasm-mc-v2.patch`
- **SHA256**：`ba19e8a948ba5c3687caf6d330f6e2c05c59914fea886d2017edff9182ec8d51`
- **规模**：13946 行，34 个文件，相对 `master` +6771 / −2461
- **分支**：`review/universal-wasm-mc-v2`
- **Base**：patch 原生基于 v3 的 `6b33367`；已用三方合并应用到 `master` @ `452a699`（文档类冲突因 master 已含同样修复而自动一致）
- **master**：**未合入、未改动**

## 结论：不能合入

架构重构质量不错，`npm run check` 与默认基准全绿，但存在 **1 个实质数值 bug** 和 **5 个验证/元数据缺陷**。其中耦合电感 K 的错误结果比 fail-closed 更危险——它会静默给出错误答案。

---

## P0 阻断问题

### P0-1 耦合电感 K 的互感计算错误（静默错误答案）

最小复现（`k=0.5`，`L1=L2=10mH`，1:1 变压器，1Hz 处 ωL≪1kΩ 负载）：

```spice
V1 in 0 AC 1
L1 in 0 10m
L2 out 0 10m
K1 L1 L2 0.5
R2 out 0 1k
.ac dec 1 1 10
.end
```

| solver | `v(out)` 增益 | 线性值 | 期望 |
|---|---|---|---|
| ngspice-46 | -6.0206 dB | **0.5000** | 0.5 ✅ |
| native | -10.8814 dB | **0.2857** | 0.5 ❌ |

- `k=1.0` 时 native 与 ngspice 都给 1.0000（正确）
- `k=0.5` 时 native 给 0.2857 ≈ 2/7，疑似互感 `M` 用了 `L1+M` 之类的错误组合，而非 `M = k·√(L1·L2)`
- 更早的 `k=0.9` 案例（`v(out)` native -2.426dB / ngspice -0.915dB）同样错

**影响**：任何变压器 / 耦合电感电路会得到错误结果，且不报错。

**要求**：
1. 修正互感装配（`M = k·sqrt(L1*L2)`，注意同名端 `L1`/`L2` 的节点顺序决定符号）
2. 在 `examples/regression/` 增加耦合电感回归电路，并与 ngspice **数值对拍**（至少 k=0.5 / 0.9 / 1.0 三档）
3. 若暂不修正，必须改为 **fail-closed 报错**，不能静默给错值

### P0-2 `NATIVE_CAPABILITIES` 与实际能力矛盾（会误导 Agent）

`src/core/native/analyze.ts`：

```ts
unsupported: [
  '.noise/.tf/.pz/.control/.step',
  'temperature != 27C, MOS Level != 1 (BSIM/Level 2/3), BJT/MOS junction capacitances',
  'transmission lines (T), JFETs (J), coupled inductors (K), MESFETs (Z)',   // ← 错误
]
```

实测四类**全部可运行**（`ok=true`）：

| 器件 | 我的最小电路 | native 结果 |
|---|---|---|
| J（NJF JFET） | `J1 d g s J2N5457` + `.model NJF` | `ok=true`，vs ngspice `verdict=pass` |
| Z（NMF MESFET） | `Z1 d g s ZMES` + `.model NMF` | `ok=true` |
| K（耦合电感） | `K1 L1 L2 0.5` | `ok=true`（但结果错，见 P0-1） |
| T（传输线） | `T1 in 0 out 0 Z0=50 TD=5n` | `ok=true` |

同时 `devices` 列表里也没列 `K/J/Z/T`。`AGENTS.md` 新增的 DoD 第 5 条明确要求 `NATIVE_CAPABILITIES`、`canNativeHandleCircuit`、`docs/native-engine.md`、`docs/known-issues.md` 四处同步——当前不满足。

**要求**：按实测更新 `devices`/`unsupported`；未验证过的器件应如实标注"implemented but not yet cross-validated"，而不是标成 unsupported。

### P0-3 新器件 J/Z/K/T 零回归覆盖

- `examples/regression/` 37 个电路**没有一个**使用 J/Z/K/T
- `bench:native` 完全没覆盖
- `scripts/bench-vendor-100.ts` 声称覆盖 J/Z/K/T，但它的 PASS 判据只是"探针节点存在"（见 P0-4），等于没验证

我手写的 K 电路才暴露出 P0-1。**没有参考对拍的新器件不能算支持**。

**要求**：为每个新器件族至少加 1 个回归电路，并与 ngspice 做数值对拍（`bench:native` 的 `SWITCHING_OUTPUT_CHECKS` 或新的分类门禁）。

---

## P1 严重问题

### P1-1 `bench-vendor-100.ts` 的 "105/105 PASS" 是空验证

实测输出：

```
TOTAL: 105/105 PASS, 0 FAIL | Native total = 286.2 ms
ngspice cross-run: 0/69 converged (0.0 ms)
```

两个问题：

**a) PASS 判据只有"节点存在"**（`scripts/bench-vendor-100.ts:1075-1081`）：

```ts
const plot = res.metrics.plots[0];
const probeKey = `v(${c.probe.toLowerCase()})`;
const v = plot?.variables[probeKey];
if (!v) throw new Error(`probe ${probeKey} missing`);
nativePass++;   // ← 只要节点存在就 PASS，没有任何数值断言
cs.pass++;
```

全文件没有任何 `toBeCloseTo` / 阈值比较。所以 "105/105" 只证明"能跑出波形"，不证明"跑对"。

**b) ngspice cross-run 是 0/69**（`:1087`）：

```ts
execFileSync('ngspice', ['-b', tmpFile], { stdio: 'pipe', timeout: 5000 });
```

用的是裸 `ngspice`，本机 **不在 PATH**（只有 `tools/ngspice/Spice64/bin/ngspice_con.exe`），所以每次都抛 ENOENT，`catch` 里只 `ngChecked++` 不 `ngPass++`。输出 "0/69 converged" 却仍打印 "105/105 PASS"。

**要求**：
1. 用项目已有的求解器探测（`SOLVERS.ngspice.detect()` 或 `ngspice_con.exe -b` 的绝对路径）
2. 加真实数值断言（探针节点 vs 参考值，容差按 DoD 第 3 条）
3. 交叉验证失败时不能让总结果 PASS；至少要在报告里显式区分"native 跑通"与"数值对拍通过"
4. 该脚本当前未接入 `npm run check` / CI，也没有 `package.json` script，建议接入或明确标注为"研究脚本"

### P1-2 新增回归电路 36/37 在 LTspice 参考下失败，且未配置门禁

```
npm run bench:native -- --ref=ltspice
FAIL | 36_behavioral_table_limit_op_tran | v(n1).rms 0.77%, v(tbl).rms 0.43%, v(out).mean 0.23%
FAIL | 37_vswitch_iswitch_clamp_tran   | v(out).mean 1.18%, v(out).rms 0.54%, v(out).max 0.16%
```

`scripts/bench-native.ts` 的 `SWITCHING_OUTPUT_CHECKS` 里**没有** 36/37 的条目，所以按默认全指标比较必然 fail。

我加 `.options plotwinsize=0` 关掉 LTspice 波形压缩后复测，结论分成两半：

**压缩是部分主因**（与 v3 对 31/32 的解释一致）：

| 电路 | 节点 | LTspice 默认 | `plotwinsize=0` | native | 理论值 |
|---|---|---|---|---|---|
| 36 | `v(in).rms` | 1.3433 | **2.1213** | 2.1240 | 3/√2 = 2.1213 |
| 37 | `v(in).rms` | 1.2750 | **2.1213** | 2.1260 | 2.1213 |

**但有真实数值差异**：

| 电路 | 指标 | native | LTspice(压缩关闭) | 差异 |
|---|---|---|---|---|
| 36 | `v(out).mean` | 1.0889 | 1.0799 | **0.83%** |
| 37 | tran `v(out).mean` | -0.7813 | -0.7699 | **1.4%** |

补丁自己在 `AGENTS.md` 新增的 DoD 第 3 条要求"厂商宏模型主输出 ≤ 0.5%"，37 的 1.4% 不满足。

**要求**：
1. 给 36/37 加 `SWITCHING_OUTPUT_CHECKS` 门禁（只比物理输出节点），并在注释里写清压缩原因（参照 v3 对 31/32 的做法）
2. 同时修正 36/37 真实的 0.8%–1.4% 差异，或在 `docs/known-issues.md` 记录为已知偏差并说明原因
3. 注意 `.op` 在 36/37 上与 LTspice **完全一致**（37 `v(out)=0.1818` 两者相同），差异只在 `.tran`

### P1-3 `PINS.json` 的 emsdk 版本自相矛盾

```json
"emsdk": {
  "version": "3.1.6",
  "install": "emsdk install 6.0.12 && emsdk activate 6.0.12"
}
```

`version` 改成 3.1.6，`install` 命令仍是 6.0.12，无法复现构建。`wasm/verify-pins.mjs` 只校验格式（`/^\d+\.\d+\.\d+/`），发现不了这个矛盾。

**要求**：确认实际使用的 emsdk 版本，`version` 与 `install` 保持一致；并在 `verify-pins.mjs` 里加一条一致性检查（`install` 命令里出现的版本号必须等于 `version`）。

---

## 通过验证的部分（供参考）

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | ✅ |
| `npm run check` | ✅ 69 文件 / **717 passed + 1 skipped** |
| `npm run bench:native`（ngspice） | ✅ 37/37 exit 0 |
| `wasm/verify-pins.mjs` | ✅ size + sha256 匹配 |
| **dense vs WASM 数值一致性** | ✅ 37 电路 **2050 个指标逐位相同**（两个独立进程分别 dump 后比对） |
| 并行 MC vs 串行 | ✅ 200 runs 逐位一致，seed 可复现 |
| `.include` 真实文件加载 | ✅ 实测可用 |
| `circuit.ts` 重构 | 3587 → 1916 行，拆出 dc/tran/ac-solver + devices，结构清晰 |
| 行为源（36 `.op`） | ✅ 与 LTspice 完全一致 |
| VSWITCH/ISWITCH（37 `.op`） | ✅ 与 LTspice 完全一致（0.1818） |
| JFET（J）vs ngspice | ✅ `verdict=pass` |

WASM 部分做得很好：新 real symbolic-reuse ABI 与 dense 后端在 2050 个指标上逐位一致，说明替换二进制没有引入数值漂移。

---

## 修复后的验收清单

1. 修 P0-1（耦合电感互感），并加 k=0.5/0.9/1.0 回归对拍
2. 修 P0-2（`NATIVE_CAPABILITIES` 按实测同步）
3. 补 P0-3（J/Z/K/T 各至少 1 个回归电路 + 参考对拍）
4. 修 P1-1（vendor bench 用绝对路径 ngspice + 真实数值断言 + 不让 0/69 报 PASS）
5. 修 P1-2（36/37 加门禁；处理 0.8%–1.4% 真实差异）
6. 修 P1-3（PINS emsdk version/install 一致）
7. `npm run check` 绿
8. `npm run bench:native` 37/37（修完会更多）
9. `npm run bench:native -- --ref=ltspice` 全绿

## 复现命令

```bash
# 全量门禁
npm run check

# 两种参考基准
npm run bench:native
npm run bench:native -- --ref=ltspice

# 耦合电感 bug 最小复现（P0-1）
cat > /tmp/k.cir <<'EOF'
V1 in 0 AC 1
L1 in 0 10m
L2 out 0 10m
K1 L1 L2 0.5
R2 out 0 1k
.ac dec 1 1 10
.end
EOF
npx tsx src/cli/index.ts sim /tmp/k.cir -s native,ngspice --json
# native: -10.88 dB (0.2857)   ngspice: -6.02 dB (0.5000)

# J/Z/K/T 能力实测（P0-2）
npx tsx -e "import('./src/mcp/tools.ts').then(async m=>console.log(JSON.stringify((await m.inspectTool({kind:'limits'})).native,null,2)))"

# vendor bench（P1-1：注意 cross-run 0/69）
npx tsx scripts/bench-vendor-100.ts
```

---

**分支**：`review/universal-wasm-mc-v2`（已基于 `master` `452a699`，可直接在此分支修复后合入）
