# TINA-TI 加密库解密：Frida hook 整块截获（首选）+ 内存刮取（备份）

状态：**已验证**（2026-09-28）。TI TINA 加密库（`<Encrypted Library>` 头的 .lib，
SPICELIB 484 个 .tld 中 388 个）在 TINA 加载/仿真时解密为明文缓冲区；
用 Frida 挂 `RtlFreeHeap` 在缓冲区释放瞬间整块截获，**完整性由构造保证**
（就是 TINA 自己刚用过的原文，无拼接、无顺序问题）。

## 首选方案：Frida hook（hook.js + driver.py）

实测（DAC882X.lib）：加载含加密模型的电路并仿真一次（消息驱动：WM_COMMAND 0xAB + 确定），
捕获 16KB 连续缓冲，7 个子电路全部完整闭环
（DAC8820 包装层 / DAC1 主电路 / DAC_SW_0 / DAC_SW0 / DLTCH_P / INV / COMPINVD，7 个 .ENDS）。

```bash
uv venv --python 3.12 frida-env && uv pip install --python frida-env frida frida-tools
# 启动 tina.exe 加载含加密模型的电路，然后：
frida-env/Scripts/python.exe driver.py <pid> 90
# 期间用消息驱动仿真，捕获落盘 frida_captures/
```

三重捕获策略：`RtlFreeHeap`（主力，释放瞬间）+ `VirtualFree`（FastMM 大块）+ 轮询扫描（兜底）。

## 跨求解器兼容性实测（ngspice）

`set ngbehavior=ps`（.spiceinit）后**全库解析通过**——PSpice 数字门
（U_GATE / OR / AND / DLTCH）被自动翻译为 XSPICE 事件驱动模型。
剩余修复项（M3 PSpice 兼容层标准工作）：
1. TINA 顶层 `SUBCKT` 有点缺失，需规范化
2. `.SUBCKT` 续行（`+` 引脚表）需合并为单行（ngspice 不接续）
3. PSpice `IF(cond,a,b)` 函数 → 三元表达式；补齐 IO_HCT / lld 等 PSpice 数字 I/O 小模型

## 备份方案：ReadProcessMemory 刮取（无需 Frida）

无 hook 框架时的退化路径：解析后明文以 CRLF 片段驻留内存（memscraper2.cs +
scrape_region.ps1），按 .tld 锚点拼接。缺点：完整性无法构造性保证，仅应急用。

## 密码学侧写（静态分析结论）

- 密文从偏移 21 开始（`<Encrypted Library>` 19 字节 + LF CR）
- 每文件密钥不同（两库异或无固定密钥流），无短周期重复
- 不是压缩流（raw inflate/zlib 各偏移均失败）
- models.exe 是 7zSFX 安装器，与加密无关（误线索）
- `<Encrypted` 字面量不在任何 TINA 二进制中（运行时构造或分段比较）

## 完成全自动解密 CLI 的剩余工作（按优先序）

1. **补全片段拼接**：多锚点刮取（每个 .tld 的 SUBCKT 行做锚）+ 按 .tld 引脚序
   校验排序；或单次仿真触发多个库后全堆刮取
2. **验证闭环**：重建的 .lib 喂 LTspice/ngspice 跑通 → 特征与 TINA 仿真结果比对
3. （可选）**Frida hook**：直接挂钩解密函数拿完整缓冲区，替代片段拼接；
   或从密钥流+已知明文对推导流密码结构（RC4 变体假设待验）
4. 集成为 `spicehappy tina-decrypt <lib|all>` CLI

## 授权与用途

仅用于互操作目的处理已合法获得的模型（17 U.S.C. §1201(f)、
欧盟软件指令第 6 条同款理由），与 spice-crypt 项目同一法律框架。
