/**
 * 抽样 11 例 A/B 复核：旧比较器 vs 修正比较器（+ 新静态导出）。
 *
 * 用法：npx tsx tests/probes/tsc-coverage/recheck.ts [coverageDir]
 * 输入（task-16 研究产物，仓库外）：<coverageDir>/baseline-sample/
 *   results.jsonl / static/<stem>.cir / oracle/<stem>.cir
 * 输出：每文件三列状态 + 汇总：
 *   legacy      = 旧比较器 + 缓存静态网表（历史口径）
 *   fixedCmp    = 修正比较器 + 缓存静态网表（只量化比较器修复收益）
 *   fixedBoth   = 修正比较器 + 用当前代码重新静态导出（PWL/其它修复后的最终口径）
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readTscInventory } from '../../../src/core/tina/tsc-reader.js';
import { buildTscNetlist } from '../../../src/core/tina/tsc-netlist.js';
import { extractSpiceFromTsc } from '../../../src/core/tina/tsc.js';
import {
  compareNetlists,
  joinContinuations,
  parseDevices,
  type Device,
  type DeviceStatus,
} from './signature.js';

const BASE = process.argv[2]
  ?? process.env['TSC_COVERAGE_DIR']
  ?? path.resolve(import.meta.dirname, '../../../../../audit/scratch/tsc-coverage');
const WORK = path.join(BASE, 'baseline-sample');
const EX = process.env['TSC_TINA_EXAMPLES'] ?? 'D:/Program Files (x86)/DesignSoft/Tina 9 - TI/EXAMPLES';

// ---- 旧比较器快照（修正前口径；仅用于 A/B，不用于新基线） ----
const legacyParseValue = (raw: string): string => {
  const s = raw.trim().toLowerCase().replace(/[{}()]/g, '');
  const m = /^([+-]?\d*\.?\d+(?:e[+-]?\d+)?)([a-z]*)$/.exec(s);
  if (!m) return s;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return s;
  const mult: Record<string, number> = { '': 1, k: 1e3, meg: 1e6, g: 1e9, t: 1e12, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 };
  const suffix = m[2] ?? '';
  return Number((n * (mult[suffix] ?? 1)).toPrecision(10)).toString();
};

function legacyParseDevices(text: string): Device[] {
  const out: Device[] = [];
  let inSubckt = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!line || line.startsWith('*')) continue;
    if (/\((?:PSpice|TINA Netlist Editor) format\)/i.test(line)) continue;
    if (/^\.subckt\b/i.test(line)) { inSubckt = true; continue; }
    if (/^\.ends\b/i.test(line)) { inSubckt = false; continue; }
    if (inSubckt || line.startsWith('.')) continue;
    const toks = line.split(/\s+/);
    const name = toks[0]!;
    const type = name[0]!.toUpperCase();
    if (type === 'X') {
      out.push({ type, nodes: toks.slice(1, -1), value: '', model: toks.at(-1)!.replace(/_0$/i, '') });
    } else if ('RCLVID'.includes(type)) {
      if (toks.length < 3) continue;
      let rawValue = toks[3] ?? '';
      if (/^(dc|ac)$/i.test(rawValue) && toks[4]) rawValue = toks[4]!;
      out.push({ type, nodes: toks.slice(1, 3), value: legacyParseValue(rawValue) });
    }
  }
  return out;
}

function legacySignature(devices: Device[]): string {
  const ids = devices.map((_, i) => `d${i}`);
  const nets = [...new Set(devices.flatMap((d) => d.nodes))];
  const netIds = new Map(nets.map((n, i) => [n, `n${i}`]));
  const adj = new Map<string, string[]>();
  for (const id of ids) adj.set(id, []);
  for (const n of nets) adj.set(netIds.get(n)!, []);
  devices.forEach((d, i) => {
    for (const n of d.nodes) {
      const nid = netIds.get(n)!;
      adj.get(`d${i}`)!.push(nid);
      adj.get(nid)!.push(`d${i}`);
    }
  });
  const color = new Map<string, string>();
  devices.forEach((d, i) => color.set(`d${i}`, `D:${d.type}:${d.value}:${d.model ?? ''}`));
  nets.forEach((n) => color.set(netIds.get(n)!, n === '0' ? 'GND' : 'NET'));
  for (let round = 0; round < 4; round++) {
    const next = new Map<string, string>();
    for (const id of [...ids, ...nets.map((n) => netIds.get(n)!)]) {
      const neigh = [...(adj.get(id) ?? [])].map((x) => color.get(x)!).sort();
      next.set(id, createHash('sha1').update(`${color.get(id)}|${neigh.join(',')}`).digest('hex').slice(0, 16));
    }
    for (const [k, v] of next) color.set(k, v);
  }
  return [...color.entries()].filter(([id]) => id.startsWith('d')).map(([, c]) => c).sort().join(';');
}

function legacyCompare(sText: string, oText: string): DeviceStatus {
  const s = legacyParseDevices(sText);
  const o = legacyParseDevices(oText);
  if (s.length === 0 && o.length === 0) return 'EMPTY';
  if (s.length === 0 || o.length === 0) return 'ONE_EMPTY';
  return legacySignature(s) === legacySignature(o) ? 'MATCH' : 'DIFF';
}

interface Row { file: string; stem: string; status: string }

async function main(): Promise<void> {
  const rows = (await readFile(path.join(WORK, 'results.jsonl'), 'utf8'))
    .trim().split(/\r?\n/).map((l) => JSON.parse(l) as Row);
  const counts = { legacy: {} as Record<string, number>, fixedCmp: {} as Record<string, number>, fixedBoth: {} as Record<string, number> };
  const bump = (kind: keyof typeof counts, status: string): void => { counts[kind][status] = (counts[kind][status] ?? 0) + 1; };

  console.log('rel | legacy | fixedCmp | fixedBoth | notes');
  for (const row of rows) {
    const rel = path.relative(EX, row.file);
    let sText: string | null = null;
    let oText: string | null = null;
    try { sText = await readFile(path.join(WORK, 'static', `${row.stem}.cir`), 'latin1'); } catch { /* ignore */ }
    try { oText = await readFile(path.join(WORK, 'oracle', `${row.stem}.cir`), 'latin1'); } catch { /* ignore */ }
    const notes: string[] = [];
    let legacy: string = 'NO_ARTIFACT';
    let fixedCmp: string = 'NO_ARTIFACT';
    let fixedBoth: string = 'NO_ARTIFACT';
    if (sText && oText) {
      legacy = legacyCompare(sText, oText);
      fixedCmp = compareNetlists(sText, oText);
      // 用当前代码重新静态导出（PWL/其它解析修复后的口径）
      try {
        const buf = await readFile(row.file);
        const inv = readTscInventory(buf);
        const models = (await extractSpiceFromTsc(row.file)).lines;
        const rebuilt = buildTscNetlist(inv, buf, { modelLines: models, extraLines: ['.TRAN 1U 1M'] });
        if (rebuilt.errors.length > 0) {
          fixedBoth = 'BUILD_ERROR';
          notes.push(`build errors: ${rebuilt.errors.slice(0, 2).join('; ')}`);
        } else {
          fixedBoth = compareNetlists(rebuilt.text, oText);
        }
        if (inv.components.length === 0) notes.push('comps=0 (legacy layout?)');
      } catch (err) {
        fixedBoth = 'ERROR';
        notes.push((err as Error).message.slice(0, 80));
      }
      const cont = joinContinuations(oText).length !== oText.split(/\r?\n/).length;
      if (cont) {
        const rawLines = oText.split(/\r?\n/).length;
        const logical = joinContinuations(oText).length;
        notes.push(`oracle 续行 ${rawLines - logical}`);
      }
      const oDev = parseDevices(oText);
      if (oDev.some((d) => (d.type === 'V' || d.type === 'I') && d.value === '0')) notes.push('含隐式 0 值源');
    }
    bump('legacy', legacy); bump('fixedCmp', fixedCmp); bump('fixedBoth', fixedBoth);
    console.log(`${rel} | ${legacy} | ${fixedCmp} | ${fixedBoth} | ${notes.join('; ')}`);
  }

  console.log('\n汇总:');
  for (const kind of ['legacy', 'fixedCmp', 'fixedBoth'] as const) {
    console.log(`  ${kind.padEnd(9)} ${JSON.stringify(counts[kind])}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

