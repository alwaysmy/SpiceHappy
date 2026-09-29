# TINA 静态提取作战日志（feat/tina-static-extract worktree）

> 目标（用户定案）：① 加壳去除 ② 解密能力纯静态重实现（CLI 零 TINA 依赖）
> ③ SPICE 引擎完全静态剥离。本文是 Phase 2（解密）的作战记录与已证事实。
> 最后更新：2026-09-30（会话 1）

## 已证事实（全部经实验证实，非推测）

### 壳（ASProtect）
1. **tina.exe = ASProtect 加壳**：`.data` 里有 `Software\ASProtect\SpecData`；
   匿名节全 RWX、磁盘熵 8.0、导入表每 DLL 仅 1-3 符号（壳桩）、EP 在第一节内。
2. **代码页按需解密/字节还原**：hook tina.exe 内部函数后，字节会被还原为原文
   （实验：挂 0x171084/0x4b8d20/0x171a8c，加载后读回 = 原文，hook 失效）。
   0x171084 被持续还原（200ms 自愈循环也压不住）；0x171858/0x171a8c 可稳定 hook 但
   在 TSC 加载路径上**零命中**。
3. **ntdll/kernel32 的 hook 不受影响**（RtlFreeHeap/RtlAllocateHeap/CreateFileW 等全程稳定）。
4. **Frida 17 环境**：`Module.getModuleByName`→用 `Process.getModuleByName`；
   `Process.enumerateRangesSync` 已删→用 `Process.enumerateRanges(protection)`；
   `recv()` 完全失灵→**用 rpc.exports**；QuickJS 无 `TextDecoder`/`process`。
   运行时基址 = 首选基址 0x400000（RVA=dump 偏移）。

### 内存 dump
5. v1 dump（31.5MB，`re/tina_mem_dump.bin`）**反汇编有效**，但 22MB"冷区"
   （RVA 0x666000..0x1bda000）99.8% 为零 = 未提交/未解密页，dump 不完整。
   数据全局（如 VMT 指针 0xa28b64）落在零区 → 运行时读才可靠。
6. 解密后代码区 = RVA 0x1000..0x666000（约 6.5MB）。

### 解密数据流（关键反转 ×2）
7. **密文文件存在于 SPICELIB\*.lib**：如 `DAC882X.lib`（11,647 B）= 21B 头
   `<Encrypted Library>\n\r` + 高熵密文；`<Encrypted Library>` 字面量在解密 dump
   中有 3 处（0x171fb0/0x174344/0x58faa0），各有一个代码引用
   （0x171a95/0x174248/0x58f851）。
8. **但 TSC 加载路径不读这些文件**：CreateFileW/NtCreateFile/NtOpenFile 全程零
   .lib 打开（修正过 UNICODE_STRING 解析后依然为零）；且**移动 DAC882X.lib 后
   连续 3 次加载解密照常成功**（第一次"失败"是偶发）。
   → 之前"移走即失败"的单次观察是噪声；密文另有来源。
9. **TSC 内不含大块密文**：256B 粒度熵图只有 4 个 512B 高熵点；
   `SUBCKT DAC8820` 明文在 TSC 中 0 命中；THS4011 宏是明文记录
   （框架 `[8B 头][len][*文本][00]`，位于 0x0c254c..0x0c3060）。
10. DEVICES.DDB（5.5MB，OBSS 格式"TINA Device"库）不含 lib 密文原文。

### 密码体制
11. **流密码确认**：密文熵 7.98（均匀），明文熵 4.91；DAC8820 与 TL431 密文
    高频字节完全不同 = 每文件密钥流。
12. **排除**：短周期 XOR（周期 2-16 × 全偏移联合搜索未命中）；
    32 位 Delphi LCG（`seed*0x08088405+1`，输出 `seed>>24`）× 1600 偏移联合
    种子搜索未命中；RC4 + 明显密钥候选（tld 引脚行/头/文件名等 9 种）未命中。
13. **候选生成器**（在 dump 中找到，未确认是否为解密所用）：
    - 0x15ac39：32 位 LCG 流（`imul 0x08088405; inc; shr 24; store`）——联合搜索已排除
    - **0x3ed614：64 位 LCG**（`shrd/shr 0x18` 取高部）——2^64 不可暴力，待静态分析
14. 已知明文：`re/pt_base.bin`（16384B 捕获，其中核心 10,127B = `* DAC8820 (PSpice format)`
    到 `.ENDS COMPINVD`，缺文件级前导约 1.5KB——解密输出全长应 ≈11,626B，
    **对齐差 L 未解**，这是所有已知明文攻击失败的可能主因）。
