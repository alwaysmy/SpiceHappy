import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pruneWorkspace, resolveWorkspace } from '../core/sim/workspace.js';

export interface WorkspaceCliOptions {
  workspace?: string;
  dryRun?: boolean;
  maxAgeDays?: string;
  maxRuns?: string;
  json?: boolean;
}

const RUNS = 'runs';

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(full);
    else total += await stat(full).then((s) => s.size).catch(() => 0);
  }
  return total;
}

async function status(root: string): Promise<Record<string, unknown>> {
  const runsDir = path.join(root, RUNS);
  const entries = (await readdir(runsDir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory());
  let bytes = 0;
  let active = 0;
  let kept = 0;
  for (const e of entries) {
    const full = path.join(runsDir, e.name);
    bytes += await dirBytes(full);
    if (await stat(path.join(full, '.active')).then(() => true).catch(() => false)) active++;
    if (await stat(path.join(full, '.keep')).then(() => true).catch(() => false)) kept++;
  }
  return { root, runs: entries.length, active, kept, bytes };
}

export async function workspaceCommand(
  action: string | undefined,
  netlist: string | undefined,
  opts: WorkspaceCliOptions,
): Promise<void> {
  const ws = await resolveWorkspace({
    ...(opts.workspace !== undefined ? { explicit: opts.workspace } : {}),
    ...(netlist !== undefined ? { netlistPath: netlist } : {}),
  });
  const verb = action ?? 'status';
  if (verb === 'path') {
    console.log(ws.root);
    return;
  }
  if (verb === 'status') {
    const info = await status(ws.root);
    if (opts.json) console.log(JSON.stringify({ ...info, source: ws.source }, null, 2));
    else {
      console.log(`workspace: ${ws.root} (source=${ws.source})`);
      console.log(`runs: ${info.runs}  active: ${info.active}  kept: ${info.kept}  bytes: ${info.bytes}`);
    }
    return;
  }
  if (verb === 'prune') {
    const maxAgeDays = Number(opts.maxAgeDays ?? '30');
    const maxRuns = Number(opts.maxRuns ?? '200');
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) throw new Error('invalid --max-age-days');
    if (!Number.isFinite(maxRuns) || maxRuns < 1) throw new Error('invalid --max-runs');
    const result = await pruneWorkspace(ws.root, {
      maxAgeMs: maxAgeDays * 24 * 3600_000,
      maxRuns,
      dryRun: opts.dryRun === true,
    });
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`workspace: ${ws.root}`);
      console.log(`${opts.dryRun ? 'would remove' : 'removed'}: ${result.removed.length} run(s), ${(result.totalBytes / 1024 / 1024).toFixed(2)} MB`);
      console.log(`kept: ${result.kept}  skipped(active/kept/locked): ${result.skipped.length}`);
      for (const r of result.removed) console.log(`  ${r.reason.padEnd(5)} ${r.name} (${(r.bytes / 1024 / 1024).toFixed(2)} MB)`);
    }
    return;
  }
  throw new Error(`unknown workspace action: ${verb} (use path|status|prune)`);
}
