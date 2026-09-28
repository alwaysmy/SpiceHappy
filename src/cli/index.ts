#!/usr/bin/env node
import { Command } from 'commander';
import { isSolverEnabled, loadConfig, resolveSpiceCryptDir } from '../config.js';
import { detectAll } from '../solvers/registry.js';
import { runCommand } from './run.js';
import { tinaExtract, tinaInventory } from './tina.js';
import { tinaDecrypt } from './tina-decrypt.js';

const program = new Command();

program.name('spicehappy').description('Multi-solver SPICE agent toolkit (LTspice / ngspice / QSPICE)').version('0.1.0');

program
  .command('run <netlist>')
  .description('Run a netlist on one or more solvers and report structured measurements')
  .option('-s, --solver <id[,id...]>', 'solvers to run: ltspice, ngspice, qspice or all', 'ltspice')
  .option('--json', 'emit machine-readable JSON', false)
  .option('--timeout <ms>', 'per-solver timeout in milliseconds', '120000')
  .option('-k, --keep', 'keep the working directory (printed in output)', false)
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action((netlist: string, opts: { solver: string; json?: boolean; timeout: string; keep?: boolean; config?: string }) =>
    runCommand(netlist, opts),
  );

program
  .command('doctor')
  .description('Detect installed solvers, spice-crypt and model library readiness')
  .option('-c, --config <path>', 'path to spicehappy.json')
  .action(async (opts: { config?: string }) => {
    const config = await loadConfig(opts.config);
    const detected = await detectAll(config);
    const cryptDir = resolveSpiceCryptDir(config);

    console.log('SpiceHappy environment check');
    console.log('='.repeat(60));
    for (const info of detected.values()) {
      const enabled = isSolverEnabled(info.id, config);
      const status = !enabled ? 'DISA' : info.available ? 'OK  ' : 'MISS';
      console.log(`[${status}] ${info.name.padEnd(10)} ${info.exePath ?? '-'}`);
      if (info.version) console.log(`           version: ${info.version}`);
      if (!enabled) console.log('           disabled in config (spicehappy.json -> solvers.*.enabled)');
      for (const p of info.problems) console.log(`           ! ${p}`);
    }
    console.log('='.repeat(60));
    console.log(`[${cryptDir ? 'OK  ' : 'MISS'}] spice-crypt ${cryptDir ?? '- (clone spice-crypt next to the project or set spiceCryptDir)'}`);
    const anyMissing = [...detected.entries()].some(([id, s]) => isSolverEnabled(id, config) && !s.available);
    if (anyMissing) process.exitCode = 1;
  });

program
  .command('tina-extract <file.tsc>')
  .description('Extract embedded PSpice text (macros/models) from a TINA-TI .TSC schematic')
  .option('-o, --out <file>', 'write to a .lib file instead of stdout')
  .option('--json', 'machine-readable output', false)
  .action((file: string, opts: { out?: string; json?: boolean }) => tinaExtract(file, opts));

program
  .command('tina-inventory <dir>')
  .description('Index TINA-TI .tld library descriptions in a directory (name/pins/category/encryption)')
  .option('--json', 'machine-readable output', false)
  .action((dir: string, opts: { json?: boolean }) => tinaInventory(dir, opts));

program
  .command('tina-decrypt <model|all>')
  .description('Decrypt TINA-TI encrypted model libraries headlessly (Frida capture; example circuits as triggers)')
  .option('-o, --out <dir>', 'output directory for decrypted .lib files', 'decrypted-tina')
  .option('--timeout <sec>', 'per-library timeout in seconds', '60')
  .option('--json', 'machine-readable output', false)
  .option('-c, --config <path>', 'path to spicehappy.json (tinaExe / fridaPython)')
  .action((target: string, opts: { out: string; timeout: string; json?: boolean; config?: string }) =>
    tinaDecrypt(target, opts),
  );

program.parseAsync(process.argv).catch((err: Error) => {
  console.error(err.stack ?? err.message);
  process.exit(1);
});
