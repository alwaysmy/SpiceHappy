/**
 * Verilog / SystemVerilog digital-port stimulus bridge for mixed-signal SPICE.
 *
 * Workflow:
 *  1. Declare digital ports exposed by an analog SPICE circuit (either via
 *     `* @digital_top` / `* @digital_port` netlist directives or via API/CLI).
 *  2. Project those ports into a Verilog / SystemVerilog top module stub
 *     (`generateDigitalTopModule`) that a user testbench instantiates.
 *  3. Compile the projected top + user `.v`/`.sv` testbench with `iverilog`
 *     (`-g2012`) and run `vvp` to capture a VCD waveform (auto-dumping from the
 *     projected top if the testbench does not call `$dumpfile`/`$dumpvars`).
 *  4. Parse the VCD (`parseVcd`), convert scalar and multi-bit bus transitions
 *     into strictly monotonic SPICE `PWL(...)` voltage sources with finite
 *     rise/fall edges (`vcdToSpicePwl`), and inject them into the SPICE netlist
 *     for simulation on native / ngspice / LTspice.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseSpiceNumber } from '../native/netlist.js';

const execFileAsync = promisify(execFile);

export type DigitalPortDirection = 'input' | 'output';

export interface DigitalPortSpec {
  /** Port name in the projected Verilog/SV top module (e.g. `pwm`, `dac_code`). */
  name: string;
  /** Direction from the SPICE circuit's perspective (`input` = driven by SV testbench into SPICE). */
  direction?: DigitalPortDirection;
  /** Bit width (1 for scalar, >1 for `[width-1:0]` bus). Default: 1. */
  width?: number;
  /** Target SPICE node name (default: same as `name`; buses expand to `<spiceNode>_0`, ...). */
  spiceNode?: string;
  /** Optional explicit SPICE node names per bit [LSB .. MSB] for multi-bit buses. */
  bitNodes?: string[];
  /** Logic-high voltage (V). Default: 5.0. */
  vHigh?: number;
  /** Logic-low voltage (V). Default: 0.0. */
  vLow?: number;
  /** Rise time (s). Default: 10e-9. */
  tr?: number;
  /** Fall time (s). Default: 10e-9. */
  tf?: number;
  /** Optional series output resistance (Ohm) inserted between ideal PWL source and SPICE node. */
  rSeries?: number;
}

export interface DigitalTopSpec {
  /** Projected Verilog/SV module name (default: `spice_digital_top`). */
  moduleName: string;
  /** Ports projected onto the Verilog/SV top module. */
  ports: DigitalPortSpec[];
}

export interface VcdSignal {
  id: string;
  name: string;
  scope: string[];
  width: number;
  /** Sorted transitions `[timeSeconds, bitString]` where bitString is `'0'|'1'|'x'|'z'` or MSB-first vector. */
  changes: Array<[number, string]>;
}

export interface ParsedVcd {
  /** Seconds per VCD time tick (e.g. `1e-9` for `1ns`). */
  timescaleSec: number;
  /** End time observed in VCD (seconds). */
  endTimeSec: number;
  signals: VcdSignal[];
}

export interface GeneratedSpiceSource {
  /** SPICE voltage source name (e.g. `V_DIG_PWM`). */
  sourceName: string;
  /** Target SPICE node name. */
  node: string;
  /** PWL time/voltage pairs (strictly monotonic timestamps). */
  points: Array<[number, number]>;
  /** SPICE netlist lines (voltage source + optional series resistor). */
  lines: string[];
}

export interface VerilogStimulusRequest {
  /** SPICE netlist text (may contain `* @digital_top` / `* @digital_port` directives). */
  netlist: string;
  /** Path to user `.v` or `.sv` testbench file (mutually exclusive with `testbenchCode`). */
  testbenchPath?: string;
  /** Inline Verilog / SystemVerilog testbench source code. */
  testbenchCode?: string;
  /** Extra `.v`/`.sv` source files needed by the testbench. */
  extraSources?: string[];
  /** Explicit digital top / port specification (merged with netlist directives if present). */
  top?: Partial<DigitalTopSpec>;
  /** Verilog syntax for generated top stub (`'sv'` default, or `'verilog'`). */
  syntax?: 'sv' | 'verilog';
  /** Defaults for ports that omit electrical levels / edge times. */
  defaults?: {
    vHigh?: number;
    vLow?: number;
    tr?: number;
    tf?: number;
  };
  /** Optional explicit `iverilog` executable path (default: `SPICEHAPPY_IVERILOG` or `'iverilog'`). */
  iverilogPath?: string;
  /** Optional explicit `vvp` executable path (default: `SPICEHAPPY_VVP` or `'vvp'`). */
  vvpPath?: string;
  /** Compilation / simulation timeout in ms (default: 30_000). */
  timeoutMs?: number;
}

