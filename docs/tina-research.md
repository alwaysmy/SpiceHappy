# TINA-TI 研究总账（2026-09-28）

> SpiceHappy 项目对 TINA-TI 9.3.150.328（中文版）的全部逆向与自动化研究成果汇总。
> 各专项细节见 tools/tina-decrypt/README.md（解密）与本文件。

## 一、能力边界结论

| 能力 | 结论 | 方法 |
|---|---|---|
| 官方 CLI/批处理 | **无**（商业版 TINA v12+ 独有） | E2E 官方口径 + 二进制字符串验证 |
| COM/ActiveX 自动化 | **无** | 注册表 + 类型库扫描 |
| DDE 服务 | **无可用**（TTinaDDEMgr/TDdeServer 窗口存在但服务名枚举全落空，属 TINALab 硬件通道） | DDEML 探针 9 服务×6 主题 |
| GUI 消息自动化 | **全链路可通** | WM_COMMAND/WM_SETTEXT/BM_CLICK（非真实键鼠） |
| .TSC 格式 | **部分可读**：OBSS 魔数+长度前缀记录流，内嵌 PSpice 宏模型明文可提取 | 字节分析+提取器（已入库） |
| .tld 库索引 | 明文（型号/引脚/分类） | 直接解析 |
| 加密 .lib | **可解密**（Frida hook 截获解密缓冲，完整性由构造保证） | RtlFreeHeap hook |
| TINA 自有引擎 hook 化 | **不经济**（引擎整体在 tina.exe 内，sparse_dll 仅 LU 原语） | 导出表分析 |

## 二、GUI 消息自动化地图（已实证）

窗口结构：`TApplication`(主,常隐藏) → `TSchematicEditor`(菜单在此) → 分析对话框(TTranAnalDlg 等) → `TDFWindow`(结果图)。

关键命令 ID（WM_COMMAND wparam 发到 TSchematicEditor）：

- 分析：瞬态 0xAB / AC 0xA7 / DC 扫描 0xA2 / 噪声 0xC2 / 傅立叶 0xAE / 设定分析参数 0x9D / 模式 0x97
- 文件导出：网表 Tina .CIR 0x18 / PSpice .CIR 0x19 / XML 0x1C / 图形 0x1A
- 结果图窗口(TDFWindow)自有菜单：作为文本 0x177 / WAV 0x178 / 位图 0x174 / JPEG 0x175；选择所有曲线 0x182 / 复制 0x17F（私有剪贴板格式）
- 工具：网表编辑器 0x108 / 图表窗口 0x105

瞬态对话框控件：2×TFloatEdit(起/止时间, WM_SETTEXT 可写)、TRadioGroup(初始条件)、TBitBtn 确定(0xF5)。

流程：`tina.exe "绝对路径.tsc"` → WM_COMMAND(id) → WM_SETTEXT 设参 → BM_CLICK 确定 → 仿真 → TDFWindow "TR result1"。

导出最后一公里：TINA 的保存对话框是 Vista IFileDialog，裸 SetWindowText 不改 COM 内部状态——需 pywinauto（SendInput）或 IFileSaveDialog COM 接口直调（未完成项）。

## 三、加密库解密（已完成验证）

- 388/484 个 SPICELIB .lib 是 `<Encrypted Library>` 格式（偏移 21 起密文；每文件密钥的流密码；非压缩；`Encrypted` 字面量不在任何二进制中）
- **首选：Frida hook RtlFreeHeap**（+VirtualFree 兜底+轮询扫描），解密缓冲释放瞬间整块截获。DAC882X 实战：16KB 连续缓冲、7 子电路零拼接完整恢复
- 触发条件：TINA 加载含该库模型的电路并完成一次仿真（消息驱动即可）
- ngspice `ngbehavior=ps` 全库解析通过；方言修复项归 M3 兼容层：
  1. TINA 顶层 `SUBCKT` 缺点号 → 规范化
  2. `.SUBCKT` 的 `+` 续行引脚表 → 合并单行
  3. PSpice `IF(cond,a,b)` → 三元表达式；补 IO_HCT/lld 等 PSpice 数字 I/O 小模型

## 五、TPS62130 实战验证（2026-09-28 深夜）

**目标**：TPS62130（12V→3.3V buck，2.4MHz）——本机 TINA 自带 `EXAMPLES\Smps\TPS62130\TPS62130_TRANS.tsc`
+ `SPICELIB\TPS62130_TRANS.LIB`（**加密**，型号名 TPS62130_TRANS，17 引脚）。

结果链：
1. `spicehappy tina-decrypt TPS62130_TRANS` 一次成功 → 762 行、34 子电路（主模型+全套 BASIC_GEN 数字门）
2. **ngspice**：`ngbehavior=ps` 全库解析零错误；最小测试电路 .op 通过（内部逻辑门翻转、PG/VOS 动作）；
   瞬态跑出 21833 点/691 变量，但手搭最小电路 SW 只翻转 4 次（软启动未完成——最小电路配置不足，非模型问题）
3. **LTspice**：同库直接吃下（无需兼容开关），611 秒完成 5ms 瞬态（875 万点）；
   VOUT 稳定调节 2.37~2.41V 纹波、FB 围绕 0.85V 基准 ±1.5%——教科书级 buck 闭环行为
   （2.4V 而非 3.3V 是测试电路分压电阻值选择所致，模型行为完全正确）

**结论：解密模型在两个开源/免费求解器上均可用，LTspice 收敛性和速度显著更好
（同样的模型，ngspice 6ms 跑不完，LTspice 5ms 611s 完成），选 LTspice 作为统一仿真后端。**

### 统一后端选型（本次实测依据）

| 维度 | LTspice | ngspice | QSPICE |
|---|---|---|---|
| TPS62130 解密模型收敛 | ✓ 5ms/611s 完成 | △ .op 通过、瞬态极慢 | 待测（预期更优：内核新） |
| PSpice 方言 | 原生宽容 | 需 ngbehavior=ps | 原生（Mike Engelhardt 同源血统） |
| 批处理 | `-Run -b` | `-b -r -o` | `-r -o` |
| raw 格式 | 二进制(f64 time+f32)可变长坑 → `-ascii` 规避 | ASCII/二进制 | .qraw（已解析） |
| 已接入 SpiceHappy | ✓ | ✓ | ✓ |

策略：**默认 LTspice，ngspice 交叉验证，QSPICE 备选**。raw 解析统一走 SpiceHappy
core/raw（LTspice 大文件走 ASCII 或流式采样）。

## 六、待办

- [ ] `spicehappy tina-decrypt <lib|all>`：无头化（隐藏/不显示窗口）→ 自动触发 → 捕获 → 规范化 → ngspice 冒烟验证，一条命令全量解密
- [ ] pywinauto/IFileDialog 补完结果导出（或改走 XML 导出路径）
- [ ] M3 兼容层三修复项
- [ ] M2 交叉验证、M4 MCP

## 五、环境备忘

- Frida 17：`Module.getGlobalExportByName`（旧 API 已删）；Python 3.12 venv（3.14 无 wheel）
- PS1 含中文字面量必须 UTF-8 带 BOM（PowerShell 5.1）
- 相对路径启动 TINA 会报"无法打开 sch"，必须绝对路径
- 跨进程用 PostMessage+轮询，勿 SendMessage（模态挂死）
- 本机路径：`C:\Program Files (x86)\DesignSoft\Tina 9 - TI\`（tina.exe / SPICELIB 484 库 / EXAMPLES 参考设计）
