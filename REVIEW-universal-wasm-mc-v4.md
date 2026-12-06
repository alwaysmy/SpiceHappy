# 复核报告：spicehappy-universal-wasm-mc-v4.patch

- **日期**：2026-12-07
- **Patch**：`C:\Users\AlwaysTS\Downloads\spicehappy-universal-wasm-mc-v4.patch`
- **SHA256**：`dc4f5cd50799f57cf9d4a699c27aeb8b6305271f893d84640415ddd35ae9ff54`
- **规模**：21828 行，116 个文件，相对 `eb265d2` +15966 / −3136
- **分支**：`review/universal-wasm-mc-v4`
- **Base**：`master` @ `452a699`（v4 原生基于 `eb265d2`；已把 v4 树覆盖到 master，并保留 master 上已知问题链接与架构矩阵更新）
- **master**：**未合入、未改动**

## 结论：接近可合入，但仍有 P1 问题，暂不合入

v2 的 6 个阻断项**已全部修复**（K 互感、能力清单、J/Z/K/T 回归、vendor bench、PINS、36/37 精度）。剩下的是文档同步、bench 夹具和补丁打包问题。

---

## v2 → v4 已确认修复的项

| v2 问题 | v4 状态 | 验证 |
|---|---|---|
| **P0-1 K 互感算错**（k=0.5 给 0.2857） | ✅ **已修** | k=0.5：native=0.5000 = ngspice；k=0.9：0.9000 = ngspice；新增 `38_coupled_transformer_k05_ac_tran.net` |
| **P0-2 NATIVE_CAPABILITIES 矛盾** | ✅ **已修** | `devices` 现含 `K/T/J/Z/S/W/B/A/X`；`unsupported` 已移除这些 |
| **P0-3 J/Z/K/T 零回归覆盖** | ✅ **已修** | 回归电路 37 → **44**：新增 38(K)、39(J+Z)、40/41(T)、42(NJF/PJF)、43(B AC)、44(三绕组 K + EXP/SFFM) |
| **P1-1 vendor bench 空验证** | ✅ **大幅改善** | 改用 `SOLVERS.ngspice.detect()` 的绝对路径；解析 ngspice raw 做真实数值对拍：**56/57 numeric-pass**（69 attempted） |
| **P1-2 36/37 真实差异** | ✅ **已修** | 关闭 LTspice 波形压缩后 36/37 **verdict=pass**（v2 时仍有 0.83%/1.4%） |
| **P1-3 PINS emsdk 矛盾** | ✅ **已修** | `version` 与 `install` 均为 `3.1.6`；`verify-pins.mjs` 通过 |

## 本轮实测结果

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | ✅ |
| `npm run check` | ✅ 70 文件 / **731 passed + 1 skipped (732)**；regression-guard 161 文件、docs-consistency、showcase 全过 |
| `npm run bench:native`（ngspice-46） | ✅ **44/44** |
| `npm run bench:native -- --ref=ltspice` | ❌ **5 个失败**（36/37/38/39/44） |
| **dense vs WASM** | ✅ 37 个普通回归电路 **2330 个指标逐位相同**（两个独立进程） |
| 并行 MC vs 串行 | ✅ 200 runs 逐位一致 |
| K 互感 | ✅ k=0.5/k=0.9 与 ngspice 完全一致 |
| EXP / SFFM | ✅ vs ngspice `verdict=pass`（v2 文档称“明确报错”） |
| POLY(2) / `.func` | ✅ `0.5·Va·Vb=3.0`、`.func mygain(2)=5.0`，与 ngspice 一致 |
| LTspice A-device BUF（8 pin） | ✅ `v(out)` 跟随 `v(in)`（0/1） |
| VDMOS | ✅ 可运行（`v(out)≈0.0017`，导通） |
| `.include` 真实文件 | ✅ |

---

## 剩余问题（请修复 agent 处理）

### P1-1 `bench:native --ref=ltspice` 仍有 5 个失败，且没有对应门禁

```
FAIL 36_behavioral_table_limit_op_tran  v(n1).rms 0.77%, v(tbl).rms 0.43%, v(out).mean 0.21%
FAIL 37_vswitch_iswitch_clamp_tran      v(out).mean 1.17%, v(out).rms 0.55%, v(wout).mean 0.92%
FAIL 38_coupled_transformer_k05_ac_tran v(p1).rms 0.30%
FAIL 39_jfet_mesfet_amp_op_tran         v(in).rms ~0.01%（绝对差 1.4e-2 略超 series-scale 的 1%）
FAIL 44_three_winding_k_exp_sffm_tran_ac v(p1).rms 0.19%
```

**根因是 LTspice 默认波形压缩**，不是 native 数值错误。我给每个电路加 `.options plotwinsize=0` 后复测：

```
36: verdict=pass    37: verdict=pass    38: verdict=pass
39: verdict=pass    44: verdict=pass
```

也就是说 native 结果是对的，**bench 夹具没有处理 LTspice 的 `.raw` 压缩**，这些电路又没进 `SWITCHING_OUTPUT_CHECKS`。

**要求（任选其一，推荐第 1 个）**：
1. 在 `scripts/bench-native.ts` 跑 LTspice 参考时统一注入 `.options plotwinsize=0`（对所有电路生效，一劳永逸）；或
2. 给 36/37/38/39/44 加 `SWITCHING_OUTPUT_CHECKS` 门禁，只比物理输出节点，并像 31/32 那样写清压缩原因。

