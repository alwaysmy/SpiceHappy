# WASM 稀疏求解器（v1，已构建）

> 目标：给 TS 前端提供**原生级**稀疏 LU，替代纯 JS 稠密/稀疏求解；
> 运行时零 TINA、零 Python、零 GUI。
> 状态：已构建并通过基准；实数 + 复数（AC）两套 ABI 均已接入 `sim -s native`。

## 1. 解耦判断（结论：可以并行做）

求解器是**叶子依赖**，只吃线性代数数据，不碰网表/器件/分析语义：

```
netlist → MNA 装配 (TS) → CSC(A) + RHS(b) → [WASM 求解器] → x
```

接口只需要三件事：`factorize(A)`、`solve(b)`、`dispose()`。
因此可以与 TSC 静态导出、器件模型、仿真 API 并行开发，互不阻塞。
唯一需要提前约定的是 **CSC 数组格式**（列压缩、0-based、行索引 int32、值 float64）。

## 2. TS 接口

```ts
export interface SparseSolver {
  /** A: n×n, CSC, 0-based；调用一次后可多次 solve（线性瞬态/AC 频点复用） */
  factorize(n: number, indptr: Int32Array, indices: Int32Array, data: Float64Array): void;
  solve(b: Float64Array): Float64Array;
  dispose(): void;
}
```

- 线性瞬态：`factorize` 一次，每步只 `solve`（与 Python 原型同样的优化）；
- 非线性 Newton：每个迭代重新 `factorize`（或未来的 refactor 接口）；
- 多任务：每个 worker 持有独立 WASM 实例，避免共享状态。

## 3. WASM ABI（C 导出）

```c
int32_t slu_factorize(int32_t n, int32_t nnz,
                      const int32_t* indptr, const int32_t* indices,
                      const double* data);
int32_t slu_solve(const double* b, double* x);
void    slu_dispose(void);
int32_t slu_last_error(void);

/* AC：复数矩阵，实部/虚部分开传入 */
int32_t slu_factorize_c(int32_t n, int32_t nnz,
                        const int32_t* indptr, const int32_t* indices,
                        const double* re, const double* im);
int32_t slu_solve_c(const double* b_re, const double* b_im,
                    double* x_re, double* x_im);
void    slu_dispose_c(void);
int32_t slu_last_error_c(void);
```

- 返回码：0=成功，1=奇异/分解失败，2=参数错误，3=内存不足；
- 每个 WASM 实例一个全局求解器句柄（一次只服务一个任务）；
- 数组通过 `_malloc`/`HEAPF64.set` 传入；避免每次 solve 重新拷贝 A。

## 4. 实现选型

| 方案 | 许可 | 优点 | 缺点 |
|---|---|---|---|
| **Eigen SparseLU**（首选，header-only） | MPL2 | 集成最简单，C++ 直接编译 | 性能中等，符号分解较保守 |
| SuperLU（C） | BSD | 与 SciPy 同源，性能好 | 构建依赖多（BLAS/LAPACK） |
| UMFPACK | GPL（需确认） | 速度快 | 许可不适合闭源分发 |

**v1 用 Eigen SparseLU** 打通接口与性能基线；若不够快，再换 SuperLU（BSD）。

## 5. 构建（可复现：`wasm/PINS.json`）

```powershell
# 依赖：emsdk（PIN 的版本；默认找 D:\MyPrograms\emsdk 或 $env:EMSDK）+ git/网络（首次拉 Eigen）
.\wasm\build.ps1                          # 完整构建：校验 emsdk / 检出 Eigen pin / 编译 / 校验产物
.\wasm\build.ps1 -VerifyOnly              # 只校验入库产物与 PINS（本机无 emsdk 也能跑）
.\wasm\build.ps1 -ForceCheckout           # Eigen 树不在 pin 时强制 fetch+checkout
.\wasm\build.ps1 -AllowToolchainMismatch  # 本地实验：允许非 pin 的 emsdk（其他环境仍严格）
# 产物：wasm/dist/sparse_solver.mjs + sparse_solver.wasm
```

`wasm/PINS.json` 是构建的唯一事实来源（也是 CI 的校验输入）：

| 字段 | 内容 |
|---|---|
| `toolchain.emsdk.version` | 期望的 emsdk 版本（build.ps1 用 `emcc --version` 校验，不匹配默认报错） |
| `eigen.version` / `eigen.commit` | Eigen 版本与精确 commit；build.ps1 clone 后校验 `git rev-parse HEAD`，不一致默认拒绝（`-ForceCheckout` 可纠正） |
| `eigen.checkoutDir` | 本地构建依赖目录（不入 git） |
| `build.source` / `compiler` / `flags` | 编译输入与参数（`-O3 -std=c++17` 等） |
| `artifacts[]` | 每个入库产物的 `path/bytes/sha256`；构建后与 `-VerifyOnly` 都校验 |

