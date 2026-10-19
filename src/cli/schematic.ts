import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AscImportError,
  importLtspiceAscFile,
  type AscImportOptions,
  type AscImportReport,
} from '../core/import/ltspice-asc.js';

export interface SchematicCliOptions {
  out: string;
  json?: boolean;
  symbolDir?: string[];
  ltspiceDir?: string;
  installedSyms?: boolean;
  allowUnconnected?: boolean;
}

/** `spicehappy schematic <file.asc> -o out.net [--json]` —— 原理图→网表显式入口。 */
export async function schematicCommand(file: string, opts: SchematicCliOptions): Promise<AscImportReport> {
  const importOpts: AscImportOptions = {
    ...(opts.symbolDir !== undefined ? { symbolDirs: opts.symbolDir } : {}),
    ...(opts.ltspiceDir !== undefined ? { ltspiceDir: opts.ltspiceDir } : {}),
    ...(opts.installedSyms === false ? { disableInstalledSymbols: true } : {}),
    ...(opts.allowUnconnected === true ? { allowUnconnectedPins: true } : {}),
  };
  const result = await importLtspiceAscFile(file, importOpts);
  const outPath = path.resolve(opts.out);
  await writeFile(outPath, result.netlist, 'utf8');
  const report = result.report;

  if (opts.json) {
    console.log(JSON.stringify({ ...report, netlistPath: outPath }, null, 2));
    return report;
  }

  const byLetter = Object.entries(report.deviceCounts)
    .map(([letter, n]) => `${letter}:${n}`)
    .join(' ');
  const named = report.nets.filter((n) => !/^N\d{3}$/.test(n.name)).map((n) => n.name);
  const auto = report.nets.length - named.length;
  console.log(`schematic: ${file}${report.version ? ` (Version ${report.version})` : ''}`);
  console.log(`  components: ${report.componentCount}${byLetter ? ` (${byLetter})` : ''}`);
  console.log(`  nets: ${report.netCount} (named: ${named.slice(0, 12).join(', ') || '-'}${auto > 0 ? `; auto: ${auto}` : ''})`);
  if (report.buses.length > 0) {
    console.log(`  buses: ${report.buses.map((b) => `${b.name} (${b.usedMembers.length}/${b.members.length} used)`).join(', ')}`);
  }
  if (report.pages > 1) console.log(`  pages: ${report.pages} (flattened into one netlist)`);
  console.log(`  directives: ${report.directives.length}${report.libraryDirectives.length ? ` (+ ${report.libraryDirectives.length} auto lib)` : ''}`);
  const asyCount = Object.values(report.symbolSources).filter((s) => s === 'asy').length;
  const builtinCount = Object.values(report.symbolSources).filter((s) => s === 'builtin').length;
  console.log(`  symbols: asy ${asyCount} / builtin ${builtinCount}`);
  if (report.warnings.length > 0) {
    console.log(`  warnings (${report.warnings.length}):`);
    for (const w of report.warnings.slice(0, 8)) console.log(`    ! [${w.code}] ${w.message}`);
    if (report.warnings.length > 8) console.log(`    … and ${report.warnings.length - 8} more`);
  }
  console.log(`  netlist: ${outPath} (sha256 ${report.netlistSha256.slice(0, 12)}…)`);
  return report;
}

/** 供 CLI 顶层捕获：把 AscImportError 变成单行 error + 非零退出。 */
export function isAscImportError(err: unknown): err is AscImportError {
  return err instanceof AscImportError;
}
