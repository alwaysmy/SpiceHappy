# TINA-TI 加密库解密：运行时内存刮取法

状态：**原理验证成功**（2026-09-28）。TI TINA 加密库（`<Encrypted Library>` 头的 .lib，
SPICELIB 484 个 .tld 中 388 个）在 TINA 加载/仿真时以明文形式驻留进程内存，
可用 ReadProcessMemory 无特权刮取并重建模型全文。

## 已验证（DAC8820 / DAC882X.lib 实战）

1. 加载使用加密模型的电路（EXAMPLES/DAC/DAC8820 参考设计）并跑一次仿真
   （WM_COMMAND 0xAB + 确定，见 docs/tina-automation.md）
2. 刮取进程内存中含模型特征串的区域（本目录 memscraper2.cs + scrape_region.ps1）
3. 解密文本以 CRLF 格式片段存在于内存（被 NUL 分块），
   特征锚点：`SUBCKT <型号>  <引脚...>`、体内器件行、`{参数表达式}`
4. 已恢复 DAC8820：完整引脚表+PARAMS、XDAC1 调用、器件主体
   （XU16-XU9 开关阵列、R1-R39 电阻梯、C_R 电容阵列、R_LEAK/R_1/R_2/R_FB/R_OFS
   失调/增益参数网络），见 dac8820_fragments.txt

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