**版本升级流程**：改 `PINS.json` → 用对应 emsdk/Eigen 重建 → 新产物哈希自动对上；若只重建不改 PINS，
脚本会以 "intentional rebuild? update wasm/PINS.json" 失败。CI 用 `node wasm/verify-pins.mjs`
（与 `tests/wasm-pins.test.ts` 同一套断言）保证入库产物没有悄悄偏离。

构建参数要点（PINS 已固化，改参数要同步 PINS 与产物哈希）：

- `-O3 -std=c++17`；
- `-sMODULARIZE=1 -sEXPORT_ES6=1`（Node ESM 直接 import）；
- `-sALLOW_MEMORY_GROWTH=1`（大电路）；
- `-sEXPORTED_FUNCTIONS=_malloc,_free,_slu_factorize,_slu_solve,_slu_dispose,_slu_last_error,_slu_factorize_c,_slu_solve_c,_slu_dispose_c,_slu_last_error_c`；
- `-sENVIRONMENT=node`（如要浏览器再开 web）。

## 6. 性能预期与验收

- WASM 相对原生 C++：约 1.5–3× 慢；
- 相对纯 JS 稠密 LU：n≥200 时预计 **10–50×**；
- 验收：
  1. 正确性：3×3、ladder n=100/400/1000 与 SciPy 对拍（相对误差 <1e-10）；
  2. 性能：n=400/1000 分解+求解时间，对比 SciPy 与纯 JS；
  3. 复用：线性瞬态 500 步，`factorize` 一次 vs 每步分解的时间差。

### 6.1 实测结果（2026-10-19）

环境：Windows / Node 24 / emsdk 6.0.12 / Eigen 3.4（git）。

| n | factorize | solve |
|---|---|---|
| 100 | 0.10 ms | 0.01 ms |
| 400 | 0.30 ms | 0.01 ms |
| 1000 | 1.09 ms | 0.04 ms |

同规模对比（2026-10-20 审计独立复测）：纯 JS `DenseSolver` n=400 factorize+solve ≈1.31 ms → WASM ≈0.303 ms，约 **4.3×**；AC n=1000（61 点）dense ≈1421 ms → WASM ≈161 ms，约 **8.8×**。
旧稿的"纯 JS 稠密 n=400 23.7 ms → 76×"与"SciPy n=1000 10.6 ms → 9×"来自 tina-re 原型的另一个 dense 替身，**本机不可复现**，不应作为性能宣传口径。
线性瞬态复用分解后，1000 节点 1000 步的求解部分约 23 ms（0.023 ms/步）。

## 7. 与仿真 API / 调度的关系

- `SolverId` 增加 `native-wasm`（或 `tina-native`）；
- 每个任务一个 WASM 实例；多 worker 用 `worker_threads`；
- 成本模型（`sim_schedule.py`）可直接预测 WASM 单任务耗时，用于 LPT 调度；
- 失败隔离：WASM 崩溃只影响当前 worker，主进程重启实例。

## 8. 风险

1. Eigen SparseLU 在极端病态矩阵上不如 SuperLU 稳（可换后端）；
2. WASM 内存增长策略需要压测（`ALLOW_MEMORY_GROWTH` 有重分配成本）；
3. 异常/abort 跨边界：C++ 侧不抛异常，统一返回码；
4. 构建可复现性：已由 `wasm/PINS.json` 锁定（emsdk 版本、Eigen commit、编译参数、产物 bytes+sha256）；`build.ps1` 校验/检出这些 pin，CI 用 `wasm/verify-pins.mjs` 防止产物悄悄偏离。残余风险是 pin 的 Eigen commit 需在有网络环境用 `git rev-parse` 复核一次（本机审计环境无法访问上游）。

## 9. 符号复用 ABI（v0.10.0 已落地）

**动机**：v0.8 5k RC `.ac`（61 频点）实测 WASM 复数 LU 占 engine 墙钟 **74.6%**
（engine 141.6 ms / LU 105.6 ms，本机 2026-10-20 复测）。当前 ABI 的
`slu_factorize_c()` 每个频点都做一遍：CSC→triplet→`setFromTriplets`→
`analyzePattern`→`factorize`。AC 拓扑固定时 CSC 模式不变，symbolic 阶段可以只做一次。

