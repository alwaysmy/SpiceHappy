# TINA-TI GUI 自动化配方（2026-09-28 实证）

状态：五步全通到「另存为」对话框，仅最后一步保存提交待用 pywinauto 完成。
所有结论在 TINA-TI 9.3.150.328（中文版）+ Windows 11 实测。

## 已实证的完整链路

```
1. 启动加载    tina.exe "C:\abs\path\file.tsc"   ← 必须绝对路径，相对路径报"无法打开"
2. 主窗口      TApplication 标题="TINA"（隐藏主窗）+ TSchematicEditor "xxx - 原理图编辑器"
3. 开分析对话框  WM_COMMAND(cmd_id) → TSchematicEditor 窗口
4. 设参数      WM_SETTEXT 到 TFloatEdit 控件（读回验证）
5. 运行        BM_CLICK (0xF5) 到 TBitBtn "确定" → 仿真执行 → TDFWindow "xxx - TR result1" 出现
6. 导出触发    WM_COMMAND(0x177) → TDFWindow → 弹两级对话框："Save diagram1" → "另存为"
```

## 关键命令 ID（原理图编辑器菜单）

| 功能 | ID |
|---|---|
| 分析→瞬时现象（Transient 对话框） | 0xAB |
| 分析→交流传输特性（AC） | 0xA7 |
| 分析→直流传输特性（DC sweep） | 0xA2 |
| 分析→噪声分析 | 0xC2 |
| 分析→傅立叶级数 | 0xAE |
| 分析→设定分析参数 | 0x9D |
| 分析→模式 | 0x97 |
| 文件→导出→网表 Tina *.CIR | 0x18 |
| 文件→导出→网表 PSpice *.CIR | 0x19 |
| 文件→导出→XML | 0x1C |
| 文件→导出→图形文件 | 0x1A |
| 工具→网表编辑器 | 0x108 |
| 工具→图表窗口 | 0x105 |

结果图窗口（TDFWindow）自有菜单：
- 文件→导出→**作为文本** [0x177] / WAV [0x178] / 位图 [0x174] / JPEG [0x175]
- 编辑→选择所有曲线 [0x182] / 复制 [0x17F]（私有剪贴板格式，非文本）

## 瞬态对话框控件（TTranAnalDlg「瞬时分析」）

- 2× TFloatEdit：起始时间(0) / 结束时间(10m) — WM_SETTEXT 可写
- TRadioGroup：计算操作点 / 使用初始条件 / 零初始值
- TCheckBox 绘制激励；TBitBtn：确定 / 取消 / 帮助

## 踩过的坑

1. **相对路径不解析** → "无法打开 sch" 弹窗；必须绝对路径
2. **PS1 脚本中文乱码** → PowerShell 5.1 按 ANSI 读无 BOM 的 UTF-8，中文字面量全毁；必须 UTF-8 **带 BOM**，或用 char code 匹配
3. **GetMenu 返回空** → 菜单不在 TApplication 窗口，在 TSchematicEditor（子窗）上
4. **DllImport 缺 CharSet=Unicode** → W 系 API 全部失灵
5. **SendMessage 跨进程可能挂死**（模态循环）→ 用 PostMessage + 轮询
6. **另存为是 Vista 风格 IFileDialog** → 裸 SetWindowText 只改显示不改内部 COM 状态，BM_CLICK/IDOK/Enter 三种提交都不落盘 → 需要 pywinauto 的 set_focus + type_keys（SendInput 真实键盘）完成最后一步

## 下一步（M2.5 落地建议）

用 pywinauto 重写整条链（它原生处理 VCL + IFileDialog）：

```python
from pywinauto import Application
app = Application(backend='win32').start(r'...\tina.exe "abs\file.tsc"')
app.window(class_name='TSchematicEditor').send_keystrokes(...)
dlg = app.window(class_name='TTranAnalDlg')
dlg.window(class_name='TFloatEdit', found_index=1).set_edit_text('5m')
dlg['确定'].click()
result = app.window(class_name='TDFWindow')
result.menu_select('文件->导出->作为文本(T)')
save_dlg = app.window(title='另存为')
save_dlg.window(class_name='Edit').set_edit_text(out_path)  # pywinauto 走 SendInput
save_dlg['保存(&S)'].click()
```

## 现成图运行（2026-09-29 打通）

**`tools/tina-run/tina_run.py`** —— 驱动现成 .TSC：打开 → 跑分析 → 导出网表/结果。

