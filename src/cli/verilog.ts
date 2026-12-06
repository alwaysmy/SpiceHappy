/**
 * CLI `verilog` command: project SPICE digital ports as a Verilog/SystemVerilog
 * top module and run mixed-signal SPICE simulations driven by `.v`/`.sv` testbenches.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import {
  extractDigitalTopFromNetlist,
  generateDigitalTopModule,
  runVerilogStimulus,
} from '../core/digital/verilog-bridge.js';
import { parseSpiceNumber } from '../core/native/netlist.js';
import { simulate } from '../core/sim/execute.js';
import type { SimRequestedSolverId } from '../core/sim/contract.js';

export interface VerilogCommandOptions {
  tb?: string;
  out?: string;
  emitNetlist?: string;
  solver?: string;
  verilog?: boolean;
  vhigh?: string;
  vlow?: string;
  tr?: string;
  tf?: string;
  json?: boolean;
  config?: string;
}

export async function verilogCommand(
  action: string,
  netlistPath: string,
  opts: VerilogCommandOptions,
): Promise<void> {
  const netlist = await readFile(netlistPath, 'utf8');
  const syntax: 'sv' | 'verilog' = opts.verilog ? 'verilog' : 'sv';

  if (action === 'top') {
    const spec = extractDigitalTopFromNetlist(netlist);
    if (spec.ports.length === 0) {
      throw new Error(`no '* @digital_port ...' directives found in ${netlistPath}`);
    }
    const code = generateDigitalTopModule(spec, { syntax });
    if (opts.out) {
      await writeFile(opts.out, code, 'utf8');
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, out: opts.out, top: spec }, null, 2));
      } else {
        console.log(`Projected digital top '${spec.moduleName}' (${spec.ports.length} port(s)) -> ${opts.out}`);
      }
    } else {
      process.stdout.write(code);
    }
    return;
  }

  if (action === 'sim') {
    if (!opts.tb) {
      throw new Error('verilog sim requires --tb <testbench.sv|testbench.v>');
    }
    const defaults = {
      ...(opts.vhigh !== undefined ? { vHigh: parseSpiceNumber(opts.vhigh) } : {}),
      ...(opts.vlow !== undefined ? { vLow: parseSpiceNumber(opts.vlow) } : {}),
      ...(opts.tr !== undefined ? { tr: parseSpiceNumber(opts.tr) } : {}),
      ...(opts.tf !== undefined ? { tf: parseSpiceNumber(opts.tf) } : {}),
    };
    const stim = await runVerilogStimulus({
      netlist,
      testbenchPath: opts.tb,
      syntax,
      ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    });
    if (opts.emitNetlist) {
      await writeFile(opts.emitNetlist, stim.netlist, 'utf8');
    }

    const config = await loadConfig(opts.config);
    const solvers = (opts.solver ?? 'native')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean) as SimRequestedSolverId[];

    const result = await simulate(
      { circuit: { kind: 'netlist-text', text: stim.netlist }, solvers },
      { config },
    );

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            top: stim.top,
            sources: stim.sources.map((s) => ({ sourceName: s.sourceName, node: s.node, points: s.points.length })),
            digitalWarnings: stim.warnings,
            simulation: result,
          },
          null,
          2,
        ),
      );
      if (result.status !== 'ok') process.exitCode = 1;
      return;
    }

    console.log(
      `Digital top '${stim.top.moduleName}' (${stim.sources.length} PWL channel(s), VCD end=${stim.vcd.endTimeSec}s)`,
    );
    for (const w of stim.warnings) console.log(`  [warn] ${w}`);
    for (const run of result.runs) {
      console.log(
        `  [${run.ok ? 'OK' : 'FAIL'}] ${run.solver} ${run.analysisId} (${run.durationMs}ms)${run.error ? ` — ${run.error}` : ''}`,
      );
    }
    if (result.status !== 'ok') process.exitCode = 1;
    return;
  }

  throw new Error(`unknown verilog action '${action}' (expected 'top' or 'sim')`);
}
