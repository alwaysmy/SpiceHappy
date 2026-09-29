# Example: 复合 TIA（ADA4530-1 精密输入 + 高压输出级）—— 流程验证案例

> **定位**：验证 SpiceHappy 全流程（模型获取/解密 → 规范化 → LTspice 无头仿真 →
> .meas/.four 测量 → raw 解析）能否处理**多器件混合、跨电源域、微电流测量**的真实拓扑。
> **电路参数是流程演示用的，不是产品设计。** 本文档自包含；通用文档在 `../../docs/`。

> ⚠️ **模型文件不随仓库分发**（见 `../../docs/DEVELOPMENT.md` §6）。
> 运行含 OPAx189 的网表前，请先按下方「模型获取」准备好 `OPAx189.lib`。

## 模型获取

| 模型 | 获取方式 |
|---|---|
| `OPAx189.lib` | 从 ti.com 下载 PSpice 模型（OPAx189 产品页 → 设计与开发 → SPICE 模型，文档号 SBOMAE9），放到本目录 |
| `TL431_AVG.LIB` | `spicehappy tina-decrypt TL431_AVG`（从本机 TINA-TI 安装目录提取；探索用，非本示例必需） |
| ADA4530-1 / ADA4700-1 | LTspice 自带 ADI 库，无需获取 |

## 电路

复合跨阻放大器（TIA），±18V 供电，测量 pA 级电流：

```
 Iin(50pA阶跃) ──► SJ ──┬── Rf 100MΩ ──┬── Vout
                        │
              A1: ADA4530-1（静电计级，20fA 偏置，±10V 局部轨）
              A2: 高压单位缓冲（±18V 摆幅）
                例1: OPAx189（TI PSpice lib 明文）
                例2: ADA4700-1（ADI，LTspice 自带 ADI1.lib）
```

- A1（ADA4530-1）做 TIA 放大器——输出精度由它 20fA 的偏置电流决定
- A2（高压缓冲）复制 A1 输出到 ±18V 摆幅——其 Ib≈70pA 被隔离在缓冲级，
  不进入 TIA 灵敏度路径（这正是"精密输入 + HV 输出"复合的意义）
- 保护二极管 Dprot1/2 把 SJ 钳在 ±10.4V，防 OPAx189 输入共模越限闩锁

## 文件

| 文件 | 说明 |
|---|---|
| `tia_composite_ada4700.net` | **例 2：ADA4700-1 输出级 —— ✅ 完整验证通过** |
| `tia_composite_opa189.net` | 例 1：OPAx189 输出级（DC 轨版——已知会闩锁，见下） |
| `tia_composite_opa189_ss.net` | 例 1 软启动变体（±18V PWL 缓升） |
| `fft_check.net` | FFT/.four 验证（1kHz 正弦电流输入） |

> `OPAx189.lib` / `TL431_AVG.LIB` 曾在本目录但**已移出仓库**（厂商模型不分发），
> 获取方式见上方「模型获取」。

## 验证结果（LTspice 26.0.2）

| 检查项 | 结果 |
|---|---|
| ADA4530-1 单独 TIA | ✓ 50pA×100M = -4.983mV（偏置 20fA 可忽略） |
| OPAx189 单独 TIA | ✓ -12mV（含自身 70pA 偏置 → 信号+偏置精确闭合） |
| E 源基线 | ✓ -4.978mV |
| **例 2 复合（ADA4700-1）** | ✓✓ 失调 -0.7mV + 阶跃 -5.0mV = -5.7mV，闭环全部正确 |
| 例 1 复合（OPAx189） | ⚠ 宏模型在缓冲拓扑有过驱闩锁倾向（见下），软启动版缓解 |
| FFT/.four | ✓ 机制全通：谐波表/THD 输出到 log；测量窗须弃稳定段 |
| **带宽（.ac）** | ✓ 跨阻 105dBΩ(178MΩ)；含伺服时 -3dB=1.41Hz（低频受伺服耦合，真实行为） |
| **噪声（.noise）** | ✓ 输出：57.9µVrms（0.1Hz-1MHz）；**等效输入电流噪声：12.9 fA/√Hz（= 1.00× Rf 热噪声地板，运放贡献可忽略）**；0.1-10Hz 积分 43.3 fArms |
| **蒙特卡洛（.step）** | ✓ 10 样本 Rf±1%/Cf±10% → σ=28.5%（mean -4.70mV，3σ=4.03mV） |

测量闭环的通用经验已整理至 。

## 踩坑实录（对写网表的人有用）

1. **GWL 架构宏模型过驱动闩锁**：OPAx189（GWL 架构）在上电/大幅过驱后输出级
   可能闩锁在 +710V（宏模型输出不受轨限制）。解法：±18V 轨 PWL 软启动 +
   SJ 保护二极管（见 2）。ADA4700-1 模型无此问题。
2. **输入共模越限触发闩锁**：SJ 越过 OPAx189 输入共模上限（±16V）→ 输入级
   关断 → 闩锁。解法：Dprot1/2 钳位到 ±10V 局部轨（真实 TIA 设计标配）。
3. **伺服电压注入陷阱**（v1/v2 教训）：把校正电压注入 A2 同相端会被
   噪声增益 1+Rf/Rint（=10001）放大到饱和——TIA 的伺服必须用**电流注入**
   （大电阻）或干脆用缓冲复合（v3 拓扑）。
4. **`.options plotwinsize=0` 必须写进网表**（LTspice 默认有损压缩 raw）。
5. **`.meas` 引用不存在节点会静默跳过整个瞬态分析**（LTspice 26 行为），
   .meas 全部在给 DC 工作点求值——网表要干净。
6. **.include 位置**：放网表头部；放尾部时子电路解析可能失败。
7. **GDR 引脚（ADA4530-1 pin 6）**：防护驱动输出，不要用小电阻短接到地。

## FFT/.four 技巧

- **先 `.options plotwinsize=0`**：压缩有损，FFT 谱会有伪谐波
- **弃稳态前段**：`.four` 默认取最后 N-Period=1 个基波周期——本例 5ms 里
  含伺服稳定段，THD 数字失真（163228% 是稳定瞬态主导，非真实失真）；
  正确做法：先仿真到稳态（或 `.tran` 加长）+ 整周期采窗
- 批量模式 `.four` 结果写 `.log`（DC 分量/基波/2..9 次谐波/THD 全表）
- `.meas ac` 可测任意频点：`WHEN v(out)=0.707` 找 -3dB、`FIND v(out) AT=1k`

测量闭环的通用经验已整理至 [docs/measurement-playbook.md](../../docs/measurement-playbook.md)（17 条实测踩坑 + 工具清单）。

## 运行

```bash
cd examples/tia-ada4530-composite
"<LTspice>/LTspice.exe" -Run -b tia_composite_ada4700.net
grep -i "out_" tia_composite_ada4700.log
```