**新 ABI（附加导出，向后兼容）**：

```c
int  slu_analyze_c(int n, int nnz, const int* indptr, const int* indices,
                   const double* data_re, const double* data_im);  /* 0/2/3/4 */
int  slu_factor_c(const double* data_re, const double* data_im);   /* 0 ok / 1 numeric fail / 2 no pattern */
int  slu_pattern_n_c(void); int slu_pattern_nnz_c(void);
```

- `slu_analyze_c` 以首频点的非零结构建立 `g_Ac`，并记录 **caller CSC 位置 k → Eigen
  value 全局位置** 的映射（compressed-column：`outerIndexPtr()[j] + 列内 offset`；
  `InnerIterator::index()` 是行号，不能直接用）。`g_Ac.nonZeros() != triplet 数`（重复项被
  合并）时返回 4，调用层回退。
- `slu_factor_c` 只把 re/im 写入映射位置后调用 `factorize()`；Eigen 复用 `analyzePattern`
  的 symbolic 结果，不重建 triplet、不排序、不重新分配矩阵。首频点为显式零的位置不进入
  Eigen 存储；若后续频点该位置变为非零（结构变化），返回 5 让调用层一次性回退完整分解。
- 调用层：`ComplexSparseSolver.analyzePatternComplex?()` / `factorizeNumericComplex?()` /
  `supportsSymbolicReuse`（`src/core/sim/sparse-solver.ts`）；`NativeCircuit.solveAc()`
  的 AC 快路径（`factorizeFastAc()`，`src/core/native/circuit.ts`）在 artifact 支持时
  每电路 analyze 一次，之后每频点 numeric+solve；任何 ABI 失败一次性回退到
  `factorizeComplex()` 全分解（不会留下错误结果）。

**构建与落地（v0.10.0）**：本机 emsdk 下载受限（668 MB SDK 经代理仅 ~20 KB/s），改为
**GitHub-hosted Ubuntu 构建**：`.github/workflows/wasm-prototype.yml` 用
`mymindstorm/setup-emsdk@v14`（6.0.12）+ Eigen 3.4.0 tag，`wasm/build-prototype-ci.sh`
读取 `wasm/PINS.json` 的编译参数并追加新 exports，产物作为 workflow artifact 下载后
经 `wasm/verify-pins.mjs` 校验、落入 `wasm/dist` 并更新 PINS（bytes/sha256/flags）。

真实产物暴露并修复的两处问题（原生 Eigen 代理未覆盖）：
1. `SparseLU::info()` 断言 `m_isInitialized`，该标志由 `factorize()` 设置；
   `analyzePattern` 后必须先在 `slu_analyze_c` 内做一次 numeric factorize（首频点值），
   之后才能安全查 `info()`。
2. 值位置映射必须用 compressed-column 全局索引；用 `InnerIterator::index()`（行号）会让
   多列矩阵值错位，表现为 `f3db=NaN`/2×2 探针 x0=0.2（期望 0.25）。

**真实 wasm A/B（同机，v0.9 基线 → v0.10）**：5k RC `.ac` engine **121.4→82.2 ms（1.48×）**，
analyze **178.8→118.6 ms（1.51×）**；整套 58 files / 623 tests 绿，数值与旧 artifact
（单元测试 + ngspice 对拍）一致。

**原生 Eigen 代理实验（设计阶段，保留作对照）**（同一 C++ 代码路径、Eigen 3.2.5 + mingw g++，
5k RC AC 61 频点：n=5002、nnz=15003、CSC 模式 61 个频点完全一致）：

| 路径 | 总时间 | 分解 | 其它 |
|---|---|---|---|
| 旧 ABI（每频点 analyze+factorize） | 165.9 ms | factorize 122.5 ms | triplet 重建 11.2 ms + analyze 27.3 ms + solve 9.5 ms |
| 新 ABI（analyze 一次 + 每频点 numeric） | 125.7 ms | factorize 118.4 ms | analyze 0.68 ms + 写值 0.61 ms + solve 9.6 ms |

- **kernel 级 1.32×**；两路径解**逐位相同**（max |Δx| = 0），且与 wasm engine 捕获解
  abs diff 1.6e-15（相对差 3.5e-12 由极小分量放大，非 ABI 差异）。
- 设计阶段按符号+重建占比（≈24%）投影 engine 约 1.20–1.25×；真实重编后实测 1.48×，
  原因是 wasm 侧 triplet 重建/analyze 占比高于原生代理。