注意：v4 自己的 `AGENTS.md` DoD 第 2 条要求“`npm run bench:native` 与 `--ref=ltspice` 均 exit 0”。当前不满足。

### P1-2 `docs/native-engine.md` 与实现直接矛盾（违反 DoD 第 5 条）

1. **器件表缺新器件**（`### 器件` 表）：只有 R/C/L/V/I/E/G/F/H/D/Q/M，没有 `K/J/Z/T/S/W/B/A`。
2. **`docs/native-engine.md:24` 仍写**：
   ```
   `EXP/SFFM/AM` 明确报错。
   ```
   但 EXP 和 SFFM 已实现，且我刚实测与 ngspice `verdict=pass`；`NATIVE_CAPABILITIES.sources` 也已包含 `EXP`/`SFFM`。
3. **`docs/native-engine.md:315`（§7 “明确不做”）仍写**：
   ```
   压控/流控开关（S/W）、传输线（T）、JFET（J）、耦合电感（K）、通用非线性行为源（B ...）
   ```
   但这些都已实现并有回归电路（38–44）。

**要求**：更新器件表与 §7，使其与 `NATIVE_CAPABILITIES` / `netlist.ts` 一致；同时补上 A-device 8 引脚语法说明和 `EXP`/`SFFM` 波形公式。

### P1-3 v4 补丁文件本身无法用 `git apply` 应用（打包缺陷）

`wasm/dist/sparse_solver.wasm` 的二进制段是：

```
diff --git a/wasm/dist/sparse_solver.wasm b/wasm/dist/sparse_solver.wasm
old mode 100644
new mode 100755
index 4861545..2c923ed
Binary files a/wasm/dist/sparse_solver.wasm and b/wasm/dist/sparse_solver.wasm differ
```

没有二进制 payload，index 也是缩写。`git apply` 直接报：

```
error: cannot apply binary patch to 'wasm/dist/sparse_solver.wasm' without full index line
```

**处理**：本次复核用 v2 分支里 sha256 匹配 PINS 的同一份 wasm（269061 字节 / `73f60215…`）补齐，`verify-pins.mjs` 已通过。**请以后用 `git diff --binary` 或 `git format-patch --binary` 生成补丁**，否则别人无法应用。

### P2-1 `HANDOVER.md` 测试数过期

`HANDOVER.md:138` 写 **709**（708 passed / 1 skipped），实际：

```
npm run check → 70 files / 731 passed + 1 skipped (732)
```

`docs-consistency` 只检查文件数（70 正确），不检查用例数，所以没拦住。请改成 732 / 731 passed。

### P2-2 vendor bench 的数值不匹配不会让构建失败

- `ngMismatches` 只打印，不 `process.exit(1)`；只有 native 抛异常才失败。
- 105 个用例中只有 **69 个尝试**对拍、57 个 converge、56 个 numeric-pass；其余没有参考。
- 唯一 numeric mismatch：
  ```
  51_cmos_ring_osc_3stg v(n3): native=2.5699 vs ngspice=3.1064 (17.27%)
  ```
  环形振荡器是自由振荡，跨求解器直接比 `mean` 可能因相位/步长不同而失配，应归入“convergence-only / not numerically comparable”，或改用频率/幅度指标。
- 该脚本未接入 `npm run check` / CI，也没有 `package.json` script。

**要求**：把 numeric mismatch 纳入失败条件（或明确白名单）、给不可比电路分类、决定是否接入 CI。

### P2-3 分支基线提醒（已在本分支处理，供后续 rebase 参考）

v4 基于 `eb265d2`，不含 master 上我们后来加的：

- `README.md` / `docs/README.md` 的 `known-issues.md` 链接
- `docs/native-engine-architecture.md` 的可靠性矩阵更新

本复核分支已从 master 保留这三处。若以后重新从补丁 rebase，请保留它们，不要整文件覆盖。

---

## 修复后的验收清单

1. 修 P1-1（LTspice 参考注入 `plotwinsize=0` 或加门禁）
2. 修 P1-2（native-engine.md 器件表/§7/EXP·SFFM 同步）
3. 用 `--binary` 重新生成补丁（P1-3）
4. 改 HANDOVER 测试数 732（P2-1）
5. 决定 vendor bench 的失败语义与是否接入 CI（P2-2）
6. `npm run check` 绿（当前已绿）
7. `npm run bench:native` 44/44
8. `npm run bench:native -- --ref=ltspice` 44/44

## 复现命令

```bash
npm run check
npm run bench:native
npm run bench:native -- --ref=ltspice

# 证明 5 个失败只是 LTspice 压缩：加 plotwinsize=0 后全部 pass
for n in 36 37 38 39 44; do
  f=$(ls examples/regression/${n}_*.net)
  sed 's/^\.tran/.options plotwinsize=0\n.tran/' "$f" > /tmp/p$n.net
  npx tsx src/cli/index.ts sim /tmp/p$n.net -s native,ltspice --json
done

# vendor bench
npx tsx scripts/bench-vendor-100.ts
```

---

**分支**：`review/universal-wasm-mc-v4`（基于 `master` `452a699`，可直接在此分支修复后合入）
