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
