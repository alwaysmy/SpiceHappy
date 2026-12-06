# Agent Optimizations v3 复核报告

- **日期**：2026-12-06
- **Patch**：`C:\Users\AlwaysTS\Downloads\spicehappy-optimizations.patch`
- **SHA256**：`2c5934a831167caa5183b612ff65b7864a708c340917984fea13923eb6768183`
- **规模**：12144 行，88 个文件，相对 `master` +7713 / −2181
- **分支**：`review/agent-optimizations-v3`
- **Base**：`master` @ `3686cf8`（已 rebase，无需再 rebase）
- **master**：未合入、未改动

## 结论

**代码/测试/基准本身已通过；因剩余文档问题未合入 master，按用户要求推分支给修复 agent。**

上一轮复核提出的 5 类问题均已修复：

| 上一轮问题 | v3 状态 |
|---|---|
| `NATIVE_CAPABILITIES` 与代码不一致 | ✅ 已更新；MCP `inspect(kind="limits")` 实测已返回新能力 |
| `docs/native-engine.md` §1.3/§7 与代码矛盾 | ✅ 已重写，与 `netlist.ts` 白名单同步 |
| LTspice 下 31/32 真实器件案例失败 | ✅ 新门禁下 35/35 通过（见下方“需确认”项） |
| `-s auto` 对不支持 `.meas` 误路由 | ✅ 已修复；`rc_sweep.net` 实测路由到 LTspice 并成功 |
| `SKILL.md` 命令与 CLI 不符 | ✅ 已对齐（`verilog top/sim`、`mc --distribution`、`sweep`、`setup`、`doctor` 均存在） |
| HANDOVER 测试数过期 | ✅ 709 与实际一致 |
| `AGENTS.md` / `agent-playbook.md` 精简 | ✅ 用户已授权（pwsh 等全局内容移出项目），**不要回退** |

## 验证结果（本机实测）

环境：Windows，LTspice **24.1.3**，仓库自带 **ngspice-46**，QSPICE beta 已过期。

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | ✅ |
| `npx vitest run --no-file-parallelism` | ✅ 69 文件 / **708 passed + 1 skipped (709)** |
| `node scripts/regression-guard.mjs` | ✅ 154 个 TS 文件 |
| `node scripts/docs-consistency.mjs` | ✅ |
| `node docs/showcase/build-showcase.mjs --check` | ✅ |
| `npm run bench:native`（ngspice） | ✅ **35/35** |
| `npm run bench:native -- --ref=ltspice` | ✅ **35/35**；31 `v(d)` 1.33%，32 `v(out)` 0.73% |
| 87 个本地网表 native 全量跑 | 71 pass / 16 fail；16 个全部是显式不支持的 fail-closed（外部 `.lib` 子电路、`.step`、`.noise`、`FROM 1 TO 10`、`rand(seed)`），无崩溃 |
| `-s auto` 不支持 `.meas` | ✅ `examples/sweep/rc_sweep.net` → LTspice，`status=ok` |
| `NATIVE_CAPABILITIES` / MCP inspect | ✅ 与 `netlist.ts` 一致 |
| `verilog top` / `verilog sim` | ✅ 本机 iverilog 真实链路通过 |
| `HANDOVER.md` 测试数 | ✅ 709 与实际一致 |

## 剩余问题（请修复 agent 处理）

### P1-1 `docs/native-engine.md` §6 的 MC 示例回退了 master 上的 `uic` 修正

`docs/native-engine.md:289` 当前是：

```bash
--analysis ".tran 10u 5m"
```

master（`3686cf8`）上该示例是：

```bash
--analysis ".tran 10u 5m uic"
```

并带有说明：DC 源 + 无 `uic` 时电容已由工作点充满，`final` 恒为电源值，MC 结果没有意义。

原因：v3 的 `docs/native-engine.md` 是整文件重写，基于 patch base `eb265d2`，覆盖了 master 后来加的这段。**请把 `uic` 和说明重新加回**（或等价修正）。

### P1-2 `docs/known-issues.md` KI-5 的 ngspice 版本写错

`docs/known-issues.md:24` 写：

> `npm run bench:native` 35/35：**ngspice-39** 与 LTspice 24.x/26.x 均通过

但仓库自带的是 **ngspice-46**：

```text
tools/ngspice/Spice64/bin/ngspice_con.exe -v
→ ngspice-46 : Circuit level simulation program
```

