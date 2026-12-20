import { lintNetlistFile, type LintReport } from '../core/lint/lint.js';

export interface LintCliOptions {
  subckt?: string;
  pins?: string;
  target?: 'native' | 'ngspice' | 'ltspice';
  forbid?: string;
  strict?: boolean;
  json?: boolean;
}

export async function lintCommand(netlist: string, opts: LintCliOptions): Promise<LintReport> {
  const pins = opts.pins ? opts.pins.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const forbid = opts.forbid ? opts.forbid.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const report = await lintNetlistFile(netlist, {
    ...(opts.subckt ? { subckt: opts.subckt } : {}),
    ...(pins ? { pins } : {}),
    ...(opts.target ? { target: opts.target } : {}),
    ...(forbid ? { forbid } : {}),
  });

  const failed = !report.ok || (opts.strict === true && report.warnings > 0);
  if (opts.json) {
    console.log(JSON.stringify({ ...report, ok: !failed }, null, 2));
  } else {
    const status = failed ? 'FAIL' : 'OK';
    console.log(`lint [${status}] ${netlist} (${report.errors} error(s), ${report.warnings} warning(s))`);
    for (const issue of report.issues) {
      console.log(`  [${issue.severity.toUpperCase()}] L${issue.line} (${issue.scope}) ${issue.code}: ${issue.message}`);
    }
  }
  if (failed) process.exitCode = 1;
  return { ...report, ok: !failed };
}
