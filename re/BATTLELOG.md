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

## 破局（2026-09-30 凌晨）：密码算法确认为 TEA 变体 ✅

**完整重建（两条方向都反汇编到位）**：

加密（vtable+0，0x16cf5c）与解密（vtable+4，0x16cfb4），TEA 变体轮函数：

```
加密: sum=0; 循环 n 次: sum+=δ(0x9E3779B9);
  v0 += ((((v1<<4)+k0) ^ v1) + sum) ^ ((v1>>5)+k1)
  v1 += ((((v0<<4)+k2) ^ v0) + sum) ^ ((v0>>5)+k3)
解密: sum=δ*n; 循环 n 次:
  v1 -= ((((v0<<4)+k2) ^ v0) + sum) ^ ((v0>>5)+k3)
  v0 -= ((((v1<<4)+k0) ^ v1) + sum) ^ ((v1>>5)+k1))
  sum-=δ
```
注意与标准 TEA 的差别：`(A^v1)+sum)^B` 而非 `A^(v1+sum)^B`（+ 与 ^ 位置不同）。

**参数**（vtable+0 = 0x16cf18 返回三常数）：块 8B / **密钥 16B (4 dword)** / **轮数 32**。
密钥指针在解密器对象 +0x38，轮数在 +0x40（init 方法 vtable+8 = 0x16d010 从调用者参数拷入）。

**调用机制**：`0x171084`（向导/TSC 共用解密入口）→ 工厂 0x170bfc（6 个调用者全在 0x170xxx-0x171xxx）→
`call [vt+0xc]`（接口 vtable 位于 RVA 0x16a43c-0x16a45c，静态可见：
QI/相关方法+blob getter(0x56cf34)+TEA 加密+TEA 解密+init）。
解密器对象是**瞬态**的（每库创建→用完→销毁），加载完成后 hunt 不到。

**vtable 表（RVA 0x16a43c 起）**：
```
0x56ab5c / 0x56ac68 / 0x56cf18(返回 8,16,32) / 0x56cf34(返回 0x16cf3a 的 32B blob)
0x56cf5c(TEA enc) / 0x56cfb4(TEA dec) / 0x56d010(init: 拷 key+设 rounds)
0x56aeb4 / 0x56aee8
```
0x16cf3a 处 32B 静态 blob（运行时=dump 一致，非动态密钥）：
`b7 b8 aa bb 26 4b 06 f9 70 86 b0 e4 56 04 29 cc bf 55 ea 4e ef 59 26 18 19 b0 03 7c 29 8c e2 77`

**ECB 排除**：明文有 1226 个全零 8B 块而密文零重复 → 非逐块独立 ECB，
调用方有链接（CBC/CTR）或 TEA 块做计数器流。**密文从未以 .lib 文件字节形态出现在内存**
（20 秒 100ms 级扫描零命中）→ 内部存储是压缩+加密的另一种形态。

**修复的坑**：`Backtracer.ACCURATE` 在 RtlFreeHeap hook 内使用会破坏 TINA 加载
（出现"警告"模态框，editor 永不出现）——栈扫描（读 esp 附近 0x800B 自适应）可安全替代；
esp+0x2000 会越过栈顶未提交页（access violation 0x3220000），须自适应减半。

## 下一步（拿密钥，万事俱备）
1. **加载期间轮询 hunt**：把 hunt rpc 放到 50ms 轮询循环里（另一线程/独立 script），
   从 resume 起持续猎 VMT=0x56a44x 的对象（对象存活期 = 单库解密的瞬间），
   读 obj+0x38 → 16B 密钥 + obj+0x40 → 轮数。hunt 本体已写好（capture_stack.js 内），
   需要改成加载窗口轮询而非事后单次。
2. 拿到密钥后：实现解密（变体 TEA + 确定链接模式：对已知 (C,P) 块对试 ECB/CBC/CTR），
   用 pt_base.bin 10KB 明文验证，然后全 388 库批量验证。
3. 备选：若 hunt 轮询仍抓不稳，用 Stalker 定界（TSC 读完成→明文出现）拿解密循环的执行 trace。
4. 加载偶发失败（"警告"模态框）与脚本内容相关而非纯随机——accurate_bt.js 系(ACCURATE 回溯)
   必挂；capture_stack.js 系基本稳定；hunt rpc 尚需验证是否触发同款问题。

