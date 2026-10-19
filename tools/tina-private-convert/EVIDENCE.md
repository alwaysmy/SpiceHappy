# tina-private-convert — 原型验证摘要（本地证据索引）

> 完整报告：`D:\MyProjects\AI\SpiceHappy\audit\exec\research-private-model-conversion.md`
> 本地证据目录（含受版权保护的转换产物，**不入库**）：
> `D:\MyProjects\AI\SpiceHappy\audit\scratch\private-model\`

## 输入

本机 TINA 9 SPICELIB，`spicehappy tina-decrypt all --check --allow-known` 静态解密（485 个库）；
测试分支基线 master `43d0a45`，求解器 `tools/ngspice/Spice64/bin/ngspice_con.exe -b`（ngspice-46，
仅控制台版）。

## C 类文件转换状态（实测）

| 文件 | 块数 | `Y` 器件 | 结果 |
|---|---|---|---|
| `TPS61020_AVG.lib` | 8 | 1 × `COMP_GR_2INP` | ✅ 8/8 完整转换；ngspice 实跑 15/15 检查通过（含真实 LBO 通路行为） |
| `TINA_SMPSM.lib` | 21 | 12（COMP/AMPLI/VCO/CNTN） | ⚠️ pspice 方言 16/21 块、ngspice 方言 7/21 块；转换后 COMP/AMPLI 原语 ngspice 验证 13/13 |
| `TPS61000.lib` | 21 | 1 × `VCO` | ❌ fail-closed（VCO 链 11 块被拒）；B 类 helper 内联 6 个可用 |
| `TPS61020_TRANS.lib` | 32 | 12（COMP_GR/2/3/4INP + VCO） | ⚠️ 27/32 块（COMP 通路全转；VCO 链被拒，顶层模型不可用） |
| `TPS61025_TRANS.lib` | 32 | 同 TPS61020_TRANS | ⚠️ 27/32 块（同上） |
| `TPS40055_TRANS.LIB` | 1（可读） | 0（可读区） | ❌ fail-closed：源文本仅前 96 行为文本，其后 2,863 B 高熵（既有 tina-re 定性），离线不可恢复 |

**结论**：6 个 C 类文件中，当前可端到端完整转换并实测运行的是 `TPS61020_AVG.lib`；
`TINA_SMPSM.lib` 产出经实测验证的原语子集（VCO/CNTN 显式拒绝）；其余 4 个因 TINA 引擎原语
或源损坏 fail-closed，不产出伪造模型。

## B 类 9 个跨库名

`COMP2INPAND`、`COMP3INPAND`、`COMP4INPAND`、`COMPGNDREF`、`AMPLIGNDREF`、`RSFFLOP_P`、
`STDOPAMP`（均定义于 `TINA_SMPSM.lib`，可从该文件内联/转换）；`SW`（6 个 C 类文件中只作节点名，
不是子电路引用）；`FFLOPX1`（定义于 `LM10504_TINA_TRANS_*`，TPS40055 引用，源损坏 fail-closed）。

## 复现

```powershell
cd D:\MyProjects\AI\SpiceHappy\_wt\private-model
npx tsx src/cli/index.ts tina-decrypt all --check --allow-known -o decrypted-tina
python tools/tina-private-convert/selftest.py                       # 26/26
python tools/tina-private-convert/tina_private_convert.py decrypted-tina/TPS61020_AVG.lib --out /tmp/a.lib
# 完整证据（含 ngspice 验证）：audit\scratch\private-model\run_evidence.ps1
```

## 不提交的内容

- `decrypted-tina/`（TI/DesignSoft 解密文本，gitignored）
- 转换产物 `.lib` / ngspice 日志 / 报告 JSON（本地 scratch）
- 本文件只保留状态摘要与命令，不含任何厂商模型文本。