```bash
.venv-frida/Scripts/python.exe tools/tina-run/tina_run.py \
    --tsc circuit.tsc --export out.cir \
    [--analysis 0xA7] [--export-cmd 0x19] [--export-target editor|result] \
    [--dialog-title 导出文件]
```

实测：DAC8820 参考设计 → PSpice 网表（6234B，52 器件，含 .AC/.TRAN 指令与 .LIB 引用）。

### 只导出（不跑分析）

```bash
spicehappy tina-export circuit.tsc -o outdir
```

内部用 `tina-run --analysis none --export-cmd 0x19`，然后：

- `circuit.tina.cir`：TINA 原始 PSpice 导出（保留全部 `.LIB`/`.PROBE`）
- `circuit.normalized.cir`：注释标题、去 `.PROBE`、去 TINA `.LIB`
- `circuit.<analysis>.cir`：每个 `.AC/.TRAN/.DC/...` 一份单分析网表
  （LTspice 不接受一份网表里多个分析）
- `circuit.manifest.json`：分析列表、移除行、warning

实测 `Cload Compensation_3.TSC`：导出得到 `.AC/.TRAN/.DC` 三份，
`tran1.cir` 在 LTspice 26 上直接跑通（1125 点）。

### 关键实现要点（三个坑，都踩过）

1. **跨进程 SendMessage 对 Delphi 对话框无效** —— `SetWindowText` + `BM_CLICK` 从外部进程
   发过去，编辑框显示变了但内部状态没变，文件不落盘。**必须在 TINA 进程内执行**
   （Frida 注入脚本 `tina_dialog_answer.js` 只做这一步）。
2. **Frida 脚本里所有窗口操作必须放进 `setTimeout`** —— `script.load()` 返回前同步阻塞在
   `SendMessageW` 上，会被 TINA 的模态消息循环拖死（`TransportError: timeout`）。
3. **Frida 里直接调 `EnumWindows` 会访问冲突** —— 回调线程上下文不对。窗口查找/命令发送
   交给 Python ctypes（稳定），Frida 只保留"进程内点击"这一必需能力。混合方案最可靠。

### 分工总结

| 环节 | 实现 | 原因 |
|---|---|---|
| 打开 .TSC | `frida.spawn([tina, tsc])` | 需要 spawn 期注入 |
| 窗口移出屏幕 | Python ctypes `SetWindowPos` | 简单可靠，无焦点抢占 |
| 发分析/导出命令 | Python ctypes `PostMessage` | 异步，不会阻塞 |
| **文件对话框填名+保存** | **Frida 进程内** | 跨进程对 Delphi 无效（坑 1） |
| 等结果落盘 | Python 轮询 | 简单 |

### 与 LTspice 现成图的对比

| | LTspice | TINA-TI |
|---|---|---|
| 现成图格式 | `.asc` | `.tsc` |
| 运行方式 | `LTspice.exe -Run -b x.asc`（原生支持） | 消息驱动 + Frida（本工具） |
| 是否需要 Frida | 否 | **是**（对话框交互） |
| 导出 | 自动产 .raw/.log（无需对话框） | 需答文件对话框（本轮解决） |

## 静默运行：实测结论（2026-09-29 收尾）

**目标**：TINA 运行过程对用户不可见、不抢焦点。

**结论：解密路径已达标；导出路径只做到"快速闪过"（用户已接受，不再深究）。**

### 两条路径的窗口策略差异（根因）

| 路径 | 能力要求 | 可用策略 | 实测结果 |
|---|---|---|---|
| **解密**（tina-decrypt） | 只需读内存，无需与窗口交互 | `alpha=0` 全隐形 + `WS_EX_NOACTIVATE` + 位置钳制 | ✅ **0 次用户可见窗口、0 次焦点抢占**（连跑 3 次稳定） |
| **导出**（tina-run） | 需点击文件对话框 | **不能用 alpha=0**（layered 全透明窗口会干扰输入处理，实测导出失败） | ⚠️ 窗口闪一下即被移出屏幕（用户已接受） |

关键机制（解密路径）：
1. **零延迟隐形**：在 `ShowWindow` 的 hook 内**同一次调用**里设 `WS_EX_LAYERED|WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW` + `SetLayeredWindowAttributes(alpha=0)` —— 不能等外部轮询（实测 8ms 轮询会让窗口暴露 50ms）
2. **顶层判定必须用 `WS_CHILD` 位**，不能用 `parent.isNull()` —— 实测 `TSchematicEditor` 创建时带 parent（owned 窗口），用 parent 判断会漏掉它（这是"窗口闪现 350ms"的根因）
3. **`alpha=0` 只解决可见性，不解决焦点** —— 焦点靠 `WS_EX_NOACTIVATE`（创建时加）+ `SetForegroundWindow`/`SetActiveWindow`/`BringWindowToTop`/`SwitchToThisWindow` 拦截
4. Python 侧 3ms 看门狗作保险层（实测在解密路径上**零出手**，说明 Frida hook 已足够）

