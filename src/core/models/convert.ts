/**
 * TINA 私有引擎模型 → 标准 SPICE 转换（调用 bundled 离线 Python 工具）。
 *
 * 背景：TINA SPICELIB 中有少量库使用 TINA 引擎专有器件（`Y` + `.MODEL COMP/AMPLI`），
 * 其它求解器无法解析。`tools/tina-private-convert/tina_private_convert.py` 是纯离线的
 * 转换原型（无 TINA/Frida 依赖），本模块是它的产品化调用层：
 *   - 解析 Python 解释器（config.python > env SPICEHAPPY_PYTHON > PATH）；
 *   - 定位 bundled 工具脚本（`packageRoot()/tools/tina-private-convert/`）；
 *   - 生成输出网表 + JSON 转换报告，把退出码/报告映射成结构化结果。
 *
 * fail-closed 语义：默认 `onUnsupported: 'reject-file'` —— 有不可转换块时不写输出、
 * 返回 failed；`'warn'` 才允许写"可转换子集"并在报告里列 rejected（绝不静默造假）。
 * 详见 `tools/tina-private-convert/README.md` 与
 * `audit/exec/research-private-model-conversion.md`。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  loadConfig,
  packageRoot,
  resolveDecryptedDir,
  resolvePythonDetailed,
  type ResolvedPath,
  type SpiceHappyConfig,
} from '../../config.js';

/** 转换器脚本相对 package root 的位置。 */
const CONVERT_TOOL_REL = ['tools', 'tina-private-convert', 'tina_private_convert.py'];

/** 转换器自身的配置/环境问题（CLI 只打印单行 error + 非零退出）。 */
export class ModelsConvertError extends Error {
  override name = 'ModelsConvertError';
}

export type ConvertDialect = 'pspice' | 'ngspice';
export type ConvertOnUnsupported = 'reject-file' | 'warn';

export interface ConvertReportRejection {
  block: string;
  reason: string;
}

export interface ConvertReportYDevice {
  block: string;
  line: string;
  model: string;
  model_type: string;
  nodes: number;
  converted_to?: string;
}

/** `tina_private_convert.py --report` 写出的 JSON 结构（字段与工具保持一致）。 */
export interface ConvertToolReport {
  input: string;
  dialect: ConvertDialect;
  status: 'ok' | 'partial' | 'failed';
  blocks_total: number;
  blocks_converted: number;
  blocks_rejected: ConvertReportRejection[];
  y_devices: ConvertReportYDevice[];
  inlined: string[];
  warnings: string[];
  errors: string[];
  output?: string | null;
}

export interface ConvertModelOptions {
  /** 输出目录（默认：config.decryptedDir / env SPICEHAPPY_DECRYPTED_DIR / ./decrypted-tina） */
  out?: string;
  dialect?: ConvertDialect;
  /** TINA_SMPSM.lib：内联 B 类跨库子电路 */
  smpsm?: string;
  /**
   * `reject-file`（默认，fail-closed：不可转换则不写输出）或
   * `warn`（写可转换子集 + 在报告里列 rejected/warnings）。
   */
  onUnsupported?: ConvertOnUnsupported;
  /** 显式 config 路径（与其它命令一致）；也可直接传已加载的配置对象（测试用）。 */
  config?: string | SpiceHappyConfig;
  /** 显式 Python 解释器（测试/嵌入用；默认走 config/env/PATH 解析链）。 */
  python?: string;
  timeoutMs?: number;
}

export interface ConvertModelResult {
  /** 输入 .lib 的绝对路径 */
  input: string;
  /** 生成的网表路径；fail-closed 失败时为 null */
  output: string | null;
  /** 转换报告 JSON 路径（转换器总会写；管道失败时可能为 null） */
  reportPath: string | null;
  dialect: ConvertDialect;
  /** 转换器报告状态：ok | partial（warn 模式有拒绝块） | failed */
  status: 'ok' | 'partial' | 'failed';
  onUnsupported: ConvertOnUnsupported;
  blocks: { total: number; converted: number; rejected: number };
  rejected: ConvertReportRejection[];
  warnings: string[];
  errors: string[];
  yDevices: number;
  inlined: string[];
  tools: { python: string; pythonSource: string; script: string };
}

/** bundled 转换器脚本路径解析（package 自带，缺失说明安装不完整）。 */
export function resolveConvertToolDetailed(): ResolvedPath {
  const script = path.join(packageRoot(), ...CONVERT_TOOL_REL);
  return existsSync(script)
    ? { path: script, source: 'bundled' }
    : {
        path: null,
        source: 'missing',
        hint: `bundled converter missing: ${script} (reinstall spicehappy; the tool ships in tools/tina-private-convert/)`,
      };
}

/** 输出文件名规则（稳定、可预测）：`<stem>.converted[.ngspice].lib` + `<stem>.converted...report.json`。 */
export function convertOutputNames(
  input: string,
  dialect: ConvertDialect,
): { output: string; report: string } {
  const stem = path.basename(input, path.extname(input));
  const suffix = dialect === 'ngspice' ? 'converted.ngspice' : 'converted';
  return { output: `${stem}.${suffix}.lib`, report: `${stem}.${suffix}.report.json` };
}

async function resolveConfig(config: string | SpiceHappyConfig | undefined): Promise<SpiceHappyConfig> {
  if (config === undefined) return loadConfig();
  return typeof config === 'string' ? loadConfig(config) : config;
}

interface SpawnOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