## 收尾补记（同夜晚些）
- **0x16cfb4（TEA 解密）自愈 hook 同样触发 ASProtect 守卫 → TINA 崩溃**：整个密码类模块都在守卫下，hook 路线对该模块全线不可行。
- 静态指针扫描（c7 x0 38 imm32 模式）找到的三个 +0x38 初始化都是函数表项，非密钥数组。
- **密钥提取的可行路线（下会话首选）**：
  a. **Stalker 跟 0x16cfb4 入口**（不改字节）：onEnter 无法用 Stalker……正确做法是
     Stalker.follow 全程 + call 事件里出现 0x16cfb4 时，从事件流前后无法读寄存器——
     改用：Stalker 的 transform 回调在 0x16cfb4 的 block 头部插 putIntrumentation
     （Stalker 插桩跑在复制代码上，不碰原页）读 eax 指向对象的 key。
  b. 或 **硬件断点**（Frida 17 `Thread.setHardwareBreakpoint`，若 Windows x86 可用）：
     字节零修改，绕过还原机制；异常处理里读寄存器。
  c. 或 **密钥派生分析**：init(0x16d010) 的调用者传入 key 指针——若 key 派生自
     文件头 8 字节（0x171084 存过 [ebx+0x40]/[ebx+0x44] 到全局 0xa64318），
     静态分析该 8B 如何变成 16B key 即可零动态依赖。
- 环境已全部恢复（DAC882X.lib 原样）。

## 密钥扫描进展（同夜续）
- **离线密钥扫描器完成**（key_scan4.cjs）：全对齐 × 16B 窗口 × 轮数{32,64,16} ×
  严格验证（连续 3 块 ≥23/24 可打印），单次 130MB 扫描约 7 分钟。
- **修了两个扫描器 bug**：JS 运算符优先级（`v1-L^R` 误算）——已分步重写；
  实现自检（加解密往返 OK）。
- **排除**：v1 dump 全区、ext_dump(退化加载) 全区——密钥不在这两份转储里。
- **结论与下一动作**：退化加载中解密器未运行，密钥未生成。下一步唯一动作：
  **flip_test 成功流程（editor:True 每次必成）内联外部转储**——flip_test 已知 pid，
  在 editor 出现后直接 ctypes OpenProcess(pid)+ReadProcessMemory 全 rw- 转储
  （ext_dump.py 已验证可行，130MB/秒级），落盘后跑 key_scan4。注意 ext_dump 的
  Popen spawn 也会退化——必须用 frida spawn（flip_test 的方式），只是读内存走外部。
- 工具就绪：ext_dump.py（外部转储器，需把 spawn 换回 frida/由 flip_test 提供进程）、
  key_scan4.cjs（扫描+严格验证）。

## "警告"模态框真面目（2026-09-30 晨，用户截图确认）
**"发现新的库:库将会被重新汇编.这个过程将会持续几分钟.是否继续?"（是/否/忽略）**

TINA 检测到 SPICELIB 与其编译好的库数据库不一致（本夜实验移动/修改/恢复文件所致），
要求重新汇编库数据库——耗时数分钟。这就是整夜"间歇性加载失败"（编辑器永不出现）
的真面目：**模态框阻塞 + 50s 等待超时**，不是随机 ASProtect 时序问题。

三个推论：
1. "退化加载"期间解密器未运行（重汇编正是解密发生的时机）→ 当时提取的转储无密钥是必然
2. 重汇编 = 解密+导入数据库的过程，进一步佐证"编译数据库"才是密钥/明文的 runtime 载体
3. 首次移动测试"失败"与此一致：恢复文件触发重汇编提示 → 无捕获；后续 3 次通过 = 数据库已重编

**修复已入 flip_test.py**：编辑器等待循环中自动点击 TMessageForm("警告") 的"是(Y)"
按钮（BM_CLICK），等待延长至 720s 容纳重汇编。下会话验证：若重汇编提示仍出现，
等它跑完（几分钟），后续加载应恢复快速稳定——那时密钥提取（成功加载内联外部转储
+ key_scan4 扫描）即可执行。

## 第四轮（09-30 上午）：Error 45 破解 + 关键前提修正

### 已解决
- **Protection Error 45 = ASProtect 反调试**（重汇编长计算期间 frida 在场触发）→
  解法 `clean_rebuild.py`（无注入 spawn + 外部点"是"）已验证：重汇编 5 秒完成，
  数据库重建后加载恢复稳定。