export interface VerilogStimulusResult {
  /** Ready-to-simulate SPICE netlist with injected digital PWL sources. */
  netlist: string;
  /** Resolved digital top specification. */
  top: DigitalTopSpec;
  /** Generated Verilog/SV top module source code. */
  generatedTopCode: string;
  /** Parsed VCD waveform captured from the testbench run. */
  vcd: ParsedVcd;
  /** Generated SPICE PWL sources injected into the netlist. */
  sources: GeneratedSpiceSource[];
  /** Non-fatal warnings (e.g. `x`/`z` states mapped to `vLow`). */
  warnings: string[];
}

const DEFAULT_VHIGH = 5.0;
const DEFAULT_VLOW = 0.0;
const DEFAULT_EDGE = 10e-9;

function parseTimescaleUnit(unit: string): number {
  switch (unit.toLowerCase()) {
    case 's': return 1;
    case 'ms': return 1e-3;
    case 'us': return 1e-6;
    case 'ns': return 1e-9;
    case 'ps': return 1e-12;
    case 'fs': return 1e-15;
    default:
      throw new Error(`unsupported VCD timescale unit '${unit}'`);
  }
}

/**
 * Extract `* @digital_top <moduleName>` and `* @digital_port ...` directives
 * from a SPICE netlist. Directives live inside SPICE `*` comments so they are
 * 100% transparent to LTspice, ngspice, QSPICE, and the native engine.
 */
export function extractDigitalTopFromNetlist(netlist: string): DigitalTopSpec {
  let moduleName = 'spice_digital_top';
  const ports: DigitalPortSpec[] = [];

  for (const raw of netlist.split(/\r?\n/)) {
    const line = raw.trim();
    const topMatch = /^\*\s*@digital_top\s+([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(line);
    if (topMatch) {
      moduleName = topMatch[1]!;
      continue;
    }
    const portMatch = /^\*\s*@digital_port\s+(.+)$/i.exec(line);
    if (!portMatch) continue;
    const tokens = portMatch[1]!.trim().split(/\s+/).filter(Boolean);
    const name = tokens[0];
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`invalid @digital_port name in: ${line}`);
    }
    const spec: DigitalPortSpec = { name, direction: 'input', width: 1 };
    let idx = 1;
    if (tokens[idx] && /^(input|output)$/i.test(tokens[idx]!)) {
      spec.direction = tokens[idx]!.toLowerCase() as DigitalPortDirection;
      idx++;
    }
    if (tokens[idx] && /^\d+$/.test(tokens[idx]!)) {
      spec.width = Number.parseInt(tokens[idx]!, 10);
      idx++;
    }
    for (; idx < tokens.length; idx++) {
      const tok = tokens[idx]!;
      const eq = tok.indexOf('=');
      if (eq < 0) continue;
      const k = tok.slice(0, eq).toLowerCase();
      const v = tok.slice(eq + 1);
      if (k === 'node' || k === 'spicenode') spec.spiceNode = v;
      else if (k === 'bitnodes' || k === 'nodes') spec.bitNodes = v.split(',').filter(Boolean);
      else if (k === 'width') spec.width = Number.parseInt(v, 10);
      else if (k === 'dir' || k === 'direction') spec.direction = v.toLowerCase() as DigitalPortDirection;
      else if (k === 'vhigh' || k === 'vh') spec.vHigh = parseSpiceNumber(v);
      else if (k === 'vlow' || k === 'vl') spec.vLow = parseSpiceNumber(v);
      else if (k === 'tr') spec.tr = parseSpiceNumber(v);
      else if (k === 'tf') spec.tf = parseSpiceNumber(v);
      else if (k === 'rseries' || k === 'r') spec.rSeries = parseSpiceNumber(v);
    }
    if (!Number.isInteger(spec.width) || (spec.width ?? 1) < 1) {
      throw new Error(`@digital_port '${name}' width must be a positive integer`);
    }
    ports.push(spec);
  }
  return { moduleName, ports };
}

/**
 * Generate a Verilog-2001 or SystemVerilog top module stub representing the
 * SPICE circuit's projected digital ports.
 *
 * When `dumpVcdPath` is supplied, the generated top automatically invokes
 * `$dumpfile` and `$dumpvars(0, <moduleName>)` in an `initial` block so user
 * testbenches do not even need to add manual VCD dumping boilerplate.
 */