/** 运行转换器（spawn，无 shell，windowsHide 保证 headless）。 */
async function runConverter(
  python: string,
  script: string,
  args: string[],
  timeoutMs: number,
): Promise<SpawnOutcome> {
  return new Promise<SpawnOutcome>((resolvePromise, rejectPromise) => {
    const child = spawn(python, [script, ...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(
        new ModelsConvertError(
          `converter timeout after ${timeoutMs} ms (python ${python}); raise --timeout or check the tool`,
        ),
      );
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('latin1');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('latin1');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        new ModelsConvertError(
          `cannot start python '${python}': ${err.message}; install Python 3, or set config \`python\` / env SPICEHAPPY_PYTHON`,
        ),
      );
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** 把转换器报告读成结构化结果（报告缺失/损坏时抛错，便于 CLI 给单行 error）。 */
async function readToolReport(input: string, reportPath: string, spawnOutcome: SpawnOutcome): Promise<ConvertToolReport> {
  if (!existsSync(reportPath)) {
    throw new ModelsConvertError(
      `converter produced no report (exit ${spawnOutcome.code}): ${spawnOutcome.stderr.trim() || spawnOutcome.stdout.trim() || '(no output)'}`,
    );
  }
  try {
    return JSON.parse(await readFile(reportPath, 'utf8')) as ConvertToolReport;
  } catch (err) {
    throw new ModelsConvertError(`converter report is not valid JSON (${reportPath}): ${(err as Error).message}`);
  }
}

/**
 * 把 TINA 私有模型 `.lib` 转成标准 SPICE 网表。
 *
 * - 返回结构化结果（不打印、不设 exitCode）——CLI/未来的 MCP 共用同一数据层；
 * - 转换器本身的 fail-closed（rejected 块）映射为 `status`，不是异常；
 * - 环境/参数问题（python 缺失、工具缺失、输入不存在）抛 `ModelsConvertError`。
 */
export async function convertModelFile(
  file: string,
  opts: ConvertModelOptions = {},
): Promise<ConvertModelResult> {
  const cfg = await resolveConfig(opts.config);
  const dialect: ConvertDialect = opts.dialect ?? 'pspice';
  const onUnsupported: ConvertOnUnsupported = opts.onUnsupported ?? 'reject-file';
  if (dialect !== 'pspice' && dialect !== 'ngspice') {
    throw new ModelsConvertError(`invalid dialect '${String(dialect)}' (expected pspice | ngspice)`);
  }
  if (onUnsupported !== 'reject-file' && onUnsupported !== 'warn') {
    throw new ModelsConvertError(
      `invalid onUnsupported '${String(onUnsupported)}' (expected reject-file | warn)`,
    );
  }

  const input = path.resolve(file);
  if (!existsSync(input)) throw new ModelsConvertError(`input model not found: ${input}`);

  const script = resolveConvertToolDetailed();
  if (!script.path) throw new ModelsConvertError(script.hint ?? 'bundled converter missing');

  const python: ResolvedPath = opts.python
    ? { path: opts.python, source: 'config' }
    : resolvePythonDetailed(cfg);
  if (!python.path) throw new ModelsConvertError(`Python 3 not found: ${python.hint ?? 'unknown'}`);

  if (opts.smpsm !== undefined && !existsSync(path.resolve(opts.smpsm))) {
    throw new ModelsConvertError(`--smpsm file not found: ${path.resolve(opts.smpsm)}`);
  }

  const outDir = opts.out !== undefined ? path.resolve(opts.out) : (resolveDecryptedDir(cfg).path as string);
  await mkdir(outDir, { recursive: true });
  const names = convertOutputNames(input, dialect);
  const outputPath = path.join(outDir, names.output);
  const reportPath = path.join(outDir, names.report);

  // 转换器只认 reject-file | reject-block；产品化的 warn 映射到 reject-block（写子集 + 报告）。
  const converterMode = onUnsupported === 'warn' ? 'reject-block' : 'reject-file';
  const args = [
    input,
    '--out',
    outputPath,
    '--report',
    reportPath,
    '--dialect',
    dialect,
    '--on-unsupported',
    converterMode,
    '--quiet',
  ];
  if (opts.smpsm !== undefined) args.push('--smpsm', path.resolve(opts.smpsm));

  const spawned = await runConverter(python.path, script.path, args, opts.timeoutMs ?? 120_000);
  // 0=ok, 2=fail-closed, 3=partial(warn)；其它退出码说明 Python 侧异常（代码 bug/环境）。
  if (spawned.code !== 0 && spawned.code !== 2 && spawned.code !== 3) {
    throw new ModelsConvertError(
      `converter failed (exit ${spawned.code}): ${spawned.stderr.trim() || spawned.stdout.trim() || '(no output)'}`,
    );
  }

  const report = await readToolReport(input, reportPath, spawned);
  const status: ConvertModelResult['status'] = report.status;
  return {
    input,
    output: existsSync(outputPath) ? outputPath : null,
    reportPath: existsSync(reportPath) ? reportPath : null,
    dialect,
    status,
    onUnsupported,
    blocks: {
      total: report.blocks_total,
      converted: report.blocks_converted,
      rejected: report.blocks_rejected.length,
    },
    rejected: report.blocks_rejected,
    warnings: report.warnings,
    errors: report.errors,
    yDevices: report.y_devices.length,
    inlined: report.inlined,
    tools: { python: python.path, pythonSource: python.source, script: script.path },
  };
}