- **good_dump.bin 到手**：184MB / 721 区 / **成功加载**（editor:True）的外部转储
  （good_dump.py = frida 捕获流程 + ctypes 外部转储，零 rpc 大块读）。

### 扫描结果与重大前提修正
- key_scan（严格 3 块验证）在 good_dump 命中：rounds=**16**、
  key=45f88b37 83c0046b c00c8b4e 64ff3418（off 0x643e64d）——但用 .lib 密文验证
  ECB 37% / CBC 36%，**失败**。
- **关键发现：捕获缓冲（pt_base）开头是二进制记录（26 06 06 00 14 06 01...），
  不是文本**；"* DAC8820" 文本在缓冲更深处或另一缓冲。本轮"最佳捕获"甚至是纯二进制。
- **推论（未证）**：.lib 文件管线（宏向导/0x171084/0x58f851，处理 '<Encrypted
  Library>' 头）与 TSC 内部数据管线可能是**两套独立加解密**。此前所有已知明文
  攻击的 P 端（捕获缓冲）与 C 端（SPICELIB/*.lib 文件）配对疑似**错配**——
  这也解释了为何移走 SPICELIB 照样解密、密文字节从不在内存出现。
- 0x16cf18 返回 8/16/32 的新解读：块 8B / **轮数 16**（扫描命中旁证）/ 密钥 32B？

### 下一步（按优先级）
1. **宏向导自动化触发 .lib 管线**（Tools>Macro Wizard 打开 SPICELIB\DAC882X.lib），
   成功瞬间即为本管线的 key/参数提取窗口（good_dump.py 同款外部转储）。
   注意：之前宏向导自动化失败在"跨进程 BM_CLICK 不翻页"——改用 Frida 进程内
   PostMessage（tina_quiet.js 生产经验）或 IFileDialog hook。
2. key_scan 扩展为（密钥窗口 × 密文块偏移 L∈[0,2000)）联合扫描（若 1 失败）。
3. 30 份捕获按"含文本/纯二进制"分类，二进制记录区可能是内部数据库格式，
   与 good_dump 中的密文形态配对（同管线 key 搜索的正确 C/P 对）。

## 第五轮（09-30 午）：.lib 管线触发成功 + 三层密码架构定案

### 成功突破的执行链（libpipe_dac.py，可复用）
触发 .cir(.include 指向**加密 .lib 副本**) → File>Import(0x2C, GetOpenFileName 隐形应答)
→ TNetlistEditor → Compile(0x187) → **解密发生**（268MB 转储含 'SUBCKT DAC8820' 明文）。
生产管线旧法（触发 .cir 指向加密副本）成立；此前零命中纯属退化加载期。

### 三层密码架构（本轮定案，多库交叉证实）
捕获到**解密进行中的就地缓冲**（0x5b771ad）：`DAC:DAC8820}` 记录头 + 62B 密文段 +
已解密 `SUBCKT DAC8820` 明文。关键发现：
- **内部密文形态是可打印字节**（0x22-0x7e）——非 TEA 输出域（TEA 输出均匀分布）。
  该层是独立编码/密码（值域 94/字节，非 base64 的 64、也非全 95）。
- 同一 62B 密文样板在转储 6 处出现，后随**不同模型名**（INA138/ADS61XX_HS/DAC8820），
  前缀带 `[OpAmp]/[DAConverters]/[Internal]` 分类 → **全局加密样板**（TI 标准声明）。
- .lib 文件高熵密文（文件态）↔ 内部可打印形态（存储态）↔ 明文，至少三层两种密码。
- 文件密文字节（53f4d15e...）在内存 0 次出现 → 文件读入即变换。
- 解密工作缓冲**不通过 RtlFreeHeap 可捕获的路径**或时机错过（24 份捕获均无模型文本，
  明文却在转储里）——就地解密 + 缓冲复用。
- 候选键（good_dump rounds=16 命中、静态 blob 两半）× 轮数{16,32} × 密文{文件态,
  内部态} 全部验证失败 → 此前命中均假阳性或密钥另有其值。

### 下一步（按性价比）
1. **密钥扫描改用内部 (C,P) 对**：0x5b771b9 密文段 ↔ 其解密结果未知，但同转储
   DAC8820 明文缓冲完整存在——按块对齐做已知明文（明文 SUBCKT 段 vs 相邻密文段）
   的 TEA 密钥扫描（C/P 都在 0x5b7xxxx 附近，可试相邻偏移组合）。
2. **逆向可打印编码层**：62B 样板 × 6 处出现全部相同；若它是 TI 声明（明文可猜），
   直接做"已知明文攻击"破解该层编码（XOR/加法/查表都可暴力）。
3. libpipe_dac.py 参数化跑 TL431_AVG → 内部密文/明文对齐差分（两库对比剥离全局样板）。

## 第六轮（09-30 午后）：干预全线判死 + ECB/全局密钥实锤 + 攻击面收敛

### 运行时干预手段全测完（全部不可用）
| 手段 | 结果 |
|---|---|
| 软件 hook（tina.exe 内） | 字节还原（ASProtect 周期校验回写） |
| hook 密码区函数 0x16cfb4 | 守卫核心区：干净环境也加载即死（editor 不出现） |
| 硬件断点 DR0（hwbp.js，8 线程 armed） | **DR 检测：进程不死，但 Compile 后静默拒绝解密**（0 明文，最隐蔽的反制） |
| 重负载轮询扫描 | 时序检测崩溃 |
| 外部 ReadProcessMemory | 可行但解密瞬态 <100ms，追不上 |

### 同时实锤的密码学事实（文件层）
- **ECB + 全局密钥**：TPS622xx 家族 8 文件密文前 8B 完全相同、后续各异（相同声明明文头
  → 相同首块密文）。388 个加密库中首 8B 呈分组重复（最大组 21 文件）。
  之前"ECB 排除"是用错明文样本（内部记录缓冲≠.lib 文本），已纠正。
- 分组 = 声明版本分组（TI 声明有 2007/2014 等版本）。

### 三层架构的修正理解（待静态验证）
- 62B 可打印样板（0x22-0x7e 值域，六处静态存储，跨库相同）= 全局声明经完整管线的
  存储态。TEA 输出均匀分布≠可打印 → 可打印层是独立编码/变换。
- 推定管线：明文 --[TEA变体·全局密钥·ECB]--> 中间 --[可打印编码]--> 内部存储态；
  文件态(.lib)是另一形态（高熵）。层序待证。
- good_dump(184MB)/libpipe(268MB) 全扫无密钥命中 + 密钥不以明文驻留内存
  （或 = blob 常量的密钥调度形态，静态 32B blob 直用已排除）。

### 唯一剩余路线：纯静态破解（数据完备，可离线做）
1. **0x16d010（init）完整逆向**：密钥参数如何构造（是常量、调度、还是 blob 变换）——
   这是密钥来源的最终答案，纯汇编可读（v1 dump 有效）。
2. 0x58f851 网表编译路径完整反汇编：'<Encrypted Library>' 检查后到 TEA 调用的
   完整调用链（含层1变换函数）。
3. TPS622xx 组 + 62B 样板做已知明文攻击的交叉验证素材。
- 全部工具/数据就绪：libpipe_dac.py（触发+转储）、key_scan4.cjs、TEA 变体实现
  （含往返自检）、388 库分组统计。

## 第七轮（09-30 下午）：0x171084 全语义 + rounds clamp 实锤

- **0x16cef8 = setRounds**：`[obj+0x40] = clamp(rounds, 16, 32)` —— 轮数域实锤 [16,32]，
  与 0x16cf18 返回的 (8,16,32)=(blockSize, minR, maxR) 自洽。
- **0x171084 中段（0x171020）全语义**：
  `[全局0xa64318] ← [容器+0x40..0x47]`（8B 种子先行落全局）→ `call 0x170bfc`（工厂，
  建密码器到 [容器+0x38]）→ `call [密码器vtable+0xc]`（解密，edx=流数据，
  ecx=Result 槽，[栈]=剩余长度）。
- **0x16ab78 排除**：是流 Seek 封装（vtable+0x1c/+0x3c 调用与位置裁剪），非密钥派生。
- 组合爆破教训：单块可打印验证在 ~6000 试验下期望 23 个假阳性（1/256/块），
  **必须连续 ≥8 块全可打印**（假阳期望 2^-64）才算命中；@0x16ace0 命中是代码字节假阳。
- 密钥来源收敛：init(0x16d010) 的 key 参数来自虚调用调用者（0x171084 链），
  候选=容器 8B 种子的扩展（在 0x170bfc 工厂或 0x16acd8 创建链内完成）。
  **下一步唯一**：逆向 0x16acd8 后半（0x16acfc call 0x15c6f4 起）与 0x170c2c getter 链，
  找 8B→16B 的扩展点；或直接以"种子8B+扩展规则"×真实验证(8 块)爆破。

## 第八轮（09-30 晚）：密钥形态定性 = 字符串

- **0x402ee8 = GetMem**（FastMM 分配器）→ 0x16acd8 后半语义翻新：
  `[密码器+0x38] = GetMem([obj+0x28]=keyLen)`——密钥**缓冲**在构造时分配。
- **0x16adfc = SetKey(string)**：0x405fb8(Length)/0x4061b8(Pos/字符串) 调用链
  清晰，密钥内容以**字符串**装载（工厂路径 esi=0 跳过，由外部显式 SetKey）。
  ——解释了"16B 二进制形态不驻留内存"：源是字符串，用时装载。
- **第三个素材 blob**：0x16d050 getter → 0x16d056 处 34B（cd7ebba2921a4b3b...），
  直用作密钥失败（8 块强验证）。
- 密钥候选域收敛：**字符串形态**。候选：TINA 相关口令/常量字符串、
  两个 blob 的文本化、或 SetKey 调用者传入的运行时字符串。
  **下一步**：①搜代码里 SetKey 虚调用点（call [reg+?]）前的字符串常量加载
  （mov edx, imm 指向字符串）；②或把 dump 中全部字符串按"SetKey 语义"
  （长度≥16、非 UI 文本）批量过 8 块强验证。

### 第八轮续：字符串域扫描结果
- v1 dump 全 ASCII 字符串（17699 个 ≥8B 串 × 前缀窗口 × rounds{16,32} × 8 块强验证）
  **无命中** → 密钥字符串不在 v1 dump 可见字符串里。
- 剩余可能性（下会话）：
  a) 密钥串在 **v1 dump 的 22MB 零区**（需更完整 dump：无注入重汇编后跑一次
     good_dump.py 即可覆盖——当时 good_dump 184MB 是成功加载，但其字符串扫描
     还没做过！【优先：对 good_dump.bin 跑 str_key_scan.py，只需改文件名】）
  b) 宽字符串（UTF-16）形态未扫
  c) 运行时拼接/变换生成（需 SetKey 调用点回溯）
  d) 8B 种子(0x171084 全局)与字符串的关系：种子可能就是字符串前 8B 的 dword 对
- 工具就绪：str_key_scan.py（换目标文件即可复用）。

### 字符串域终局
- good_dump.bin（成功加载 184MB，26 万+字符串）× 强验证 **0 命中**。
  ASCII 字符串域彻底排除（v1 + good 两份 dump 合计 28 万候选）。
- 密钥提取剩余三线（下会话按序）：
  1. **UTF-16 字符串扫描**（str_key_scan 加 utf-16 提取即可）
  2. **SetKey(0x16adfc) 调用点回溯**：搜代码中引用 0x56adfc（虚表槽或直接 call），
     调用者准备 edx(字符串) 处的常量加载 → 直接看到密钥串
  3. 8B 种子(全局 0xa64318)运行时值的来源回溯（哪个 init 写 [容器+0x40]）

## 第九轮（09-30 晚）：算法终定 = Blowfish（标准 P + 变体 schedule）

### 决定性发现链
1. **SetKey 调用点回溯成功**（0x58f8a0，网表编译路径 0x58f851 同函数）：
   - `mov edx, 0x98fabc` → 'Blowfish' → SetAlgorithm（**算法终定**）
   - `mov edx, 0x98fad0` → **密钥串(40B)** `x7/j?$+4(:<@v7!1R^9~k%g86=l\0"<*>1#^T&{]` → SetKey
2. 之前逆的"TEA 变体"(0x16cf5c/cfb4, delta 0x9E3779B9) 是容器里**另一种算法**，
   .lib 管线用的是 Blowfish——一切参数重新吻合：块 8B（Blowfish 64bit）/
   轮 16（Blowfish 标准）/ 密钥可变长（40B ✓）
3. **InitKey 定位 @ 0x16708a**（P-array 立即数初始化——之前 dump 搜常数表失败
   是因为 P 以 mov imm 指令存在，不是数据表）：
   P[0..7] = 0x243f6a88/0x85a308d3/0x13198a2e/0x03707344/0xa4093822/0x299f31d0/
   0x082efa98/0xec4e6c89 = **标准 π 常数**
4. **变体 schedule @ 0x166f86..0x167083**：`P[i] += stack_val_i`（8 个 dword 分别
   **加**到 P[0..7]——非标准 XOR 混合！）；循环体 0x166f86（dec/jne）。
   0x171084 的"8B 种子"即此处的调整值来源之一。
5. 直接 Blowfish(40B 串, ECB/CBC) 验证失败（29-35/64 可打印）→ 密钥串需经
   变体 schedule（混合后再标准 Blowfish key schedule）。

### 下一步（终局，一步之遥）
完整逆向 0x166f86..0x167083 的 schedule（入参=密钥串/种子，出参=P[0..7] 调整量），
用 Python 重实现 → Blowfish(变体Init + 40B 串) 解 DAC882X.lib → 明文 → CLI。
注意标准 Blowfish 的 S-box 混合（XOR key 流）部分可能也定制——以 DAC882X 已知
明文（SUBCKT DAC8820+引脚行）为对照逐块校准。

### 第九轮补充：轮函数定性
0x166f86 循环体 = **自定义轮函数**（非标准 Blowfish F）：
- 8 路输入 AND/XOR 选择树（choice/majority 类）
- ROTL7（shr7|shl25）与 ROTL21（shr11|shl21）
- **字节索引 S 盒查表后做加法**（add esi,[edi+ecx*4]，非 Blowfish 的 4S-XOR）
- add 混合（esi += [esp+0x20] 等）
特征近 RC5/RC6 家族 + 定制。32 次循环（mov [esp+0x1c], 0x20）。
**终局任务明确**：完整逆向 0x166e00..0x167100（~768B，一个函数），
Python 重实现（P[0..7]=π 常数 + P[i]+=delta 变体 schedule + 自定义轮函数），
用 DAC882X 已知明文逐块校准 → 纯静态 CLI。
素材全集齐：算法入口/40B 密钥串/'Blowfish' 选择/P 常数/schedule+轮函数地址。

## 第十轮：密钥派生核心函数完整反汇编落地

**0x166c9c..0x167083（128 轮调度）全文本已存 `re/sched_full.txt`（299 行）**。精确语义：
- 输入：eax=Self（P[0..7] 从对象加载）、edx=S 盒基址（32 项 dword 表）
- 状态 8 字：edx,ebx,eax = P[0..2]; 栈[esp+8..0x18] = P[3..7]
- **四段 × 32 轮**（各段选择树不同：段1 用轮号 i 索引 S[i]；段 2/3/4 用
  0x612b3c 索引字节流取 S[idx] 并加 0x61293c 的 dword 流，指针各 ++/+=4）
- 每轮：t = 选择树(P 八字)；t = ROTL(t,7) + ROTL(P7,21)；t += S[...] (+ dword)
- 状态环形移位一字，t 入头
- 结束：P[0..7] += 对应 8 字（写回对象）→ **P-array 终态**
- **两个全局数据源已读出**（dump 直读）：
  - 0x612b3c: 索引序列（值域 0-31）：05 0e 1a 12 0b 1c 07 10 00 17 14 16 01 0a 04 08 1e 03 15 09 11 18 1d 06 13 0c 0f 0d 02 19 1f 1b...
  - 0x61293c: dword 添加流：e6212845 7713d038 cf66 54be...
- **InitKey（0x16708c）**：GetMem(0x80)→S盒槽[ebx+0x18]；0x166650=版本分派
  （[ebx+0xb8]∈{3,4,5}，按密钥长度>20/>28 选）；P=π；call 0x15c9b8(dl=1) 下一环
- **剩余两环**：0x15c9b8（S 盒填充主链）；S 盒内容来源（可能=40B 密钥串变换）
- Python 重实现素材 100% 就绪（sched_full.txt + 两数据源 + π + 40B 密钥串）

## 第十一轮：S 盒布局与版本体系定性

- **S1 标准、S2-S4 定制**：dump 中 3 处完整标准 S1（0x612964/0x61b0dc/0x640110），
  其后 S2/S3/S4 均非标准值 → **三套完整 S 盒组（4×256 dword）对应版本 3/4/5**。
- **0x166650 版本分派 = 轮函数实现选择**：[ebx+0xc0] = 方法指针
  （v3→0x5666d0，v4→0x566960，v5→0x1666cd 后设置）——三套不同密码实现，
  40B 密钥(>28)→**v5**。
- 完整体系（.lib 管线 v5）：
  π P[0..7] + 128轮调度(sched_full.txt, 索引流0x612b3c + dword流0x61293c + 32项小S表)
  + v5 专属 S 盒组（三套之一，需确定哪套）+ v5 轮函数（0x1666cd 后的指针目标）。
- **下会话清单**：①读 0x1666cd 起的 v5 分支拿轮函数地址并反汇编；
  ②确定三套 S 盒组与版本的对应（初始化代码或运行时对象 +0x18 指向）；
  ③Python 重实现全链（素材 100% 在库）→ DAC882X 验证 → CLI → 388 库。

### 第十一轮补充
- **0x1666d0（[ebx+0xc0] v3 指针目标）= 128 轮调度的变体**：与 0x166c9c 同构
  （同栈帧/同两全局/同 π 加载，寄存器分配略异）→ 方法指针=密钥派生本体，
  v3/v4(0x566960)/v5 各一套选择树变体。
- 待找：加解密轮函数（调度函数族之外，预计 0x167100+ 或虚表其它槽）。

## 第十二轮：体系真身定案（数据泵+流式变换）

- **0x58f8c5 → 0x171084 → [密码器vt+0xc] = 0x16755c（数据泵）**：
  [esi+0x14]=64 模计数器、[esi+0x18]=128B 块缓冲；填满 128B 后
  `call [esi+0xc0](eax=[esi+0xc4]=Self主体, edx=&缓冲)`。
- **[esi+0xc0]（版本方法指针 0x5666d0/0x566960/0x166c9c）= 加解密变换本体**，
  不是密钥派生！0x166c9c 语义修正：
  - 状态 = 主体对象 P[0..7]（[eax+0x98..0xb4]）
  - 每轮：t = 选择树(8字)；t = ROTL(t,7)+ROTL(P7,21)；
    **t += dword[数据缓冲 + 索引字节*4]**（[esp+4]=edx=缓冲；索引字节取自
    0x612b3c 流，0-31）；t += dword[0x61293c 流]
  - 状态环形轮转，t 入头；4段×32=128 轮；末尾 P[0..7] += 8字终态（写回）
  - 128B 数据缓冲被原地消费（读）——输出机制在 0x16755c 后半或段结构内
- 40B 密钥串的作用位置待最后确认（应在初始化：P 初值 π 或索引/dword 流混合）。
- **下一步（终局）**：①拆 0x16755c 后半（0x1675c2..0x167620：输出/剩余处理）；
  ②0x166c9c 中段是否写缓冲（搜 [esp+4] 目标的写指令）；③重实现+校准。

### 第十二轮补充：泵全貌 + 输出机制疑点
0x16755c 全解：数据拷入 128B 缓冲([esi+0x18]) → 每次 128B 调 [esi+0xc0] 变换
（eax=[esi+0xc4]主体, edx=&缓冲）→ 尾部剩余拷入等下轮。
**疑点（终局入口）**：0x166c9c 变换对缓冲只读不写（grep [esp+4] 全是读）——
输出机制三解：①0x566960/0x1666d0 是加/解密两个方向（写缓冲的在另一个变体里）；
②CFB 式：P 状态即密钥流，与数据的 XOR 在泵或 Result 链；③P 终态即输出。
下会话第一动作：diff 0x566960 与 0x166c9c（找写缓冲的那份）。

## 第十三轮：对象系统全链打通

- **运行时 VMT 读取成功**（good_dump 流程+vmt_read.js）：[0x628b64]=0x569e88
  = 接口 vtable：slots = [0x56b844(分发), 0x56b924, 0x56b95c, **0x5597f8(+0xc 解密)**,
  0x5599c0, 0x559b58, 0x559af0, 0x56ab5c]。0x5597f8 与第一晚 RtlFreeHeap 回溯的
  0x597e5d/0x59b035 同区——闭环印证。
- 0x1597f8 = 流级解密编排（edx=源流/ecx=目标/[ebp+0xc]=长度/[ebp+8]=方向参数，
  0x159844 call [ecx+0] 分发到 0x56b844 系真正实现）。
- **多层对象体系**：容器→工厂→密码器→接口vtable→编排→实现，全部入口已定位，
  实现层（0x56b844 分发表的槽）是最后一段。
- 素材完备度：密钥串✓/π✓/常量流✓/变换函数✓/泵✓/vtable✓/编排✓——缺实现层
  最终槽与输出组装语义。
