# 测量闭环流程经验（Simulation Measurement Playbook）

> 来源：examples/tia-ada4530-composite 完整实战（带宽/噪声/MC/FFT 全部跑通）。
> 面向"用 LTspice 无头批量做设计验证"的自动化管道。

## 四类测量的落地方式（全部无头、批量模式）

| 测量 | 指令 | 输出位置 | SpiceHappy 后处理 |
|---|---|---|---|
| **带宽/增益** | `.ac dec <pts> <f1> <f2>` | `.raw`（复数） | `measureAc()`（工具 `tools/ac-measure.mjs`）：DC 增益、-3dB、相位、峰值 |
| **噪声** | `.noise v(out) <src> dec <pts> <f1> <f2>` | `.raw`（含**每个器件**的贡献分量 + `v(onoise)`/`i(inoise)` 总噪声） | `tools/noise-integrate.mjs`：梯形积分 → 总 RMS；spot density 抽取 |
| **蒙特卡洛** | `.step param seed list ...` + `.param X=nom*(1+tol*(2*rand(seed*k)-1))` | `.log`（每个 step 一组 .meas 值） | 从 log 提取数列 → mean/sigma/3sigma |
| **FFT/THD** | `.four <f0> v(out)` | `.log`（DC 分量/1..9 次谐波/THD 全表） | 直接读 log |

## 关键经验（实测踩坑）

### 通用
1. **`.options plotwinsize=0` 必须写**：LTspice 默认有损压缩 raw（300 点窗口），
   解析器读二进制 raw 会错位；压缩设置每次程序调用后重置。
2. **.meas 引用不存在节点 → LTspice 26 静默跳过整个瞬态分析**，所有 .meas 退化为
   对 DC 工作点求值（现象：改拓扑结果 8 位小数不变）。**改网表后先 grep 错误**。
3. `.include` 放网表**头部**；尾部时子电路解析可能失败。
4. 批量模式结果全在 `.log`：`.meas`、`.four` 谐波表、`.step` 扫描表——
   比传大 raw 给下游省得多。**优先 .meas 后处理，其次 raw 解析**。

### 带宽（.ac）
5. TIA 用电流源 `AC 1` 激励，输出即跨阻（dB 值记得换算 Ω）。
6. `.meas ac ... WHEN v(out)=0.707` 是绝对阈值；**相对 -3dB 不好用 .meas 直接表达**
   （需先 FIND 到峰值再比较）——用 `measureAc()` 在 raw 上算更灵活。
7. 含伺服/积分器的 TIA，AC 分析在直流点线性化，低频端会被伺服零点影响
   （实测 -3dB 从理论的 530Hz 变到 1.41Hz）——**这是真实行为不是错误**。

### 噪声（.noise）
8. 输出 raw 的变量名：`v(onoise)` = 总输出噪声谱密度；`v(inoise)` = 等效输入噪声；
   其余 `v(x1:q1.rc)` 等是**每个器件每类噪声源的分量**（可用于找主导噪声源）。
9. 积分方式：对 (V/√Hz)² 在频率上梯形积分再开方 = 总 RMS。
10. 噪声源是 `Iin`（电流源）时，`onoise` 单位是 V/√Hz；参考源的选择影响 `inoise`。

### 蒙特卡洛（LTspice 无内建 MC）
11. LTspice **没有** HSPICE 的 AGAUSS，也没有 `frac()`——用 `.step param seed list`
    + `.param X = nom*(1+tol*(2*rand(seed*prime)-1))` 做确定性伪随机抽样。
12. `rand()` 存在且可用于 .param；`frac()` 不存在（会报 "No such function defined"）。
13. `.meas` 在 .step 下自动生成多行表（每 step 一行），从 log 直接解析。
14. 容差来源示例：Rf ±1%、Cf ±10% → 输出 σ=28.5%（含模型失调散布）。

### FFT/THD（.four）
15. **必先 plotwinsize=0**，否则压缩伪影进频谱。
16. `.four` 取**最后 N-Period=1 个基波周期**：若含上电/伺服稳定段，THD 数字会
    完全失真（实测 163228%——不是失真，是瞬态主导）。
    **正确做法**：先仿真到稳态（或长 .tran + 后段），保证取窗在稳态。
17. 输出含 DC 分量、基波幅相、2..9 次谐波归一化值、THD/Partial THD。

## 工具清单（SpiceHappy 仓库）

- `tools/ac-measure.mjs <raw> <node>` —— AC 带宽/增益/相位
- `tools/noise-integrate.mjs <raw> <v(onoise)>` —— 噪声积分 + 频点密度
- `tools/read-op.ts <raw> <node...> [--last]` —— OP/瞬态节点值（含首/末点选择）
- `src/core/measure/measure.ts` —— measureAc/measureTran（库形态）

## 自动化管道建议（M2 落地形态）

```
网表 → .options plotwinsize=0 注入
     → LTspice -Run -b
     → 解析 .log（.meas/.four/.step 表）← 首选路径
     → 需要波形细节时再解析 .raw（measureAc/measureTran/noise-integrate）
     → 结构化测量值（供 MCP 工具面直接返回给 LLM）
```
