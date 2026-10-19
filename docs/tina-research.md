# TINA-TI 逆向与自动化研究（2026-09-28，2026-10-19 更新）

> TINA-TI 专项：能力边界、GUI 消息自动化、加密库解密。项目整体架构与求解器
> 选型见 [architecture.md](architecture.md)。
>
> **★ 当前结论（2026-10-19）**：TINA 加密 `.lib` 已**纯静态解密**，不再需要
> TINA 运行时、Frida 或窗口。`pt = Blowfish-CBC-decrypt(ct)`；密钥 =
> `RIPEMD-256(镜像内 40B 常量 @ RVA 0x58FAD0)`；IV = `0x864D93CD4B27E92D`；
> 21B 文件头后按 8B 对齐，尾部不满块用 DEC 引擎的 **CFB8 收尾**。
>
> 主线实现：`src/core/tina/blowfish.ts`、`ripemd256.ts`、`static-decrypt.ts`
> （纯 TS，零 Python 依赖）；CLI 为 `spicehappy decrypt` 与
> `spicehappy tina-decrypt`。分析档案（Ghidra 静态链、旧模型
> `G(x)=D(x)^x` 的等价关系、失败归因）见 TINA-RE 仓库
> `docs/findings.md §13/§18.1`。

## 一、能力边界结论

| 能力 | 结论 | 方法 |
|---|---|---|
| 官方 CLI/批处理 | **无**（商业版 TINA v12+ 独有） | E2E 官方口径 + 二进制字符串验证 |
| COM/ActiveX 自动化 | **无** | 注册表 + 类型库扫描 |
| DDE 服务 | **无可用**（TTinaDDEMgr/TDdeServer 窗口存在但服务名枚举全落空，属 TINALab 硬件通道） | DDEML 探针 9 服务×6 主题 |
| GUI 消息自动化 | **全链路可通**（可无头：窗口移出屏幕） | WM_COMMAND/WM_SETTEXT/BM_CLICK |
| .TSC 格式 | **部分可读**：OBSS 魔数+长度前缀记录流，内嵌 PSpice 宏模型明文可提取 | 字节分析+提取器（已入库） |
| .TSM 宏容器 | **可读**：OBSS 明文容器，提取 `.SUBCKT..ENDS` 网表 | `src/core/tina/tsm.ts` |
| .tld 库索引 | 明文（型号/引脚/分类） | 直接解析 |
| 加密 .lib | **可解密（纯静态 Blowfish-CBC）**；Frida 截获仅作历史/兜底 | `src/core/tina/static-decrypt.ts` |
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

## 三、加密库解密

### 当前路径：纯静态 Blowfish-CBC（2026-10-19 起）

- 文件 = `<Encrypted Library>\n\r`（21B 头）+ 密文
- 密钥 = `RIPEMD-256(镜像内 40B 常量串 @ RVA 0x58FAD0)`；IV 为常量
- 整块区 = 标准 **Blowfish-CBC**：`pt_b = D(ct_b) XOR ct_{b-1}`
- 尾部不满 8B = DEC 引擎 **CFB8 字节流收尾**：`P* = C* XOR E(上一密文块)[0:len]`
  ——“直通”假设曾导致 22/388 库尾部 `.ENDS` 丢失，2026-10-19 实证修正
- 覆盖：SPICELIB **388/388** 加密库全部解密成功；DAC882X 与运行时地面真值
  11626/11626 逐字节一致
- 实现：`src/core/tina/`（纯 TS）；Node 的 OpenSSL 3 已移除 `bf-*`，因此
  Blowfish 为项目内实现，π 常数取自镜像全局并与 pycryptodome 对拍
- CLI：
  - `spicehappy decrypt <file>` —— 按文件头自动路由；TINA → 纯静态
  - `spicehappy tina-decrypt <model|all|file.lib>` —— 型号/全量/直接文件路径
    （型号按 SPICELIB 文件名匹配；别名如 DAC8820 → DAC882X.LIB 请用文件路径或 `all`）
  - `.TSM`（OBSS 明文容器）由 `decrypt` 自动识别并导出 `.SUBCKT..ENDS` 网表
  - `tina-decrypt --check`：长度不变式 + `.SUBCKT/.ENDS` 配平 + 单行文本纯度；
    `--allow-known` 把 TINA 9.3.150 的 4 个文件本体异常（TPS40055_TRANS /
    UC1901_TRANS / UC1901_AVG / TPS61020_AVG）降级为 warning。
    `all --check --allow-known` 实测 485 libs / 4 warnings / 0 fail。

### 历史：Frida 截获（2026-09 方案，现仅兜底）

> 以下内容保留为逆向过程与 Frida 兜底链的说明；日常解密不需要它。

- SPICELIB 484 个 `.tld` 中 388 个正文加密（`<Encrypted Library>` 头，偏移 21 起密文；非压缩）
- TINA **加载电路时即解密**所用模型库（无需跑仿真），解密明文整块驻留进程内存
- **Frida 挂 `RtlFreeHeap`**（+`VirtualFree` 兜底+轮询扫描）在解密缓冲释放瞬间整块截获
- 无头化：窗口移出屏幕（`SetWindowPos -32000,-32000 + SWP_NOACTIVATE`）；
  勿用 `ShowWindow` 硬拦（会卡死 Delphi 启动链）；用 `PostMessage`+轮询，勿 `SendMessage`