请改成 `ngspice-46`（或“仓库自带 ngspice”），不要写死 39。

### P1-3 31/32 的 bench 门禁收窄，需要确认并写清理由

`scripts/bench-native.ts:63-64` 当前只门禁输出节点：

```ts
'31_real_1n4148_recovery.net': { vars: ['v(d)'], maxDiffPct: 2.0 },
'32_real_classab_npn_pnp.net': { vars: ['v(out)'], maxDiffPct: 1.5 },
```

实测未门禁的差异：

- 31：`v(in).mean` **3.68%**（理想 PULSE 源节点）
- 32：`v(b1).rms` 0.70%、`v(b2).rms` 0.69%、`v(in).rms` 0.75%

代码注释说是 LTspice 24.x 默认波形压缩导致理想源 `v(in)` 的 mean/rms 偏移，这个解释合理；但当前门禁把 `v(in)` 和内部偏置节点完全排除，**请在 `known-issues.md` 或 bench 注释里明确写清“为什么这些节点不参与门禁”**，避免看起来像为了过门禁而缩小比较范围。若能让 native 的 `v(in)`/内部节点也更贴近 LTspice，更好。

### P2-1 并行 `npm run check` 的计时 flake（既有，不是 v3 引入）

`tests/runner-proctree.test.ts:83`：

```ts
expect(durationMs).toBeLessThan(2_500);
```

全量并行跑时实测 **2688ms**，失败；单独跑该文件 3/3 通过，串行全量 709 全过。master 上该阈值同样是 `2_500`，所以这是既有的负载敏感用例，不是 v3 回归。但 patch 自己的 `AGENTS.md` 要求 `npm run check` 绿，建议：

- 把该阈值提到 4.5s（同文件 `:98` 的 abort 用例已经是 `4_500`），或
- 该文件串行执行，或
- 在 CI 上用 `--no-file-parallelism`。

### P2-2 `docs/native-engine.md` 缺少 `known-issues.md` 入口

README / `docs/README.md` 已经有 `known-issues.md` 链接，但 `docs/native-engine.md` 顶部没有。建议加一行：

```markdown
> 仍存在的缺陷与历史修复清单见 [`known-issues.md`](known-issues.md)。
```

### P2-3 KI-8 的证据不在仓库内

`docs/known-issues.md:13` 提到 `buf634a.lib`、`ad8330.cir` 以及 “ngspice-39 / LTspice 26.1.1”。这些文件/版本不在本仓库，当前机器是 LTspice 24.1.3 + ngspice-46。请二选一：

- 在仓库里补可复现的 fixture/命令；或
- 明确标注“外部/另一台机器的观察”，不要把版本写死。

### P2-4 分支上的 docs 冲突已按 patch 版本解决

cherry-pick 到 master 时：

- `docs/known-issues.md`：保留 patch 的新台账（比 master 上的版本更完整），README/docs README 的链接已保留
- `docs/native-engine.md`：保留 patch 的重写版本，但因此丢了 master 的 `uic` 修正（见 P1-1）

修复时不要再次用整文件覆盖的方式回退 master 的这两个改动。

## 修复后的验收清单

1. 修完 P1-1 ~ P1-3（P2 可选）
2. `npm run check` 绿（并行 flake 若仍在，按 P2-1 处理）
3. `npm run bench:native` **35/35**
4. `npm run bench:native -- --ref=ltspice` **35/35**
5. `docs/known-issues.md` 的 ngspice 版本与实际一致
6. 确认 `AGENTS.md` / `docs/agent-playbook.md` 的精简不回退（用户已授权）

## 复现命令

```bash
# 全量（串行，避开计时 flake）
npx vitest run --no-file-parallelism

# 并行全量（会暴露 runner-proctree 计时 flake）
npm run check

# 原生回归（两种参考）
npm run bench:native
npm run bench:native -- --ref=ltspice

# auto 路由（不支持 .meas 时应切外部）
npx tsx src/cli/index.ts sim examples/sweep/rc_sweep.net -s auto --json

# MCP 能力清单
npx tsx -e "import('./src/mcp/tools.ts').then(async m=>console.log(JSON.stringify(await m.inspectTool({kind:'limits'}),null,2)))"
```

---

**分支**：`review/agent-optimizations-v3`（已基于 `master` `3686cf8`，可直接在此分支修复后合入）