15. 全零密文替换实验：TINA 拒绝（无任何解密缓冲捕获）→ 有完整性校验，
    chosen-ciphertext 走 SPICELIB 文件替换这条路不通（但 wizard 路径的临时文件未试）。

## 已建基础设施（re/ 目录）
| 工具 | 用途 | 状态 |
|---|---|---|
| `flip_test.py/.js` + `capture_full.js` | 字节翻转实验 + 完整明文捕获（模式/大小双匹配） | ✅ 可用 |
| `capture_tl431.py/js` | .cir 导入触发流程 | 可用（TL431 触发未调通） |
| `alloc_profiler.py/js` | 16KB 分配返回地址画像 | ✅ 跑通（结论：输出缓冲不经堆分配） |
| `locate_cipher.py/js` | 内存密文定位 + MAM 抓读取者 | 跑通（未找到密文——轮询太慢） |
| `lib_watcher.py/js` | 全文件打开监视（kernel32+ntdll） | ✅ 跑通 |
| `trace_reads.py/js` | TSC 读偏移追踪 | ✅ 跑通 |
| `dump_v2/v3` | 累积解密镜像 | 未完成（v2 被反制、v3 未跑） |
| `selfheal_hooks.py/js` | 自愈 hook | 证明 0x171084 不可 hook |
| `vmt_walk.py/js` | 运行时 VMT 行走 | 跑通（目标全局不是 VMT） |
| `brute_seed.cjs` / `joint_search.cjs` | LCG 种子暴力/联合搜索 | ✅ 排除工具 |
| `procmon64.exe` | ProcMon（**EULA 已写注册表，可直接 CLI 用**） | 未成功跑完 |
| `.venv`（pefile+capstone）、frida 用主区 `.venv-frida` | 分析环境 | ✅ |

## 逆向地址账本
| 地址 | 含义 |
|---|---|
| 0x171084 | 向导路径解密入口（`push 0x15` 跳头 → 剩余长度 → 接口调用 `[ebx+0xc]`）；被持续字节还原，不可 hook |
| 0x171a95 / 0x174248 / 0x58f851 | 三处 `<Encrypted Library>` 比较点（向导/.LIB 导入/网表编译） |
| 0x171858 / 0x171a8c | 可稳定 hook 但 TSC 路径不经过 |
| 0x15abd8 | 256B 栈缓冲字符串处理（针 0x55ac34）+ 紧随的 LCG |
| 0x15ac39 | 32 位 Delphi LCG 流（已排除为解密核） |
| 0x3ed614 | 64 位 LCG 候选（待分析） |
| 0x15aa48 | 相邻 Delphi 函数（流/表操作） |
| 0x406300 | Pos 类字符串函数；0x406104 = SameText/CompareText；0x405f5c = LStrAsg |
| 0x421c3c / 0x57063c | "解密器类"全局——dump 与运行时读都**不是 VMT**（语义未明） |

## 下一步（按优先级）
1. **ProcMon 定密文来源**（EULA 已接受：`HKCU\Software\Sysinternals\Process Monitor\EulaAccepted=1`）：
   `procmon64 /Quiet /Minimized /BackingFile pm.pml` → 跑一次 flip_test base →
   `/Terminate` → `/OpenLog pm.pml /SaveAs pm.csv` → 过滤 tina.exe 的 Read/CreateFile。
   找到真源文件后对其做翻转实验（同款框架）。
2. **开局快扫**：spawn 后立刻以 ~100ms 间隔全内存扫密文前 16B（密文缓冲存在期可能 <1s；
   之前 0.6s 轮询可能错过）。扫到后立 MAM 抓读取者 PC。
3. **Stalker 定界跟踪**：从"TSC 读完成"到"明文出现"窗口内跟主线程 call 目标，
   交叉 v1 dump 定位解密函数（Stalker 不改字节，ASProtect 无感）。
4. **计算机操作驱动宏向导 + 临时 crafted .LIB**（向导允许用户 .LIB 文件；
   chosen-ciphertext 在该路径可能不被完整性校验拒绝——需实验）。
5. 若以上得手 → 对生成器做静态重实现 → CLI；验证 = 全部 388 个 SPICELIB 加密库
   与 TINA 内存捕获逐一对比。
6. Phase 1/3（完整解密镜像、SPICE 引擎剥离）依赖 2/3 的手法成熟后重启。

## 环境注意
- SPICELIB/DAC882X.lib 已恢复原样（与 re/DAC882X.lib.bak 逐字节一致）。
- TL431 触发网表：`re/tl431_trigger.cir`（无 .include 版；带 .include 的生产版
  反而绕过解密——模型本地就解析了）。
- TSC fixture 用 `D:\WorkDesigns\3_WorkTools\SpiceHappy\tests\fixtures\dac8820.tsc`
  （worktree 里已被清出 git，用主区本地副本）。