- 触发电路映射：扫描 TINA 自带 1482 个示例 `.TSC` 的内嵌模型名 → `model_map.json`，
  349/388 加密库有现成触发电路；剩余 39 个原本需造触发电路
  ——**静态解密路径已不再需要触发电路**
- 规范化（仅历史产物）：顶层 `SUBCKT` 补点、`.SUBCKT` 续行合并、
  PSpice `IF(cond,a,b)` → ngspice 三元表达式

### 验证案例

| 模型/目标 | 结果 |
|---|---|
| DAC8820（DAC882X.lib，7 子电路） | 静态解密 11626/11626 字节与运行时捕获一致 |
| TPS40140 加密库 | `decrypt` / `tina-decrypt` 端到端通过 |
| UA741.TSM | 提取 32 行 `.SUBCKT..ENDS` 网表 |
| TPS62130_TRANS（buck，762 行 34 子电路） | Frida 时代双求解器仿真验证（见 architecture.md） |

## 四、环境备忘

- 静态解密：无额外依赖（纯 TS）；建议 Node ≥20
- Frida 兜底：Frida 17（`Module.getGlobalExportByName`，旧 API 已删）；
  Python 3.12 venv（3.14 无 wheel）
- PS1 含中文字面量必须 UTF-8 带 BOM（PowerShell 5.1）
- 相对路径启动 TINA 报“无法打开 sch”，必须绝对路径
- TINA-TI 本机路径：`C:\Program Files (x86)\DesignSoft\Tina 9 - TI\`

## 五、待办

- [x] 388/388 加密库纯静态解密（替代原“剩余 39 库触发电路”计划）
- [x] `.TSM`（OBSS 宏容器）解析与网表导出
- [x] 私有模型转换原型：`tools/tina-private-convert/` 把 `Y`+COMP/COMP_GR/AMPLI 映射为
      `E` 行为源子电路，B 类 9 个跨库名由 `TINA_SMPSM.lib` 内联；`TPS61020_AVG.lib`
      完整转换并通过 ngspice，`TINA_SMPSM.lib` 子集可用；VCO/CNTN 与
      `TPS40055_TRANS` 损坏区 fail-closed（报告 `audit/exec/research-private-model-conversion.md`）。
- [x] 转换 CLI 产品化（v0.8.0）：`spicehappy models convert <file.lib> [-o dir]
      [--dialect pspice|ngspice] [--smpsm TINA_SMPSM.lib] [--on-unsupported reject-file|warn] [--json]`
      —— 子进程调用 bundled 离线 Python 工具，输出网表 + 报告（blocks/rejected/warnings）；
      Python 解析 `config.python` / env `SPICEHAPPY_PYTHON` / PATH；默认 fail-closed
      （不可转换→非零退出、不写网表），`warn` 才写可转换子集并明确列 rejected。
      实测 `TPS61020_AVG.lib` 8/8 块（pspice + ngspice 方言），回归 `tests/models-convert-cli.test.ts`。
      剩余：VCO 行为模型或原厂 PSpice 替代、PSpice 商业版回归。
- [ ] M3 兼容层：PSpice 数字 IO 小模型（IO_HCT/lld 等）补齐——这些是 TINA
      仿真时运行时注入的，解密库里没有；对公开 PSpice 模型同样是需求
- [ ] TPS61376 完整启动验证（长算力后台任务）

## 六、解密入口逆向（2026-09-29 起；已被纯静态解密切面取代）

> 结论先行：真正的解密入口链 = `0x171084（TSC 解密入口）→ 工厂 →
> TCipher_Blowfish（委托 TProtection→哈希层）`，最终落地为**标准
> Blowfish-CBC**（密钥 = RIPEMD-256(40B 常量)，IV 常量）。以下为过程记录。

- **tina.exe 磁盘文件加壳**（代码节 VSize 0x60b000 ≈ 3× RawSize，磁盘字节伪随机）——静态反汇编无效；必须运行时 dump
- 已完成：内存映像 dump 工具（tests/probes/dump_module.py → tina_mem_dump.bin 31.5MB，运行时已自解密，反汇编有效）
- RtlFreeHeap 截获点回溯（DAC8820 解密释放链）：`tina.exe+0x9a86`(堆封装) → +0x5a0d3d → +0x59b035 → **+0xb5efb**(`call [ebp-0xc]` 动态分发) → +0x52b88e
- 文件访问事实（watch_all_files）：DAC8820 加载全程 **.LIB 零打开**，仅 .TLD 索引（全库 1940 次）→ **密文内嵌 TSC**；且 TSC 无大密文块/无 base64 长串 → 密文按“每行一记录”分散存储（解释 16KB 一次性拼接缓冲）
- S-box 扫描：99 个 256B 置换候选（含误报），待引用分析过滤
- 网表编译路线证伪：`.include` 加密 .LIB 报“无效器件: <ENCRYPTED”——网表路径不解密，宏向导才是官方 .LIB 解密入口（向导自动化未走通：跨进程 BM_CLICK/Enter 均不翻页）
- spice-crypt v3（镜像 vendored）：PSpice 全 6 加密模式支持，TPS61376 一步解密成功
