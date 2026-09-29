# 测试夹具（fixtures）

## 保留的文件及来源

| 文件 | 用途 | 来源 | 版权 |
|---|---|---|---|
| `drv632.tsc` | 测试 `.TSC` 解析（VCVS 宏提取） | TI TINA-TI 参考设计（公开分发） | DesignSoft / TI |
| `tps40140.tsc` | 测试 `.TSC` 解析（MOSFET 子电路体提取） | TI TINA-TI 参考设计（公开分发） | DesignSoft / TI |
| `noise/` | 噪声分析 raw 样本 | 本项目用 LTspice 生成 | 本项目 |

这两个 `.tsc` 是**格式解析测试**的最小必要样本——测试直接读它们的二进制结构
（`OBSS` magic、内嵌 PSpice 宏文本）。移除后 `tests/tina-tsc.test.ts` 会失败。

它们不在"厂商模型不分发"的约束内（该约束针对的是**可用于仿真的模型库**，
避免随工具分发可运行的厂商模型）；此处仅作为**解析器测试输入**，不参与任何仿真。

## 已移除（不再入库）

| 文件 | 移除原因 |
|---|---|
| `dac8820.tsc` | 无任何引用（孤儿）；820KB |
| `tps40140_tina-ti_transient_reference_design.tsc` | 与 `tps40140.tsc` 字节完全相同（重复） |

## 相关规则

厂商模型 / 解密产物不入库，见 `.gitignore` 的"厂商模型 / 解密产物"段与
`docs/DEVELOPMENT.md` §6。示例电路需要的模型由使用者本地获取：

- **TI 公开模型**（如 OPAx189）：从 ti.com 下载（例：OPAx189 → SBOMAE9）
- **TINA 加密库**（如 TL431_AVG）：`spicehappy tina-decrypt <型号>` 从本机 TINA 安装目录提取
- **LTspice 自带模型**：随 LTspice 安装，无需获取