### 验证工具（可复现）

```bash
# 硬门禁验证（G1 零可见窗口 / G2 零焦点抢占 / G3 产物完整 / G4 无残留）
.venv-frida/Scripts/python.exe tests/probes/verify_quiet.py

# 用户视角验证（独立观察线程 10ms 采样两条生产路径）
python tests/probes/verify_user_perspective.py
```

关键文件：
- `tools/tina-run/tina_quiet.js` —— 静默 hook（解密路径用）
- `tools/tina-run/tina_quiet.py` —— Python 看门狗（保险层）
- `tools/tina-run/tina_hide.js` —— 轻量 hook（导出路径用）

### 未能做到的部分（诚实记录）

**完全无窗口运行 TINA 导出路径未实现**（解密路径已于 2026-10-19 纯静态化，不再涉及窗口），尝试过并失败的方案：
- 全隐藏窗口（`SW_HIDE`）→ 破坏 Delphi 异步加载，解密缓冲不完整（只捕到 8192B 索引块，缺 16384B 完整库文本）
- 剥离 `WS_VISIBLE` → 同样破坏内部状态判断
- 在 `NtUserSetWindowPos` / `SetWindowPos` / `MoveWindow` / `SetWindowPlacement` / WndProc 五层拦位置 → 仍被 `SC_MAXIMIZE`（最大化窗口由窗口管理器锁死位置）绕过

**彻底解决需要**：逆向 TINA 的初始化/解密逻辑直调（见下节"直调路线"），或接受当前"闪一下"。

## 直调路线评估（DLL 路线已排除）

**DLL 调用路径：不可行（已实证）**

| DLL | 导出内容 | 能否做 SPICE 仿真 |
|---|---|---|
| `sparse_dll.dll` | 11 个矩阵原语（`_SMPcLUfac`/`_SMPcSolve`/`_SMPmakeElt`） | ❌ 只有 LU 分解/求解，无器件模型、无网表解析、无时间步进 |
| `tinaintf.dll` | 269 个导出，全是 TINALab 硬件接口 | ❌ 无关 |
| `vhdl_dll.dll` / `vhdl_dll2.dll` | VHDL/AVR/ARM 数字仿真 | ❌ 数字域 |
| `env.dll` / `Roboex32.dll` | 授权 / 文件引擎 | ❌ 无关 |

**SPICE 引擎不在任何 DLL 里，静态编译进 tina.exe。**

**直调解密函数：已被纯静态解密取代（2026-10-17/19）**

> 下面保留的是 2026-09 的探索记录。实际算法已确认 = 标准 Blowfish-CBC
> （key = RIPEMD-256(镜像 40B 常量)，IV 常量，尾部 CFB8）；
> 实现见 `src/core/tina/`，不再需要直调 TINA 函数。以下内容仅作历史记录。

- `tina.exe` **无导出表**（PE Export Directory RVA=0）→ 只能 Frida 进程内调用，不能用标准 `GetProcAddress`
- 已抓到解密缓冲的调用栈：`0x171128 → 0x5a6b46 → 0x597e5d`（都在已解密的内存镜像中）
- **关键发现**：调用栈给的是**返回地址**（调用点之后），不是函数入口 → Frida 拒绝插桩（`unable to intercept`）。
  实际函数头在 `0x17112c`（`push ebp; mov ebp,esp`），`0x171128` 落在前一个函数的 `pop edi; pop esi; pop ebx; ret` 里
- **下一步**（若继续攻）：反汇编 `0x17112c` 及其调用者，定位"路径 → 明文"函数的入口与签名，
  然后在 TINA 正常解密自家库时**热路径劫持**（替换路径参数为目标 .LIB）——
  全局状态天然正确（TINA 已初始化），不需要冷启动直调
- 风险与工作量：函数签名需试错、Delphi 对象调用约定未知；天级工作量，不保证成功

**当前可用方案**：解密走纯静态（无窗口、无 Frida，见 `docs/tina-research.md`）；
`tina-run` 的导出路径仍用 Frida 驱动对话框，接受"窗口闪一下"。
Frida 内存截获仅作为 `tina-decrypt` 的兜底保留。
