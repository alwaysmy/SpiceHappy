#!/usr/bin/env node
/**
 * CLI entry point.
 *
 * Command implementations are loaded **lazily** inside their actions: registering
 * the commands only needs `commander` + the version, so `--version` / `--help` do
 * not pay for importing the solver registry, the HTTP server, the MCP SDK or the
 * TSC parser. The type-only imports below are erased at compile time.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Command } from 'commander';
import { packageVersion } from '../version.js';
import type { runCommand } from './run.js';
import type { lintCommand } from './lint.js';
import type { workspaceCommand } from './workspace.js';
import type { compareCommand, compareRawCommand } from './compare.js';
import type { tinaExtract, tinaInventory } from './tina.js';
import type { tinaDecrypt } from './tina-decrypt.js';
import type { setupCommand } from './setup.js';
import type { tinaRunCommand } from './tina-run.js';
import type { tinaExportCommand } from './tina-export.js';
import type { tscExportCommand } from './tsc-export.js';
import type { decryptCommand } from './decrypt.js';
import type { modelsConvertCommand } from './models.js';
import type { sweepCommand } from './sweep.js';
import type { simCommand } from './sim.js';
import type { mcCommand } from './mc.js';
import type { schematicCommand } from './schematic.js';
import type { schemaCommand } from './schema.js';
import type { verilogCommand } from './verilog.js';

const execFileAsync = promisify(execFile);

/** 读取 exe 的 FileVersion（Windows）；pwsh 不可用时返回 null，不阻断 doctor。 */
async function fileVersion(exe: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'pwsh',
      ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.FileVersion`],
      { timeout: 8000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const program = new Command();

program.name('spicehappy').description('Multi-solver SPICE agent toolkit (LTspice / ngspice / QSPICE / native)').version(packageVersion());

program
  .command('run <netlist>')
  .description('Run a netlist on one or more solvers and report structured measurements')
  .option('-s, --solver <id[,id...]>', 'solvers to run: ltspice, ngspice, qspice or all', 'ltspice')
  .option('--json', 'emit machine-readable JSON', false)
  .option('--diag', 'emit operating-point diagnostics (rail-clamped nodes, near-zero branches)', false)
  .option('--timeout <ms>', 'per-solver timeout in milliseconds', '120000')
  .option('-k, --keep', 'keep the working directory (printed in output)', false)
  .option('--workspace <dir>', 'workspace root for run artifacts (default: project .spicehappy/workspace)')
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (netlist: string, opts: Parameters<typeof runCommand>[1]) => {
    const { runCommand } = await import('./run.js');
    await runCommand(netlist, opts);
  });

program
  .command('lint <netlist>')
  .description('Zero-simulation static SPICE netlist check (subckt pins, duplicates, models, dangling nodes)')
  .option('--subckt <name>', 'verify that the named .subckt exists')
  .option('--pins <a,b,c>', 'expected comma-separated pin list for --subckt')
  .option('--target <engine>', 'target engine compatibility checks (native|ngspice|ltspice)')
  .option('--forbid <directives>', 'comma-separated forbidden dot-directives (e.g. .alter,.control)')
  .option('--strict', 'treat warnings as failures (exit code 1)', false)
  .option('--json', 'emit machine-readable JSON', false)
  .action(async (netlist: string, opts: Parameters<typeof lintCommand>[1]) => {
    const { lintCommand } = await import('./lint.js');
    await lintCommand(netlist, opts);
  });

program
  .command('workspace [action] [netlist]')
  .description('Inspect/prune the simulation workspace (path|status|prune; default status)')
  .option('--workspace <dir>', 'workspace root (default: project .spicehappy/workspace)')
  .option('--dry-run', 'show what prune would remove', false)
  .option('--max-age-days <n>', 'prune runs older than N days', '30')
  .option('--max-runs <n>', 'keep at most N most recent runs', '200')
  .option('--json', 'machine-readable output', false)
  .action(async (action: string | undefined, netlist: string | undefined, opts: Parameters<typeof workspaceCommand>[2]) => {
    const { workspaceCommand } = await import('./workspace.js');
    await workspaceCommand(action, netlist, opts);
  });

program
  .command('doctor')
  .description('Detect installed solvers, decrypt providers and their path sources')
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (opts: { config?: string }) => {
    // Doctor is the only command that needs the full registry + config resolution.
    const [{ loadConfig, resolveFridaPythonDetailed, resolveSolverExeDetailed, resolveSpiceCryptDirDetailed, resolveTinaExeDetailed, isSolverEnabled }, { detectAll }, { probeQspiceRunnable }] = await Promise.all([
      import('../config.js'),
      import('../solvers/registry.js'),
      import('../solvers/qspice.js'),
    ]);
    const config = await loadConfig(opts.config);
    const detected = await detectAll(config);
    const cryptDir = resolveSpiceCryptDirDetailed(config);
    const tina = resolveTinaExeDetailed(config);
    const frida = resolveFridaPythonDetailed(config);

    console.log('SpiceHappy environment check');
    console.log('='.repeat(70));
    console.log('Simulation backends:');
    let anyUnusable = false;
    for (const info of detected.values()) {
      const enabled = isSolverEnabled(info.id, config);
      const resolved = resolveSolverExeDetailed(info.id, config);
      // 可用性除"可执行"外再做一次真跑探针（QSPICE beta 到期时 exe 仍在但任何
      // 仿真都失败；只判存在的探测会给出假阳性，见 src/solvers/qspice.ts）。
      const probe =
        enabled && info.available && info.id === 'qspice' && info.exePath
          ? await probeQspiceRunnable(info.exePath, { timeoutMs: 30_000 })
          : null;
      if (probe && !probe.ok) anyUnusable = true;
      const status = !enabled ? 'DISA' : info.available && (probe?.ok ?? true) ? 'OK  ' : 'MISS';
      console.log(`  [${status}] ${info.name.padEnd(10)} ${info.exePath ?? '-'}`);
      if (info.exePath) console.log(`             source: ${resolved.source}`);
      if (info.version) console.log(`             version: ${info.version}`);
      if (!enabled) console.log('             disabled in config (solvers.*.enabled)');
      for (const p of info.problems) console.log(`             ! ${p}`);
      if (probe && !probe.ok) console.log(`             ! probe: ${probe.reason}`);
      if (!info.available && resolved.hint) console.log(`             -> ${resolved.hint}`);
    }
    console.log('-'.repeat(70));
    console.log('Decrypt providers:');
    const cryptTag = cryptDir.path ? 'OK  ' : 'MISS';
    console.log(`  [${cryptTag}] spice-crypt ${cryptDir.path ?? '-'}`);
    if (cryptDir.path) console.log(`             source: ${cryptDir.source}`);
    else if (cryptDir.hint) console.log(`             -> ${cryptDir.hint}`);
    const tinaTag = tina.path ? 'OK  ' : 'MISS';
    console.log(`  [${tinaTag}] tina.exe    ${tina.path ?? '-'}`);
    if (tina.path) {
      console.log(`             source: ${tina.source} (model source only; static decryption does not need the runtime)`);
      const version = await fileVersion(tina.path);
      if (version) {
        console.log(
          `             version: ${version}${version.startsWith('9.3.150') ? '' : ' (warning: all TINA conclusions were measured on 9.3.150)'}`,
        );
      }
    } else if (tina.hint) {
      console.log(`             -> ${tina.hint} (not needed for static .lib decryption)`);
    }
    const fridaTag = frida.path ? 'OK  ' : 'MISS';
    console.log(`  [${fridaTag}] frida env   ${frida.path ?? '-'}`);
    if (frida.path) {
      console.log(`             source: ${frida.source}`);
      try {
        const { stdout } = await execFileAsync(
          frida.path,
          ['-c', 'import frida; print(frida.__version__)'],
          { timeout: 5000 },
        );
        const version = stdout.trim();
        if (version) {
          console.log(
            `             version: ${version}${/^17\./.test(version) ? '' : ' (warning: Frida 17.x is required)'}`,
          );
        }
      } catch {
        console.log('             version: unavailable');
      }
    } else if (frida.hint) console.log(`             -> ${frida.hint}`);
    console.log('='.repeat(70));
    const anyMissing = [...detected.entries()].some(([id, s]) => isSolverEnabled(id, config) && !s.available);
    if (anyMissing) {
      console.log('hint: run `spicehappy setup` to prepare bundled tooling and see install guidance');
      process.exitCode = 1;
    } else if (anyUnusable) {
      console.log('hint: backend(s) present but not runnable — see the "! probe" line above (e.g. an expired QSPICE beta must be upgraded)');
      process.exitCode = 1;
    }
  });

program
  .command('setup')
  .description('Prepare zero-install tooling: bundled ngspice/spice-crypt check + create Frida venv')
  .option('-c, --config <path>', 'path to spicehappy.json')
  .option('--check', '只检测不创建（CI 友好）', false)
  .option('--json', 'machine-readable output', false)
  .action(async (opts: Parameters<typeof setupCommand>[0]) => {
    const { setupCommand } = await import('./setup.js');
    await setupCommand(opts);
  });

program
  .command('tina-extract <file.tsc>')
  .description('Extract embedded PSpice text (macros/models) from a TINA-TI .TSC schematic')
  .option('-o, --out <file>', 'write to a .lib file instead of stdout')
  .option('--json', 'machine-readable output', false)
  .action(async (file: string, opts: Parameters<typeof tinaExtract>[1]) => {
    const { tinaExtract } = await import('./tina.js');
    await tinaExtract(file, opts);
  });

program
  .command('tina-inventory <dir>')
  .description('Index TINA-TI .tld library descriptions in a directory (name/pins/category/encryption)')
  .option('--json', 'machine-readable output', false)
  .action(async (dir: string, opts: Parameters<typeof tinaInventory>[1]) => {
    const { tinaInventory } = await import('./tina.js');
    await tinaInventory(dir, opts);
  });

program
  .command('tina-decrypt <model|all|file.lib>')
  .description('Decrypt TINA encrypted model libraries (static Blowfish-CBC; file/model paths need no TINA; Frida fallback)')
  .option('-o, --out <dir>', 'output directory for decrypted .lib files', 'decrypted-tina')
  .option('--timeout <sec>', 'per-library timeout in seconds', '60')
  .option('--check', 'verify .SUBCKT/.ENDS balance and text purity after decrypt', false)
  .option('--allow-known', 'treat known TINA 9.3.150 file-body anomalies as warnings', false)
  .option('--baseline <json>', 'trusted-artifact baseline {model:{bytes,sha256}}; matched models are hard-checked (see scripts/gen-tina-baseline.mjs)')
  .option('--json', 'machine-readable output', false)
  .option('-c, --config <path>', 'path to spicehappy.json (tinaExe / fridaPython)')
  .action(async (target: string, opts: Parameters<typeof tinaDecrypt>[1]) => {
    const { tinaDecrypt } = await import('./tina-decrypt.js');
    await tinaDecrypt(target, opts);
  });

program
  .command('compare <netlist>')
  .description('Run a netlist on multiple solvers and cross-validate the measurements (M2)')
  .option('-s, --solver <ids>', 'solvers to compare (comma list or all)', 'ltspice,ngspice')
  .option('--ref <id>', 'reference solver (default: first of --solver)')
  .option('--tolerances <json>', 'override tolerances, e.g. \'{"gainDbAbs":0.5,"freqRelPct":5}\'')
  .option('--timeout <ms>', 'per-solver timeout in milliseconds', '120000')
  .option('-k, --keep', 'keep working directories', false)
  .option('--json', 'machine-readable report', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (netlist: string, opts: Parameters<typeof compareCommand>[1]) => {
    const { compareCommand } = await import('./compare.js');
    await compareCommand(netlist, opts);
  });

program
  .command('sim <netlist>')
  .description('Unified simulation contract: split analyses, run (solver × analysis) in parallel, inline measurements')
  .option('-s, --solver <ids>', 'solvers to run: ltspice, ngspice, qspice, native, auto, hspice (HSPICE dialect → ngspice) or all', 'ltspice')
  .option('--analysis <card>', 'raw analysis card appended to the netlist (repeatable)', (v: string, prev: string[]) => [...prev, v], [])
  .option('--meas <card>', 'raw .meas card appended to the netlist (repeatable)', (v: string, prev: string[]) => [...prev, v], [])
  .option('--jobs <n>', 'max concurrent runs (default: min(4, cpuCount))')
  .option('--timeout <ms>', 'per-run timeout in milliseconds', '120000')
  .option('-k, --keep', 'keep per-run artifacts and report their paths', false)
  .option('--diag', 'attach operating-point diagnostics (rail-clamped nodes, near-zero branches, native device regions)', false)
  .option('--json', 'emit a SimResult JSON document', false)
  .option('--allow-unsupported-model-params', 'OFFLINE DIAGNOSTICS ONLY: downgrade unsupported native model/instance parameters to non-deliverable warnings (never use for benchmarks/release)', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (netlist: string, opts: Parameters<typeof simCommand>[1]) => {
    const { simCommand } = await import('./sim.js');
    await simCommand(netlist, opts);
  });

program
  .command('schematic <file.asc>')
  .description('Convert an LTspice .asc schematic to a SPICE netlist (flat schematics v1)')
  .requiredOption('-o, --out <file>', 'output netlist path')
  .option('--symbol-dir <dir>', 'extra .asy symbol directory (repeatable)', (v: string, prev: string[]) => [...prev, v], [])
  .option('--ltspice-dir <dir>', 'LTspice install root (lib/sym + lib/cmp); default: auto-detect')
  .option('--no-installed-syms', 'use only built-in pin maps (do not read installed .asy files)')
  .option('--allow-unconnected', 'downgrade unconnected-pin errors to warnings', false)
  .option('--json', 'machine-readable import manifest', false)
  .action(async (file: string, opts: Parameters<typeof schematicCommand>[1]) => {
    const { schematicCommand, isAscImportError } = await import('./schematic.js');
    try {
      await schematicCommand(file, opts);
    } catch (err) {
      if (!isAscImportError(err)) throw err;
      console.error(`error: [${err.code}] ${err.message}`);
      process.exitCode = 1;
    }
  });

program
  .command('mc <netlist>')
  .description('Native Monte Carlo / LHS: per-element tolerances, percentiles and yield')
  .requiredOption('--mc <spec>', 'variations: R1:0.01,C1:0.05[:uniform|normal] (relative tolerance)')
  .option('--analysis <card>', 'raw analysis card to run per sample', '.op')
  .option('--runs <n>', 'sample count', '100')
  .option('--seed <n>', 'RNG seed (reproducible)', '1')
  .option('--sampling <mode>', 'mc | lhs', 'mc')
  .option('--distribution <d>', 'default distribution: uniform | normal', 'uniform')
  .option('--measure <node:mode>', 'measurement: v(out):final | v(out):max | v(out):bw3dB …', 'out:final')
  .option('--spec <min:max>', 'optional yield bounds, either side may be empty')
  .option('--json', 'machine-readable result', false)
  .action(async (netlist: string, opts: Parameters<typeof mcCommand>[1]) => {
    const { mcCommand } = await import('./mc.js');
    await mcCommand(netlist, opts);
  });

program
  .command('schema [name]')
  .description('Print the machine-readable JSON Schema for a contract name (sim-request | sim-result)')
  .action(async (name: string | undefined) => {
    const { schemaCommand } = await import('./schema.js');
    schemaCommand(name);
  });

program
  .command('compare-raw')
  .description('Offline cross-validation of existing raw files (no simulation)')
  .option('--ltspice <path>', 'LTspice .raw file')
  .option('--ngspice <path>', 'ngspice .raw file')
  .option('--qspice <path>', 'QSPICE .qraw file')
  .option('--ref <id>', 'reference solver')
  .option('--tolerances <json>', 'override tolerances (JSON)')
  .option('--json', 'machine-readable report', false)
  .action(async (opts: Parameters<typeof compareRawCommand>[0]) => {
    const { compareRawCommand } = await import('./compare.js');
    await compareRawCommand(opts);
  });

program
  .command('sweep <netlist>')
  .description('Parameter sweep / Monte Carlo: native LTspice .step or external expansion')
  .option('-s, --solver <id>', 'solver to use', 'ltspice')
  .option('--sweep <spec...>', 'sweep spec: Name=lin:start:stop:points | Name=log:... | Name=list:v1,v2')
  .option('--mc <spec>', 'monte carlo: Name:nominal:tol[,Name2:nominal:tol...]')
  .option('--runs <n>', 'monte carlo sample count', '100')
  .option('--seed <n>', 'monte carlo RNG seed (reproducible)', '1')
  .option('--distribution <d>', 'uniform | normal', 'uniform')
  .option('--external', 'force external expansion (do not use native .step)', false)
  .option('--timeout <ms>', 'per-run timeout in ms')
  .option('-k, --keep', 'keep working directories', false)
  .option('--json', 'machine-readable output', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (netlist: string, opts: Parameters<typeof sweepCommand>[1]) => {
    const { sweepCommand } = await import('./sweep.js');
    await sweepCommand(netlist, opts);
  });

program
  .command('decrypt <file>')
  .description('Decrypt any encrypted model file: auto-detects TINA / PSpice / LTspice format and routes')
  .option('-o, --out <path>', 'explicit output file path')
  .option('--format <f>', 'force format: tina | tsm | pspice | ltspice | auto', 'auto')
  .option('--timeout <sec>', 'per-step timeout in seconds')
  .option('--check', 'verify TINA output (.SUBCKT/.ENDS balance + text purity)', false)
  .option('--baseline <json>', 'trusted-artifact baseline {model:{bytes,sha256}}; matched models are hard-checked (see scripts/gen-tina-baseline.mjs)')
  .option('--json', 'machine-readable output', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (file: string, opts: Parameters<typeof decryptCommand>[1]) => {
    const { decryptCommand } = await import('./decrypt.js');
    await decryptCommand(file, opts);
  });

program
  .command('models')
  .description(
    'Model library utilities (convert TINA-engine private models to standard SPICE)',
  )
  .command('convert <file.lib>')
  .description(
    'Convert TINA private-engine models (Y + COMP/AMPLI) to standard PSpice/ngspice SPICE (offline Python tool; no TINA/Frida)',
  )
  .option(
    '-o, --out <dir>',
    'output directory (default: decryptedDir from config/env, else ./decrypted-tina)',
  )
  .option('--dialect <dialect>', 'output dialect: pspice | ngspice', 'pspice')
  .option(
    '--smpsm <file>',
    'TINA_SMPSM.lib used to inline cross-library helpers (COMP2INPAND / AMPLIGNDREF / ...)',
  )
  .option(
    '--on-unsupported <mode>',
    'reject-file (fail-closed, default) | warn (write convertible subset + explicit warnings)',
    'reject-file',
  )
  .option('--json', 'machine-readable conversion report', false)
  .option('-c, --config <path>', 'path to spicehappy.json (python / decryptedDir)')
  .action(async (file: string, opts: Parameters<typeof modelsConvertCommand>[1]) => {
    const { modelsConvertCommand } = await import('./models.js');
    await modelsConvertCommand(file, opts);
  });

program
  .command('tina-run <file.tsc>')
  .description('Run an existing TINA-TI schematic and export results/netlist headlessly (Frida-assisted)')
  .requiredOption('-e, --export <path>', 'output file path')
  .option('--analysis <cmd>', 'analysis command id (0xAB=tran, 0xA7=AC, none=skip)', '0xA7')
  .option('--export-cmd <cmd>', 'export command id (0x19=PSpice netlist, 0x1C=XML, 0x177=result text)', '0x19')
  .option('--export-target <t>', 'editor | result (result = plot window)', 'editor')
  .option('--dialog-title <s>', 'file dialog title fragment', '导出')
  .option('--timeout <sec>', 'overall timeout in seconds', '90')
  .option('--json', 'machine-readable output', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (tsc: string, opts: Parameters<typeof tinaRunCommand>[1]) => {
    const { tinaRunCommand } = await import('./tina-run.js');
    await tinaRunCommand(tsc, opts);
  });

program
  .command('tina-export <file.tsc>')
  .description('Export a TINA .TSC schematic to solver-ready SPICE netlists (one per analysis; no simulation run)')
  .requiredOption('-o, --out <dir>', 'output directory')
  .option('--keep-libs', 'keep non-empty .LIB references (default: remove TINA .LIB lines)', false)
  .option('--timeout <sec>', 'TINA export timeout in seconds', '90')
  .option('--json', 'machine-readable manifest', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (tsc: string, opts: Parameters<typeof tinaExportCommand>[1]) => {
    const { tinaExportCommand } = await import('./tina-export.js');
    await tinaExportCommand(tsc, opts);
  });

program
  .command('mcp')
  .description('Run the MCP server over stdio (5 exposed tools: sim_run / sim_compare / sim_sweep / inspect + spicehappy gateway for search/describe/call)')
  .action(async () => {
    const { serveMcp } = await import('../mcp/server.js');
    await serveMcp();
  });

program
  .command('tsc-export <file.tsc>')
  .description('Export a TINA .TSC to SPICE netlist(s) with the pure-static parser (no TINA/Frida)')
  .requiredOption('-o, --out <dir>', 'output directory')
  .option('--analysis <card>', 'append a raw analysis card (repeatable)', (v: string, prev: string[]) => [...prev, v], [])
  .option('--meas <card>', 'append a raw .meas card (repeatable)', (v: string, prev: string[]) => [...prev, v], [])
  .option('-c, --config <path>', 'path to spicehappy.json (TINA install dir for model libraries)')
  .option('--allow-missing-models', 'export even when external model libraries are missing (manifest records a warning)', false)
  .option('--no-analysis-from-tsc', 'do not append analysis cards decoded from the TSC tail records')
  .option('--json', 'machine-readable manifest', false)
  .action(async (tsc: string, opts: Parameters<typeof tscExportCommand>[1]) => {
    const { TscExportError, tscExportCommand } = await import('./tsc-export.js');
    try {
      await tscExportCommand(tsc, opts);
    } catch (err) {
      // fail-closed 是预期结果：单行 error + 非零退出，不打印 Node 堆栈。
      if (!(err instanceof TscExportError)) throw err;
      console.error(`error: ${err.message}`);
      process.exitCode = 1;
    }
  });

program
  .command('serve')
  .description('Start the SpiceHappy HTTP API (thin shell over the core)')
  .option('-p, --port <port>', 'listen port', '8787')
  .option('--host <host>', 'bind address', '127.0.0.1')
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (opts: { port: string; host?: string; config?: string }) => {
    const { serveCommand } = await import('../server/server.js');
    await serveCommand(opts);
  });

program
  .command('verilog <action> <netlist>')
  .description('Project SPICE digital ports as Verilog/SV top (`top`) or run SV-driven mixed-signal sim (`sim`)')
  .option('--tb <file>', 'Verilog/SystemVerilog testbench path (required for `sim`)')
  .option('-o, --out <file>', 'output file path for projected digital top (`top`)')
  .option('--emit-netlist <file>', 'write the PWL-injected SPICE netlist (`sim`)')
  .option('-s, --solver <id[,id...]>', 'solvers to run: native, ngspice, ltspice, qspice', 'native')
  .option('--verilog', 'emit Verilog-2001 syntax instead of SystemVerilog', false)
  .option('--vhigh <V>', 'default logic-high voltage (V)')
  .option('--vlow <V>', 'default logic-low voltage (V)')
  .option('--tr <sec>', 'default rise edge time (s)')
  .option('--tf <sec>', 'default fall edge time (s)')
  .option('--json', 'emit machine-readable JSON', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (action: string, netlist: string, opts: Parameters<typeof verilogCommand>[2]) => {
    const { verilogCommand } = await import('./verilog.js');
    await verilogCommand(action, netlist, opts);
  });

program.parseAsync(process.argv).catch(async (err: Error) => {
  // .asc 导入失败（sim/run/compare/sweep 自动识别）也走单行 error，不打印堆栈。
  const { AscImportError } = await import('../core/import/ltspice-asc.js');
  if (err instanceof AscImportError) {
    console.error(`error: [${err.code}] ${err.message}`);
    process.exit(1);
  }
  console.error(err.stack ?? err.message);
  process.exit(1);
});