export function generateDigitalTopModule(
  spec: DigitalTopSpec,
  opts: { syntax?: 'sv' | 'verilog'; dumpVcdPath?: string } = {},
): string {
  const syntax = opts.syntax ?? 'sv';
  const lines: string[] = [
    `// Auto-generated by SpiceHappy digital-port bridge (${syntax === 'sv' ? 'SystemVerilog' : 'Verilog-2001'})`,
    `// Instantiate '${spec.moduleName}' in your testbench to drive SPICE analog nodes.`,
  ];
  lines.push('`timescale 1ns/1ps');
  lines.push(`module ${spec.moduleName} (`);
  spec.ports.forEach((port, idx) => {
    const dir = port.direction ?? 'input';
    const w = port.width ?? 1;
    const range = w > 1 ? `[${w - 1}:0] ` : '';
    const netType = syntax === 'sv' ? 'logic ' : 'wire ';
    const comma = idx < spec.ports.length - 1 ? ',' : '';
    lines.push(`  ${dir} ${netType}${range}${port.name}${comma}`);
  });
  lines.push(');');
  if (opts.dumpVcdPath) {
    const escaped = opts.dumpVcdPath.replace(/\\/g, '/').replace(/"/g, '\\"');
    lines.push('  initial begin');
    lines.push(`    $dumpfile("${escaped}");`);
    lines.push(`    $dumpvars(0, ${spec.moduleName});`);
    lines.push('  end');
  }
  lines.push('endmodule');
  lines.push('');
  return lines.join('\n');
}

/**
 * Parse an IEEE 1364 VCD file into typed time-domain signal transitions.
 */
export function parseVcd(vcdText: string): ParsedVcd {
  let timescaleSec = 1e-9;
  let endTimeSec = 0;
  const scopeStack: string[] = [];
  const signalsById = new Map<string, VcdSignal[]>();
  const allSignals: VcdSignal[] = [];

  // Parse header section (up to $enddefinitions)
  const endDefIdx = vcdText.search(/\$enddefinitions\b/);
  if (endDefIdx < 0) {
    throw new Error('invalid VCD: missing $enddefinitions section');
  }
  const header = vcdText.slice(0, endDefIdx);
  const bodyStart = vcdText.indexOf('$end', endDefIdx);
  const body = bodyStart >= 0 ? vcdText.slice(bodyStart + 4) : '';

  const tsMatch = /\$timescale\s+(\d+)\s*([a-zA-Z]+)\s*\$end/.exec(header);
  if (tsMatch) {
    timescaleSec = Number.parseInt(tsMatch[1]!, 10) * parseTimescaleUnit(tsMatch[2]!);
  }

  const headerTokens = header.match(/\$[a-zA-Z]+|[^$\s]+/g) ?? [];
  for (let i = 0; i < headerTokens.length; i++) {
    const tok = headerTokens[i]!;
    if (tok === '$scope') {
      const scopeName = headerTokens[i + 2];
      if (scopeName) scopeStack.push(scopeName);
      while (i < headerTokens.length && headerTokens[i] !== '$end') i++;
    } else if (tok === '$upscope') {
      scopeStack.pop();
      while (i < headerTokens.length && headerTokens[i] !== '$end') i++;
    } else if (tok === '$var') {
      // $var <type> <size> <id> <reference> [bitrange] $end
      const width = Number.parseInt(headerTokens[i + 2] ?? '1', 10);
      const id = headerTokens[i + 3] ?? '';
      const rawRef = headerTokens[i + 4] ?? '';
      const cleanName = rawRef.replace(/\[[^\]]*\]$/, '');
      if (id && cleanName) {
        const sig: VcdSignal = {
          id,
          name: cleanName,
          scope: [...scopeStack],
          width: Number.isFinite(width) && width > 0 ? width : 1,
          changes: [],
        };
        allSignals.push(sig);
        const bucket = signalsById.get(id);
        if (bucket) bucket.push(sig);
        else signalsById.set(id, [sig]);
      }
      while (i < headerTokens.length && headerTokens[i] !== '$end') i++;
    }
  }

  let currentTimeSec = 0;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('$')) continue;
    if (line.startsWith('#')) {
      const tick = Number.parseFloat(line.slice(1));
      if (Number.isFinite(tick)) {
        currentTimeSec = tick * timescaleSec;
        if (currentTimeSec > endTimeSec) endTimeSec = currentTimeSec;
      }
      continue;
    }
    const lead = line[0]!;
    if (lead === 'b' || lead === 'B') {
      const parts = line.slice(1).trim().split(/\s+/);
      const bits = (parts[0] ?? '').toLowerCase();
      const id = parts[1] ?? '';
      const targets = signalsById.get(id);
      if (targets) {
        for (const sig of targets) sig.changes.push([currentTimeSec, bits]);
      }
    } else if (lead === '0' || lead === '1' || lead === 'x' || lead === 'X' || lead === 'z' || lead === 'Z') {
      const bit = lead.toLowerCase();
      const id = line.slice(1).trim();
      const targets = signalsById.get(id);
      if (targets) {
        for (const sig of targets) sig.changes.push([currentTimeSec, bit]);
      }
    }
  }

  return { timescaleSec, endTimeSec, signals: allSignals };
}

