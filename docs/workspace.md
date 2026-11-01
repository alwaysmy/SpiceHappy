# 仿真工作区（workspace）

> 2026-11-02 起，仿真的输入副本、raw/log 与 run manifest 不再写入系统 `%TEMP%`。

## 目录布局

```
<workspace>/
  workspace.json
  runs/
    20261101T183245Z-kz9ejr-ltspice/
      .active                运行中标记（pid；异常退出后用于识别）
      .keep                  --keep 或手工保留标记
      spicehappy-run.json
      <netlist>.cir / .raw / .log / .op.raw / deps...
```

## 根目录解析（从高到低）

1. CLI `--workspace <dir>`（run）
2. 环境变量 `SPICEHAPPY_WORKSPACE`
3. `spicehappy.json` 的 `workspaceDir`
4. 网表所在项目：向上找最近的 `spicehappy.json` 或 `.git`，使用 `<project>/.spicehappy/workspace`
5. 用户缓存：
   - Windows：`%LOCALAPPDATA%\SpiceHappy\workspace`
   - Unix：`$XDG_CACHE_HOME/spicehappy/workspace` 或 `~/.cache/spicehappy/workspace`

`.spicehappy/` 已加入 `.gitignore`。

## 生命周期

- `run`/`sim`/`sweep` 默认在 `<workspace>/runs/<utc>-<id>-<solver>/` 创建 run 目录。
- 正常 CLI 成功后：产物被消费，默认目录按原语义清理；`--keep` 保留并在目录写 `.keep`。
- 异常/被终止：目录留在 workspace（不在系统 temp），由 `workspace prune` 清理；`.active`
  记录 pid，若进程仍存活则 prune 跳过。
- 不再使用 `os.tmpdir()` 作为仿真运行根；内部临时文件（.asc 导入中间产物等）另行处理。

## 命令

```bash
spicehappy workspace path   [netlist] [--workspace <dir>]
spicehappy workspace status [netlist] [--json]
spicehappy workspace prune  [netlist] [--dry-run] [--max-age-days 30] [--max-runs 200]
```

`status` 显示 runs 数量、active/kept 数与总字节；`prune` 只处理 `<workspace>/runs/` 下的
目录，保留 `.keep`、活跃 pid 与最近 `max-runs` 个；`--dry-run` 只报告不删除。

## 与旧 `%TEMP%\spicehappy-ltspice-*` 的关系

旧版本的默认临时目录在 `%TEMP%`；新版本不再生成该类目录。历史遗留目录可由用户手动清理，
或先 `workspace status` 确认新 workspace 为空后再处理；工具不会自动删除旧 `%TEMP%` 内容。
