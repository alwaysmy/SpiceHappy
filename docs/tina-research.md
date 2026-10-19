# TINA-TI 逆向与自动化研究（2026-09-28）

> TINA-TI 专项：能力边界、GUI 消息自动化、加密库解密。项目整体架构与求解器
> 选型见 [architecture.md](architecture.md)。
>
> **★ 2026-10-17 更新（纯静态解密达成）**：加密 .lib 解密已完全离线化，**不再需要 TINA 运行时 / Frida / 窗口**。
> `pt = Blowfish-CBC-decrypt(ct)`；密钥 = `RIPEMD-256(镜像内 40B 常量 @ RVA 0x58FAD0)`；
> IV = `0x864D93CD4B27E92D`（常量；21B 头后按 8B 对齐）。
> **2026-10-19 修正**：尾部不满 8B 的块不是直通，而是 DEC 引擎的 **CFB8 收尾**
> （`P* = C* XOR E(上一密文块)`）；修正后 DAC882X 与地面真值 **11626/11626 逐字节一致**，
> 22 个库尾部的 `.ENDS` 恢复。
> SPICELIB 388 个加密库全部解密成功、文本 ASCII 纯净（仅 `TPS40055_TRANS.LIB` 文件本体孤例）。
> 工具：`python re/tina_static_decrypt.py --all`（产物 → `decrypted-tina/`，不入 git）；
> 自检：`python re/verify_static_decrypt.py`（8 项全 PASS）。
> 完整分析档案（Ghidra 静态链、旧模型 `G(x)=D(x)^x` 的等价关系、失败归因）见 TINA-RE 仓库 `docs/findings.md §13`。

## 一、能力边界结论

| 能力 | 结论 | 方法 |
|---|---|---|
| 官方 CLI/批处理 | **无**（商业版 TINA v12+ 独有） | E2E 官方口径 + 二进制字符串验证 |
| COM/ActiveX 自动化 | **无** | 注册表 + 类型库扫描 |
| DDE 服务 | **无可用**（TTinaDDEMgr/TDdeServer 窗口存在但服务名枚举全落空，属 TINALab 硬件通道） | DDEML 探针 9 服务×6 主题 |
| GUI 消息自动化 | **全链路可通**（可无头：窗口移出屏幕） | WM_COMMAND/WM_SETTEXT/BM_CLICK |
| .TSC 格式 | **部分可读**：OBSS 魔数+长度前缀记录流，内嵌 PSpice 宏模型明文可提取 | 字节分析+提取器（已入库） |
| .tld 库索引 | 明文（型号/引脚/分类） | 直接解析 |
| 加密 .lib | **可解密**（**纯静态 Blowfish-CBC**，2026-10-17；Frida 截获降级为历史/兜底） | `re/tina_static_decrypt.py`（§三） |
| TINA 引擎 hook 化 | **不经济**（引擎整体在 tina.exe 内，sparse_dll 仅 LU 原语） | 导出表分析 |

## 二、GUI 消息自动化地图（已实证）

窗口结构：`TApplication`(主,常隐藏) → `TSchematicEditor`(菜单在此) → 分析对话框(TTranAnalDlg 等) → `TDFWindow`(结果图)。

关键命令 ID（WM_COMMAND wparam 发到 TSchematicEditor）：

- 分析：瞬态 0xAB / AC 0xA7 / DC 扫描 0xA2 / 噪声 0xC2 / 傅立叶 0xAE / 设定分析参数 0x9D / 模式 0x97
- 文件导出：网表 Tina .CIR 0x18 / PSpice .CIR 0x19 / XML 0x1C / 图形 0x1A
- 结果图窗口(TDFWindow)：作为文本 0x177 / WAV 0x178 / 位图 0x174 / JPEG 0x175；选择所有曲线 0x182 / 复制 0x17F（私有剪贴板格式）
- 工具：网表编辑器 0x108 / 图表窗口 0x105

瞬态对话框控件：2×TFloatEdit(起/止时间, WM_SETTEXT 可写)、TRadioGroup(初始条件)、TBitBtn 确定(0xF5)。

流程：`tina.exe "绝对路径.tsc"` → WM_COMMAND(id) → WM_SETTEXT 设参 → BM_CLICK 确定 → 仿真 → TDFWindow "TR result1"。

导出最后一公里：TINA 的保存对话框是 Vista IFileDialog，裸 SetWindowText 不改 COM 内部状态——需 pywinauto（SendInput）或 IFileSaveDialog COM 接口直调（未完成项）。

## 三、加密库解密（已验证 + CLI 化）

> **2026-10-17 状态**：本节描述的 Frida 链路（RtlFreeHeap 截获、触发电路、窗口隐形）
> 已被**纯静态 Blowfish-CBC 解密**取代（见文首更新与 `re/tina_static_decrypt.py`）。
> 以下内容保留为历史过程与兜底方案。

### 原理

- SPICELIB 484 个 .tld 中 388 个正文加密（`<Encrypted Library>` 头，偏移 21 起密文；每文件密钥的流密码；非压缩；`Encrypted` 字面量不在任何二进制中）
- TINA **加载电路时即解密**所用模型库（无需跑仿真），解密明文整块驻留进程内存
- **Frida 挂 `RtlFreeHeap`**（+`VirtualFree` 兜底+轮询扫描）在解密缓冲释放瞬间整块截获——完整性由构造保证（就是 TINA 自己刚用的原文缓冲，无拼接）
- 采样验证：TINA 解析后内存中的碎片化文本只作应急备份（memscraper2.cs）

