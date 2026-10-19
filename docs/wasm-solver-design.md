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

## 5. 构建

```powershell
# 依赖：emsdk（已装到 D:\MyPrograms\emsdk）、Eigen 头文件
.\wasm\build.ps1
# 产物：wasm/dist/sparse_solver.mjs + sparse_solver.wasm
```

构建参数要点：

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
4. 构建可复现性：emsdk/Eigen 版本需锁定（记录在 build.ps1）。当前 `build.ps1` 仍 clone Eigen HEAD、emsdk 路径硬编码；已用 CI 固定产物 size+sha256（重建换版本必须更新哈希）作为过渡。