function bitAtIndex(bits: string, bitIndexFromLsb: number): string {
  if (bits.length === 0) return '0';
  const pos = bits.length - 1 - bitIndexFromLsb;
  if (pos >= 0) return bits[pos]!;
  // Verilog VCD left-pads 0 with '0', x with 'x', z with 'z'
  const msb = bits[0]!;
  return msb === 'x' || msb === 'z' ? msb : '0';
}

function buildMonotonicPwl(
  bitChanges: Array<[number, string]>,
  vLow: number,
  vHigh: number,
  tr: number,
  tf: number,
  portLabel: string,
  warnings: string[],
): Array<[number, number]> {
  const mapLevel = (b: string): number => {
    if (b === '1') return vHigh;
    if (b === '0') return vLow;
    warnings.push(`digital port '${portLabel}' had '${b}' state; mapped to vLow (${vLow}V)`);
    return vLow;
  };

  if (bitChanges.length === 0) {
    return [[0, vLow]];
  }

  // Collapse same-timestamp changes (keep last value at each timestamp).
  const collapsed: Array<[number, number]> = [];
  for (const [t, b] of bitChanges) {
    const v = mapLevel(b);
    if (collapsed.length > 0 && Math.abs(collapsed[collapsed.length - 1]![0] - t) <= 1e-18) {
      collapsed[collapsed.length - 1]![1] = v;
    } else {
      collapsed.push([t, v]);
    }
  }

  const pts: Array<[number, number]> = [];
  const first = collapsed[0]!;
  if (first[0] > 0) {
    pts.push([0, first[1]]);
  }
  pts.push([first[0], first[1]]);

  for (let i = 1; i < collapsed.length; i++) {
    const [t, vNext] = collapsed[i]!;
    const prevPt = pts[pts.length - 1]!;
    const vPrev = prevPt[1];
    if (vNext === vPrev) continue;
    const edge = vNext > vPrev ? tr : tf;
    const nextTime = i + 1 < collapsed.length ? collapsed[i + 1]![0] : Number.POSITIVE_INFINITY;
    const maxEdge = Number.isFinite(nextTime) ? Math.max(0, (nextTime - t) * 0.45) : edge;
    const effEdge = Math.min(edge, maxEdge);
    // Anchor pre-transition value at `t` if strictly after previous point.
    if (t > prevPt[0]) {
      pts.push([t, vPrev]);
    }
    const tEnd = effEdge > 0 ? t + effEdge : t + 1e-15;
    pts.push([tEnd, vNext]);
  }

  return pts;
}

function formatNum(x: number): string {
  if (x === 0) return '0';
  return Number(x.toPrecision(10)).toString();
}

function findSignalForPort(vcd: ParsedVcd, portName: string, moduleName?: string): VcdSignal | undefined {
  const lower = portName.toLowerCase();
  const modLower = moduleName?.toLowerCase();
  // Prefer signal inside a scope matching moduleName or instantiated DUT scope (deepest match).
  const exact = vcd.signals.filter((s) => s.name.toLowerCase() === lower);
  if (exact.length === 0) return undefined;
  if (exact.length === 1) return exact[0]!;
  if (modLower) {
    const inMod = exact.find((s) => s.scope.some((sc) => sc.toLowerCase() === modLower || sc.toLowerCase() === 'dut'));
    if (inMod) return inMod;
  }
  // Prefer the deepest scope (DUT port over top-level testbench wire if aliased).
  return exact.sort((a, b) => b.scope.length - a.scope.length)[0]!;
}

