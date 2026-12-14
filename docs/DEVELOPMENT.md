# 开发规范（DEVELOPMENT）

> **改代码前必读。** 本文规定：代码风格、测试要求、以及**文档维护机制**
> （用户明确要求后续开发持续维护文档）。

---

## 1. 环境要求

| 组件 | 版本 | 说明 |
|---|---|---|
| Node | 20+（实测 24.19） | |
| uv | 任意近期版 | spice-crypt（Python）与 Frida venv 的管理 |
| **pwsh 7** | 7.x | **所有 PowerShell 一律用 `pwsh`，不要用 `powershell.exe`（PS 5.1）** |

### 为什么必须用 pwsh 7

PS 5.1 反复导致问题（都已踩过）：
- 无 BOM 的 UTF-8 脚本被按 ANSI 读 → 中文字面量全毁（TINA 按钮文本匹配失败）
- 引号转义在 Git Bash ↔ PS 之间反复出错
- `curl`/`Invoke-WebRequest` 别名冲突；DPAPI 程序集加载失败

pwsh 7 默认 UTF-8、语法一致。**新写脚本用 `pwsh -NoProfile -File x.ps1` 调用。**

```powershell
# 正确
pwsh -NoProfile -Command "Get-Process tina | Stop-Process -Force"

# 错误（不要用）
powershell -NoProfile -Command "..."
```

---

## 2. 代码组织约定

### 分层原则

```
core/     纯逻辑，无 IO 副作用，可被任意外壳调用
          （raw 解析、测量、统计、比对、参数展开）
solvers/  求解器驱动：统一接口 + 能力声明
cli/      CLI 薄壳：参数解析 + 输出格式化，逻辑一律委托 core
server/   HTTP 薄壳：同上
```

**新功能放哪的判断**：
- 能被 CLI 和 HTTP 同时用 → `core/`
- 只跟某个求解器打交道（命令行拼装、版本探测）→ `solvers/<id>.ts`
- 纯粹是参数解析/输出排版 → `cli/` 或 `server/`

**反例**：不要把业务逻辑写进 `cli/`。已有的 `cli/decrypt.ts` 里有个例外
（`detectModelFormat` 属于 core 语义），重构时宜移入 `core/decrypt/`。

### TypeScript 规范

- `strict: true` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`（已配置）
- 可选属性赋值用展开写法避免 `exactOptionalPropertyTypes` 报错：
  ```ts
  // 对
  return { ...(x ? { timeoutMs: x } : {}) };
  // 错（exactOptionalPropertyTypes 会拒绝 undefined）
  return { timeoutMs: x ?? undefined };
  ```
- 不用 `any`；外部输入先校验（见 `server.ts` 的 `readJsonBody` + 逐字段校验）
- 相对导入必须带 `.js` 后缀（NodeNext 模块解析）

### 错误处理

- core 层抛 `Error` 带上下文（哪个文件、哪个阶段）
- 求解器失败要附上输出尾部（`stdout/stderr` 最后几行），便于诊断
- **不吞异常**：catch 后要么处理要么加信息重抛

---

## 3. 测试要求

```bash
npm test                 # 全量（合并后以 npm run check 为准；当前约 72 个测试文件 / 761 个用例）
npx vitest run tests/sweep.test.ts    # 单文件

