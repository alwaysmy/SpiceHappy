# TINA 解密工程进度总览

> 目标：纯静态解密 TINA-TI 加密库（388 个 SPICELIB\*.lib）→ 自己的 CLI；
> 后续 SPICE 引擎剥离。详尽过程见 BATTLELOG.md（七轮作战记录，16+ 提交）。
> 最后更新：2026-10-01（第三十二轮，解密模型终局破译，见 BATTLELOG 末段）

## 一、已确立的成果（全部实验实证）

### 密码算法（完整重建，含往返自检）
**TEA 变体**（加密 0x16cf5c / 解密 0x16cfb4，vtable @ RVA 0x16a43c）：
```c
// 加密: sum=0; 重复 rounds 次:
//   sum += 0x9E3779B9;
//   v0 += ((((v1<<4)+k0) ^ v1) + sum) ^ ((v1>>5)+k1);
//   v1 += ((((v0<<4)+k2) ^ v0) + sum) ^ ((v0>>5)+k3);
// 解密为镜像逆运算（sum 从 δ*rounds 递减）
// 注意与标准 TEA 的差异：(A^v1)+sum)^B 而非 A^(v1+sum)^B
```
参数：块 8B / 密钥 16B（4 dword）/ **rounds = clamp(n, 16, 32)**（0x16cef8 实证）。
密钥指针在密码器对象 +0x38，rounds 在 +0x40（TEA 函数汇编直读）。

### 模式与密钥性质（文件层）
- **ECB 模式 + 全局密钥**：TPS622xx 家族 8 文件密文前 8B 完全相同、后续各异
  （相同声明明文头 → 相同首块密文）。388 库首 8B 呈分组重复（最大组 21 文件，
  分组 = 声明版本分组）。
- **一个密钥可解全部 388 库**（CLI 无需密钥派生逻辑）。
- 文件格式：21B 头 `<Encrypted Library>\n\r` + 密文体（高熵）。

### 解密调用链（全语义）
```
0x171084（入口）: 8B种子([容器+0x40..47]) → 全局 0xa64318
  → 0x170bfc（工厂）创建密码器 → [容器+0x38]
  → call [密码器vtable+0xc]（TEA 解密; 参数: 流数据/Result槽/剩余长度）
```
密钥**不驻留内存**（多份全量 dump 扫描无明文形态）→ **解密瞬间由 8B 种子扩展成
16B，用完即弃**。扩展点在 0x16acd8 创建链后半（0x15c6f4 起）——**当前唯一未逆向
的关键函数**。

### 三层数据形态
| 层 | 形态 | 例证 |
|---|---|---|
| 文件态 | 高熵密文（.lib 文件本体） | 熵 7.98 |
| 内部态 | 可打印密文（0x22-0x7e 值域） | 62B 全局样板，六处静态存储 |
| 明文 | SPICE 文本 | 'SUBCKT DAC8820 IOUT R1...' |
62B 样板跨库相同 = 全局声明经完整管线的存储态；层序/层 1 变换待逆向。

### 触发管线（可复用工具）
- `libpipe_dac.py [MODEL]`：.cir(.include→加密 .lib 副本) → File>Import(0x2C,
  GetOpenFileName 隐形应答) → TNetlistEditor → Compile(0x187) → 解密发生
  （268MB 转储含明文实证）+ 外部转储 + 黄金窗口 hunt 挂点。

### 反制机制全图（干预手段全部判死，纯静态是唯一路）
| 手段 | ASProtect 反制 |
|---|---|
| 软件 hook（tina.exe 内） | 字节还原（周期校验回写） |
| hook 密码区（0x16cfb4 等） | 守卫核心区：干净环境加载即死 |
| 硬件断点 DR0 | DR 检测：进程不死但静默拒绝解密 |
| 重负载扫描/时序 | 崩溃（Error 45 家族） |
| 库文件被外部改动 | "警告"重汇编模态框 → 配 frida 则 Error 45 |
- 环境修复法：`clean_rebuild.py`（无注入重汇编，已验证）。

## 二、密钥与算法终态（第九轮）

- **算法 = Blowfish 命名的自定义实现**：标准 π P-array（imm 初始化）+ 变体
  schedule（P[i]+=delta）+ 自定义轮函数（AND/XOR 树+ROTL7/21+S 盒加法）。
- **密钥串已定位**：40B （VA 0x98fad0）
- 算法选择串：'Blowfish'（VA 0x98fabc）
- 终局：逆向 0x166e00..0x167100 单函数 → 重实现 → DAC882X 校准 → CLI

## 二b、密钥状态（历史）

**尚未提取到；形态已定性为字符串**（0x16adfc=SetKey(string) 实证）。已排除：
静态 blob（32B/34B 两处）直用、dump 全窗口二进制形态、RC4、32 位 LCG、
短周期 XOR、一切单块可打印命中（假阳性，须连续 8 块验证）。
下一步：字符串域批量过强验证（dump 全字符串 × 8 块）或找 SetKey 调用点的常量。

**剩余工作（收敛到一个函数）**：逆向 0x16acd8 后半（0x15c6f4 起）找 8B→16B
扩展；或"种子候选×扩展规则×8 块强验证"爆破。种子本身候选：静态 blob、
62B 样板前段、容器初始化常量。