/**
 * Convert parsed VCD waveforms for all `input` digital ports into SPICE `PWL`
 * voltage sources. Multi-bit buses expand to `<spiceNode>_0` .. `<spiceNode>_{w-1}`
 * (or custom `bitNodes`).
 */
export function vcdToSpicePwl(
  vcd: ParsedVcd,
  ports: readonly DigitalPortSpec[],
  opts: {
    moduleName?: string;
    defaults?: { vHigh?: number; vLow?: number; tr?: number; tf?: number };
  } = {},
): { sources: GeneratedSpiceSource[]; warnings: string[] } {
  const warnings: string[] = [];
  const sources: GeneratedSpiceSource[] = [];
  const defHigh = opts.defaults?.vHigh ?? DEFAULT_VHIGH;
  const defLow = opts.defaults?.vLow ?? DEFAULT_VLOW;
  const defTr = opts.defaults?.tr ?? DEFAULT_EDGE;
  const defTf = opts.defaults?.tf ?? DEFAULT_EDGE;

  for (const port of ports) {
    if ((port.direction ?? 'input') !== 'input') continue;
    const sig = findSignalForPort(vcd, port.name, opts.moduleName);
    if (!sig) {
      throw new Error(
        `digital port '${port.name}' not found in VCD (available signals: ${vcd.signals.map((s) => s.name).join(', ') || 'none'})`,
      );
    }
    const width = port.width ?? sig.width ?? 1;
    const baseNode = port.spiceNode ?? port.name;
    const vHigh = port.vHigh ?? defHigh;
    const vLow = port.vLow ?? defLow;
    const tr = port.tr ?? defTr;
    const tf = port.tf ?? defTf;

    for (let bit = 0; bit < width; bit++) {
      const node =
        width === 1
          ? baseNode
          : (port.bitNodes?.[bit] ?? `${baseNode}_${bit}`);
      const label = width === 1 ? port.name : `${port.name}[${bit}]`;
      const bitChanges: Array<[number, string]> = sig.changes.map(([t, bits]) => [
        t,
        width === 1 ? (bits.length === 1 ? bits : bitAtIndex(bits, 0)) : bitAtIndex(bits, bit),
      ]);
      const points = buildMonotonicPwl(bitChanges, vLow, vHigh, tr, tf, label, warnings);
      const safeName = node.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
      const sourceName = `V_DIG_${safeName}`;
      const pwlPairs = points.map(([t, v]) => `${formatNum(t)} ${formatNum(v)}`).join(' ');
      const lines: string[] = [];
      if (port.rSeries !== undefined && port.rSeries > 0) {
        const drvNode = `__dig_drv_${safeName.toLowerCase()}`;
        lines.push(`${sourceName} ${drvNode} 0 PWL(${pwlPairs})`);
        lines.push(`R_DIG_${safeName} ${drvNode} ${node} ${formatNum(port.rSeries)}`);
      } else {
        lines.push(`${sourceName} ${node} 0 PWL(${pwlPairs})`);
      }
      sources.push({ sourceName, node, points, lines });
    }
  }

  return { sources, warnings };
}

/**
 * Inject generated SPICE PWL sources right before `.end` (or append at EOF),
 * replacing any previously injected block or placeholder `V_DIG_*` source.
 */
export function injectDigitalPwlIntoNetlist(
  netlist: string,
  sources: readonly GeneratedSpiceSource[],
): string {
  const namesToReplace = new Set(sources.map((s) => s.sourceName.toLowerCase()));
  const rawLines = netlist.split(/\r?\n/);
  const filtered: string[] = [];
  let inOldBlock = false;
  for (const line of rawLines) {
    if (line.trim() === '* --- BEGIN SPICEHAPPY DIGITAL STIMULUS ---') {
      inOldBlock = true;
      continue;
    }
    if (line.trim() === '* --- END SPICEHAPPY DIGITAL STIMULUS ---') {
      inOldBlock = false;
      continue;
    }
    if (inOldBlock) continue;
    const firstTok = line.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    if (namesToReplace.has(firstTok)) continue;
    filtered.push(line);
  }

  const block = [
    '* --- BEGIN SPICEHAPPY DIGITAL STIMULUS ---',
    ...sources.flatMap((s) => s.lines),
    '* --- END SPICEHAPPY DIGITAL STIMULUS ---',
  ];

  const endIdx = filtered.findIndex((l) => /^\s*\.end\b/i.test(l));
  if (endIdx >= 0) {
    filtered.splice(endIdx, 0, ...block);
  } else {
    filtered.push(...block, '.end');
  }
  return filtered.join('\n') + (filtered[filtered.length - 1] === '' ? '' : '\n');
}