# spice-crypt（vendored Python，pytest）：走项目环境；裸 python -m pytest 会缺 package metadata
uv run --project spice-crypt python -m pytest spice-crypt/tests -q
```

### 什么必须有测试

| 类型 | 要求 |
|---|---|
| 纯函数（解析/统计/展开） | **必须有**，用真实数据或构造样本 |
| 外部工具集成 | 用 golden 文件（如 `examples/smoke/*/` 的真实 raw） |
| CLI 命令 | 至少手工验证一次并把结果记入文档 |
| 求解器交互 | 修正为可复现的 fixture（如 `tests/fixtures/noise/`） |

### 测试数据放哪

```
tests/fixtures/       固定样本（提交进 git，如 noise raw）
examples/smoke/       golden raw（三方求解器的小电路产物）
examples/*/           可运行示例（含 .net 与说明）
```

**不要把一次性实验脚本放进 `src/`**；探索性脚本放 `tests/probes/`（可以不维护，
但要能看出是实验性的）。

---

## 4. 文档维护机制 ⭐

> 用户明确要求："后续开发也要持续维护文档"。

### 4.1 文档职责划分

| 文档 | 该写什么 | 不该写什么 |
|---|---|---|
| `HANDOVER.md` | 现状、待办、关键决策索引 | 会随代码变化的细节 |
| `README.md` | 项目概览、命令速查、快速开始 | 深入的技术细节 |
| `docs/architecture.md` | 架构决策与**依据**、模块职责 | 操作步骤（放下面的 playbook） |
| `docs/measurement-playbook.md` | 测量/扫描/MC 的实操经验与坑 | 架构决策 |
| `docs/patches-and-convergence.md` | 补丁账本（分级 + 溯源）、收敛技巧 | 通用架构 |
| `docs/tina-*.md` | TINA 专项研究/配方 | 其他求解器内容 |
| `docs/tsc-static-design.md` | TSC 格式事实、架构、边界、验收 | 状态、计划、修复日志 |
| `docs/tsc-static-plan.md` | TSC 目标、阶段、决策、状态、开放问题 | 代码级格式细节 |
| `docs/tsc-static-history.md` | TSC 历史批跑与修复记录 | 当前计划/验收依据 |
| `docs/DEVELOPMENT.md` | 本文件：规范与机制 | 项目状态（放 HANDOVER） |

### 4.2 什么时候必须更新文档（硬性）

| 触发条件 | 更新哪里 |
|---|---|
| 新增/修改 CLI 命令 | `README.md` 命令清单 + `HANDOVER.md` 状态表 |
| 新增架构决策（选型、依赖、协议） | `docs/architecture.md`（含**依据与实测数据**） |
| TSC 决策/阶段/状态变化 | `docs/tsc-static-plan.md`（决策/阶段/开放问题） |
| 发现新坑/新的收敛技巧 | 对应 playbook（measurement 或 patches-and-convergence） |
| 对模型文件做新补丁 | `docs/patches-and-convergence.md` 补丁账本（必须分级 A/B/C/D） |
| 完成/放弃一个待办 | `HANDOVER.md` 状态表（完成的移到"已完成"，放弃的写原因） |
| 新增外部依赖或 vendored 组件 | `README.md` 部署表 + `docs/architecture.md` |
| 里程碑推进 | `HANDOVER.md` 里程碑表 + `README.md` 里程碑 |

### 4.3 文档写作规范

1. **实测优先**：写"实测 X 与理论 Y 误差 <0.3%"，不写"性能良好"
2. **标注日期**：任何"当前状态"类陈述带日期（`2026-09-29`），因为环境会变
3. **诚实记录失败**：失败的方案要写进文档（避免后人重走），注明确切原因
4. **可执行**：命令要能直接复制运行（用真实的绝对路径或明确的占位符）
5. **中文为主**：面向中文用户；代码/命令/专有名词保留英文
6. **不写元文案**：不要写"本文档旨在……"这类废话，直接给信息

### 4.4 提交前检查清单

```bash
npm run check    # 三合一：类型检查 + 测试全绿 + 文档一致性
```

或分开跑：

```bash
npx tsc --noEmit                  # 类型干净
npm test                          # 测试全绿
npm run docs:check                # 文档-代码一致性
git status                        # 确认没有误提交大文件/密钥
```

**`docs:check` 做了什么**（实现在 `scripts/docs-consistency.mjs`）：
- README 提到的 CLI 命令都真实存在（反向也查：CLI 有的命令 README 必须提到）
- 所有文档里的相对链接指向存在的文件
- 文档引用的 npm script 都真实存在

**改动涉及 CLI 或文档时，这个检查必须通过再提交。**

文档侧自查：
- [ ] 改了 CLI 命令 → README 更新了吗？
- [ ] 踩了新坑 → 对应 playbook 记录了吗？
- [ ] 状态变化 → HANDOVER 更新了吗？
- [ ] 新决策 → architecture.md 记依据了吗？

---

## 5. 与外部系统的交互约定

### 求解器调用

- 统一走 `core/sim/run.ts` 的 `runNetlist()`（超时、临时目录、产物定位都封装好了）
- **ngspice 只能用控制台版**：`tools/ngspice/Spice64/bin/ngspice_con.exe` 加 `-b`（批处理）；
  **禁止**直接执行 `ngspice.exe`（GUI 程序，`--version` 也会弹窗；`-b` 遇错时仍可能弹
  "Ngspice Info"）。查版本用 `ngspice_con.exe --version`；手动调试也走 console 二进制。
- **LTspice 只能无头**：`-Run` / `-b`，不得留下 GUI 窗口。
- workDir 生命周期：默认临时目录由消费方在产物消费完后 `cleanupWorkDir(result)` 清理
  （CLI/编排层已接线；直接调用 `runNetlist()` 的库代码要自己清理）——语义见
  `docs/architecture.md` §5.5
- 求解器能力差异用 `solvers/types.ts` 的 `SolverCapabilities` 声明
- 新增求解器：实现 `Solver` 接口 + 在 `registry.ts` 注册 + `config.ts` 加已知路径

### Python 工具（tina-decrypt / spice-crypt）

- 通过子进程调用，不用 Node 绑定
- Python 环境由 `spicehappy setup` 创建（`.venv-frida/`，不入 git）
- 调用前用 `resolveFridaPython` / `resolveSpiceCryptDir` 校验存在性

### Windows GUI 自动化（TINA）

- 窗口查找用 Python ctypes；**文件对话框交互必须 Frida 进程内**
  （跨进程 `SetWindowText`+`BM_CLICK` 对 Delphi 对话框无效）
- 详见 `docs/tina-automation.md`

---

## 6. 权限与合规边界

| 事项 | 边界 |
|---|---|
| 模型解密 | 仅用于互操作（已合法获得的模型）；引 17 U.S.C. §1201(f) 与欧盟软件指令第 6 条 |
| vendored 组件 | `spice-crypt`（AGPL-3.0）保持独立目录、保留 LICENSES 与版权声明 |
| ngspice | Modified BSD，允许二进制再分发，保留 COPYING（已放 `tools/ngspice/Spice64/docs/`） |
| 专有软件 | LTspice/QSPICE/TINA-TI **不内置**，只检测与引导用户安装 |
| 解密产物 | **不提交进 git**（厂商版权文本），由 `.gitignore` 保证 |

## Linux 环境下使用 LTspice-Wine 对比回归

仓库内置了可移植的 headless 包装脚本 `scripts/ltspice-wine.sh`，自动处理 `Xvfb` 虚拟显示、POSIX → Wine `Z:` 路径转换与常见 `LTspice.exe` 路径探测：

```bash
# 1. 检查本机 wine / Xvfb / LTspice.exe 环境
npm run ltspice:check

# 2. 直接以 LTspice 作为参考求解器运行 37 路回归基准
npm run bench:ltspice

# 3. 自定义 LTspice 路径或 Wine 前缀
LTSPICE_EXE=/path/to/LTspice.exe WINEPREFIX=$HOME/.wine ./scripts/ltspice-wine.sh -b circuit.cir
```
