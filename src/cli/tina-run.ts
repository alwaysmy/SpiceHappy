import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, resolveFridaPython, resolveTinaExe, type SpiceHappyConfig } from '../config.js';

/**
 * spicehappy tina-run —— 运行现成 .TSC 并导出（网表/结果文本）。
 *
 * 实现要点见 docs/tina-automation.md：对话框交互必须进程内（Frida），
 * 窗口查找与命令发送用 Python ctypes（混合方案）。
 */

export interface TinaRunOptions {
  config?: string;
  export: string;
  analysis?: string;
  exportCmd?: string;
  exportTarget?: 'editor' | 'result';
  dialogTitle?: string;
  timeout?: string;
  json?: boolean;
}

export interface TinaRunExecution {
  code: number;
  log: string;
  exportPath: string;
}

const RUNNER = path.resolve(import.meta.dirname, '..', '..', 'tools', 'tina-run', 'tina_run.py');

/**
 * 启动 TINA GUI 自动化并等待导出完成（不打印、不设置 exitCode）。
 * `tina-run` 命令与 `tina-export` 共用这一层。
 */
export async function runTinaRunner(tsc: string, opts: TinaRunOptions): Promise<TinaRunExecution> {
  if (!existsSync(RUNNER)) {
    throw new Error(`tina runner not found: ${RUNNER}`);
  }
  const config: SpiceHappyConfig = await loadConfig(opts.config);
  const frida = resolveFridaPython(config);
  if (!frida) {
    throw new Error(
      'Frida environment not found (needed for the file-dialog interaction). ' +
      'Run `spicehappy setup` or set decrypt.tina.fridaPython / SPICEHAPPY_FRIDA_PY.',
    );
  }
  const tina = resolveTinaExe(config);
  if (!tina) {
    throw new Error('tina.exe not found. Install TINA-TI or set decrypt.tina.exe / SPICEHAPPY_TINA.');
  }

  const exportPath = path.resolve(opts.export);
  const args = [
    RUNNER,
    '--tsc', path.resolve(tsc),
    '--export', exportPath,
    '--tina', tina,
    ...(opts.analysis ? ['--analysis', opts.analysis] : []),
    ...(opts.exportCmd ? ['--export-cmd', opts.exportCmd] : []),
    ...(opts.exportTarget ? ['--export-target', opts.exportTarget] : []),
    ...(opts.dialogTitle ? ['--dialog-title', opts.dialogTitle] : []),
    ...(opts.timeout ? ['--timeout', opts.timeout] : []),
  ];

  const result = await new Promise<{ code: number; log: string }>((resolve) => {
    const child = spawn(frida, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => (log += d.toString()));
    child.stderr.on('data', (d) => (log += d.toString()));
    child.on('close', (code) => resolve({ code: code ?? 1, log }));
  });

  return { ...result, exportPath };
}

export async function tinaRunCommand(tsc: string, opts: TinaRunOptions): Promise<void> {
  const result = await runTinaRunner(tsc, opts);
  const exportPath = path.resolve(opts.export);

  if (opts.json) {
    const ok = existsSync(exportPath);
    console.log(JSON.stringify({
      tsc: path.resolve(tsc),
      export: exportPath,
      ok,
      exitCode: result.code,
      log: result.log.split('\n').slice(-8),
    }, null, 2));
  } else {
    process.stdout.write(result.log);
  }
  if (result.code !== 0) process.exitCode = result.code;
}