/**
 * End-to-end Verilog / SystemVerilog digital stimulus compilation & SPICE injection.
 */
export async function runVerilogStimulus(req: VerilogStimulusRequest): Promise<VerilogStimulusResult> {
  if (!req.testbenchPath && !req.testbenchCode) {
    throw new Error('runVerilogStimulus requires either testbenchPath or testbenchCode');
  }
  const extracted = extractDigitalTopFromNetlist(req.netlist);
  const top: DigitalTopSpec = {
    moduleName: req.top?.moduleName ?? extracted.moduleName,
    ports: req.top?.ports && req.top.ports.length > 0 ? req.top.ports : extracted.ports,
  };
  if (top.ports.length === 0) {
    throw new Error(
      'no digital ports declared: add `* @digital_port <name> ...` directives to the SPICE netlist or pass `top.ports` explicitly',
    );
  }

  const syntax = req.syntax ?? (req.testbenchPath?.endsWith('.v') ? 'verilog' : 'sv');
  const iverilog = req.iverilogPath ?? process.env['SPICEHAPPY_IVERILOG'] ?? 'iverilog';
  const vvp = req.vvpPath ?? process.env['SPICEHAPPY_VVP'] ?? 'vvp';
  const timeoutMs = req.timeoutMs ?? 30_000;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'sh-verilog-'));
  try {
    const vcdPath = path.join(tmpDir, 'digital_stim.vcd');
    const topFile = path.join(tmpDir, `${top.moduleName}.${syntax === 'sv' ? 'sv' : 'v'}`);
    const outSim = path.join(tmpDir, 'sim.vvp');

    const tbSource = req.testbenchCode ?? (await readFile(req.testbenchPath!, 'utf8'));
    const hasManualDump = /\$dumpfile\s*\(/i.test(tbSource);
    const generatedTopCode = generateDigitalTopModule(top, {
      syntax,
      ...(hasManualDump ? {} : { dumpVcdPath: vcdPath }),
    });
    await writeFile(topFile, generatedTopCode, 'utf8');

    let tbFile = req.testbenchPath ? path.resolve(req.testbenchPath) : undefined;
    if (req.testbenchCode !== undefined) {
      tbFile = path.join(tmpDir, `tb.${syntax === 'sv' ? 'sv' : 'v'}`);
      await writeFile(tbFile, req.testbenchCode, 'utf8');
    }

    const tbModMatch = /\bmodule\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(tbSource);
    const compileArgs = [
      '-g2012',
      ...(tbModMatch ? ['-s', tbModMatch[1]!] : []),
      '-o',
      outSim,
      topFile,
      tbFile!,
      ...(req.extraSources ?? []).map((s) => path.resolve(s)),
    ];
    try {
      await execFileAsync(iverilog, compileArgs, { cwd: tmpDir, timeout: timeoutMs });
    } catch (err) {
      const e = err as Error & { stderr?: string; code?: string };
      if (e.code === 'ENOENT') {
        throw new Error(`iverilog executable '${iverilog}' not found; install Icarus Verilog (iverilog) or set SPICEHAPPY_IVERILOG`);
      }
      throw new Error(`iverilog compilation failed:\n${e.stderr || e.message}`);
    }

    try {
      await execFileAsync(vvp, [outSim], { cwd: tmpDir, timeout: timeoutMs });
    } catch (err) {
      const e = err as Error & { stderr?: string };
      throw new Error(`vvp simulation failed:\n${e.stderr || e.message}`);
    }

    // Locate VCD: auto-dumped path or whatever `$dumpfile("...")` wrote in tmpDir.
    let actualVcdPath = vcdPath;
    if (hasManualDump) {
      const m = /\$dumpfile\s*\(\s*"([^"]+)"\s*\)/i.exec(tbSource);
      if (m) {
        actualVcdPath = path.isAbsolute(m[1]!) ? m[1]! : path.join(tmpDir, m[1]!);
      }
    }
    const vcdText = await readFile(actualVcdPath, 'utf8');
    const vcd = parseVcd(vcdText);
    const { sources, warnings } = vcdToSpicePwl(vcd, top.ports, {
      moduleName: top.moduleName,
      ...(req.defaults ? { defaults: req.defaults } : {}),
    });
    const injectedNetlist = injectDigitalPwlIntoNetlist(req.netlist, sources);

    return {
      netlist: injectedNetlist,
      top,
      generatedTopCode,
      vcd,
      sources,
      warnings,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}