### 无头化（已验证）

- **窗口移出屏幕**（SetWindowPos -32000,-32000 + SWP_NOACTIVATE）：进程正常跑、不显示、不抢焦点
- 勿用 ShowWindow 硬拦（Interceptor.replace）——卡死 Delphi 启动链
- 用 PostMessage+轮询，勿 SendMessage（模态挂死）

### CLI

```
spicehappy tina-decrypt <model|all>   # 单库或全量（2026-10-17 起：静态优先，Frida 兜底）
spicehappy decrypt <file>             # 统一入口（按文件头路由；TINA → 纯静态）
```

- **纯静态路径（默认）**：`<installDir>/SPICELIB/<MODEL>.lib` 直接解密（标准 Blowfish-CBC，
  无需 TINA/Frida；`re/tina_static_decrypt.py`）。`all` = 批量全部加密库。
- 触发电路映射（下节）仅作为静态不可用时的 Frida 兜底路径保留。

- 触发电路映射：扫描 TINA 自带 1482 个示例 .TSC 的内嵌模型名 → model_map.json，
  **349/388 加密库有现成触发电路**；余 39 个需造触发电路（见下节）
- 规范化：顶层 `SUBCKT` 补点、`.SUBCKT` 续行合并、PSpice `IF(cond,a,b)` →
  ngspice 三元表达式（平衡括号扫描+嵌套递归+容忍 `IF (` 空格）
- 解密产物（厂商版权文本）只留本地不入 git（.gitignore 已挡）

### 触发电路（trigger circuit）是什么

TINA 只解密"当前电路用到的库"。`tina-decrypt` 的原理是：**让 TINA 打开一个
引用了目标模型的电路** → TINA 自动解密该模型 → Frida 截获明文。

- 对 349 个库：直接用 TINA 自带的对应参考设计（如 DAC8820 →
  `EXAMPLES\DAC\DAC8820 ...tsc`），映射存在 model_map.json
- 对剩余 39 个库（没有现成示例引用它们）：需要**生成**一个最小触发电路——
  写一个只含 `X1 <引脚...> <型号>` 一行的 PSpice 网表，用 TINA 的
  "导入 PSpice 连线表"（菜单 id 0x2C）打开。TINA 解析网表时同样要解密模型，
  解密照样被截获。电路本身是否仿真成功无关紧要——只要解析阶段碰到了模型

### 验证案例

| 模型 | 结果 |
|---|---|
| DAC8820（DAC882X.lib，7 子电路） | 16KB 缓冲整块恢复，ngspice 解析零错误 |
| TPS62130_TRANS（buck，762 行 34 子电路） | 一次成功，双求解器仿真验证（见 architecture.md） |

## 四、环境备忘

- Frida 17：`Module.getGlobalExportByName`（旧 API 已删）；Python 3.12 venv（3.14 无 wheel）
- PS1 含中文字面量必须 UTF-8 带 BOM（PowerShell 5.1）
- 相对路径启动 TINA 报"无法打开 sch"，必须绝对路径
- TINA-TI 本机路径：`C:\Program Files (x86)\DesignSoft\Tina 9 - TI\`

## 五、待办

- [ ] 剩余 39 库的触发电路生成 + `all` 全量跑通
- [x] TINA 结果导出（已通过 tina-run 的 Frida 进程内对话框驱动解决）
- [ ] M3 兼容层：PSpice 数字 IO 小模型（IO_HCT/lld 等）补齐——这些是 TINA
      仿真时运行时注入的，解密库里没有；对公开 PSpice 模型同样是需求

## 六、解密入口逆向（2026-09-29 起；2026-10-17 已被纯静态解密切面取代）

> 结论先行：真正的解密入口链 = `0x171084（TSC 解密入口）→ 工厂 → TCipher_Blowfish（委托 TProtection→哈希层）`，
> 最终落地为**标准 Blowfish-CBC**（密钥 = RIPEMD-256(40B 常量)，IV 常量）。以下为过程记录。

- **tina.exe 磁盘文件加壳**（代码节 VSize 0x60b000 ≈ 3× RawSize，磁盘字节伪随机）——静态反汇编无效；必须运行时 dump
- 已完成：内存映像 dump 工具（tests/probes/dump_module.py → tina_mem_dump.bin 31.5MB，运行时已自解密，反汇编有效）
- RtlFreeHeap 截获点回溯（DAC8820 解密释放链）：`tina.exe+0x9a86`(堆封装) → +0x5a0d3d → +0x59b035 → **+0xb5efb**(`call [ebp-0xc]` 动态分发) → +0x52b88e
- 文件访问事实（watch_all_files）：DAC8820 加载全程 **.LIB 零打开**，仅 .TLD 索引（全库 1940 次）→ **密文内嵌 TSC**；且 TSC 无大密文块/无 base64 长串 → 密文按"每行一记录"分散存储（解释 16KB 一次性拼接缓冲）
- S-box 扫描：99 个 256B 置换候选（含误报），待引用分析过滤
- 网表编译路线证伪：`.include` 加密 .LIB 报"无效器件: <ENCRYPTED"——网表路径不解密，宏向导才是官方 .LIB 解密入口（向导自动化未走通：跨进程 BM_CLICK/Enter 均不翻页）
- spice-crypt v3（镜像 vendored）：PSpice 全 6 加密模式支持，TPS61376 一步解密成功