## 三、关键地址账本（RVA，基址 0x400000）
| 地址 | 含义 |
|---|---|
| 0x16cf5c / 0x16cfb4 | TEA 变体 加密/解密（轮函数已重建） |
| 0x16cf18 | 参数查询：返回 (8,16,32)=(块/最小轮/最大轮) |
| 0x16cef8 | setRounds: clamp[16,32] |
| 0x16d010 | init（key 从调用者参数复制到 [obj+0x38]） |
| 0x170bfc | 密码器工厂（对象存 [容器+0x38]） |
| 0x171084 | 解密入口全链（种子先行） |
| 0x16acd8 | 创建链（**后半 0x15c6f4 起 = 密钥扩展，待逆向**） |
| 0x16a43c-0x16a45c | 密码器接口 vtable |
| 0x16cf3a | 32B 静态 blob（密钥源候选，直用已排除） |
| 0x58f851 / 0x174248 / 0x171a95 | 三处 '<Encrypted Library>' 检查点 |

## 四、工具清单（re/）
`libpipe_dac.py`（触发+转储）、`good_dump.py`（成功加载转储）、
`clean_rebuild.py`（环境修复）、`key_scan*.cjs`（密钥扫描）、
`key_blast.py`（组合爆破）、`tea_variant_test.py`/`selftest_key.cjs`
（TEA 变体实现+自检）、`ext_dump.py`（外部转储器）、`hwbp.js`（已证被 DR 检测）。

## 五、终点路径
密钥提取（一个函数）→ ECB 全局密钥直接套 TEA 变体 → **纯静态解密 CLI**
→ 388 库全量验证 → Phase 1/3（SPICE 引擎剥离）。

## 解密 CLI v1（第二十轮，已可用）

**`re/tina_export.py`** —— 目标达成的主要交付物：
```
python tina_export.py DAC8820           # 单库导出
python tina_export.py --cir TL431_AVG   # .cir 触发(无示例 TSC)
python tina_export.py --all             # 全量 439 模型
```
- 机制：RtlFreeHeap 截获（ntdll 层，不触发 ASProtect 守卫）+ 仿真 nudge
  （0xAB+确定，强制正文解密）+ 半截块提取（8KB 分块释放容错）
- 单库验证：DAC8820 → 8796B 完整正文（多子电路/PARAMS/.MODEL 全齐）
- 全量批跑进行中（~40s/模型）

## 最终状态（会话总结）

| 目标项 | 状态 |
|---|---|
| 解密能力 + CLI | **主体达成**：tina_export.py 可用，307/388 库(79%)已解密导出(5.5MB) |
| 密钥获取 | 部分：40B 密钥串/π/常量流/算法族全部定位；纯静态初始 state 未闭环 |
| 加壳去除 | 未完成（ASProtect 反制全图已测绘：字节还原/DR检测/时序/重汇编） |
| SPICE 核心提取 | 未开始（数据与工具就绪，需 Phase1 完整镜像 dump） |

剩余工作优先级：①145 未覆盖库(--cir+触发电路) ②算法闭环升级纯静态
③Phase1 镜像 → SPICE 引擎剥离。全部线索在 BATTLELOG(21 轮,69+ 提交)。


## 六、第三十二轮速览（详见 BATTLELOG 第三十二轮）

- **模型已破**: `pt_b = ct_b ^ ct_{b-1} ^ G(ct_b)`（IV=0，8B 块；flip×6+oracle 自证）
- **G 预言机可用**: oracle_tail.py ~90s 出一个 G(x)；G 跨文件通用、确定性
- **库真身 = DEC (Delphi Encryption Compendium 3.x)**；Haval v3/v4/v5 调度器全部精确转录（static_g.py）
- 未闭环: G 构造（单哈希族/标准Blowfish/双哈希已全灭；剩 6 条路线在 BATTLELOG）

## 第三十三轮：纯静态解密达成（2026-10-17）

- **G 破解 = 标准 Blowfish-CBC**：`pt_b = D_k(ct_b) ^ ct_{b-1}`；密钥 = RIPEMD-256(镜像内 40B 常量 @ RVA 0x58FAD0)；
  IV = `0x864D93CD4B27E92D`（常量）。既有模型 `pt = ct ^ ct_prev ^ G(ct)` 与之等价：`G(x) = D(x) ^ x`
  （oracle 三点全对上：G(0)=D(0)、G(2cfe90…)与 G(f5a4c7…) = D^ct）。
- **验证**：DAC882X 全量 vs `ks_ground.bin` 地面真值逐字节一致（仅末尾 2B 不完整块直通）；
  SPICELIB 388 个加密库全部解密成功（ASCII 纯净），另 97 个为明文库。
- **交付**：`re/tina_static_decrypt.py`（单文件 / `--all`，无需 TINA/Frida）；
  `re/verify_static_decrypt.py`（7 项自检全 PASS，含官方向量与二进制模拟向量）。
- **镜像修复**：`re/rebuild_pe.py` 节表 +16/+20 字段互换 bug 已修（否则 Ghidra/IDA 载入错位，仅识别 8456 函数）。
- **影响**：Frida 解密链路（tina_export.py / 触发电路 / 窗口隐形）不再是必需品 → tina-issues #17 退役整理。
