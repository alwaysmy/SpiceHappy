/**
 * LTspice `.asc` 原理图导入 v1.1 的单元回归：
 *  - 合成夹具：R/C/L/V/I/D/LED/Q/M/E/G/F/H、导线/FLAG/ junction、8 种朝向、
 *    Value2 续行与 AC、SpiceLine、µ 编码、GND 符号、指令；
 *  - v1.1：Prefix X 子电路符号（SpiceModel/Value/SpiceLine/ModelFile/SpiceOrder 空洞）、
 *    总线（BUSTAP + 单比特成员）、同文件多页平面化；
 *  - fail-closed：未知符号 / 层次（IOPIN、.asc 子图）/ 无法展开的总线 / 未连接引脚；
 *  - 文件级 API：materializeAscInput、schematicCommand、确定性哈希；
 *  - 真实 LTspice 样例（本机有安装时）：与 `-netlist` oracle 结构对账。
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AscImportError,
  importLtspiceAscFile,
  importLtspiceAscText,
  isAscFile,
  materializeAscInput,
  type AscImportOptions,
} from '../src/core/import/ltspice-asc.js';
import { schematicCommand } from '../src/cli/schematic.js';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'asc');
const BUILTIN_ONLY: AscImportOptions = { disableInstalledSymbols: true };

async function importFixture(name: string, opts: AscImportOptions = {}): Promise<Awaited<ReturnType<typeof importLtspiceAscFile>>> {
  return importLtspiceAscFile(path.join(FIXTURES, name), { ...BUILTIN_ONLY, ...opts });
}

function lines(netlist: string): string[] {
  return netlist.split(/\r?\n/).filter((l) => l.length > 0);
}

function deviceLines(netlist: string): string[] {
  return lines(netlist).filter((l) => /^[A-Za-z]/.test(l) && !l.startsWith('*'));
}

describe('LTspice .asc 导入：合成夹具', () => {
  it('rc_tran：R/C/V + GND/FLAG + 导线 + TEXT 指令 → 标准网表', async () => {
    const r = await importFixture('rc_tran.asc');
    expect(r.report.componentCount).toBe(3);
    expect(r.report.deviceCounts).toEqual({ V: 1, R: 1, C: 1 });
    expect(deviceLines(r.netlist)).toEqual([
      'V1 IN 0 PULSE(0 5 1m 1u 1u 5m 10m)',
      'R1 IN OUT 1k',
      'C1 OUT 0 1u',
    ]);
    expect(r.report.directives).toEqual(['.tran 10m']);
    expect(r.report.nets.map((n) => n.name).sort()).toEqual(['0', 'IN', 'OUT']);
    expect(r.report.warnings).toEqual([]);
  });

  it('primitives：v1 支持矩阵全部器件（Q/M 补衬底 0、F/H 控制源透传、自动标准库）', async () => {
    const r = await importFixture('primitives.asc');
    expect(r.report.deviceCounts).toEqual({ R: 1, C: 1, L: 1, V: 1, I: 1, D: 2, Q: 2, M: 2, E: 1, G: 1, F: 1, H: 1 });
    expect(deviceLines(r.netlist)).toEqual([
      'R1 RA RB 1k',
      'C1 CA CB 1u',
      'L1 LA LB 1m',
      'V1 VP VN 5',
      'I1 IP IN 1m',
      'D1 DA DK 1N4148',
      'D2 LDA LDK LED1',
      'Q1 QC QB QE 0 2N2222',
      'Q2 PC PB PE 0 2N2907',
      'M1 MD MG MS 0 NMOS1',
      'M2 PD PG PS 0 PMOS1',
      'E1 EOP EON EIP EIN 2',
      'G1 GOP GON GIP GIN 1m',
      'F1 FP FN V1 2',
      'H1 HP HN V1 100',
    ]);
    expect(r.report.libraryDirectives).toHaveLength(3);
    expect(r.report.libraryDirectives[0]).toMatch(/standard\.dio/);
    expect(r.report.libraryDirectives[1]).toMatch(/standard\.bjt/);
    expect(r.report.libraryDirectives[2]).toMatch(/standard\.mos/);
  });

  it('layout_orient：R0/R90/R180/R270/M0/M90/M180/M270 引脚坐标映射', async () => {
    const r = await importFixture('layout_orient.asc');
    expect(deviceLines(r.netlist)).toEqual([
      'R1 N1A N1B 1k',
      'R2 N2A N2B 2k',
      'R3 N3A N3B 3k',
      'R4 N4A N4B 4k',
      'R5 N5A N5B 5k',
      'R6 N6A N6B 6k',
      'R7 N7A N7B 7k',
      'R8 N8A N8B 8k',
    ]);
  });

  it('values：Value2 续行/AC、SpiceLine、µ(0xB5/Âµ) 编码归一', async () => {
    const r = await importFixture('values.asc');
    expect(deviceLines(r.netlist)).toEqual([
      'V1 V1P V1N 0 AC 1',
      'C1 C1A C1B 1u Rser=100m',
      'V2 V2P V2N PWL(0 0 1m 1 2m 0)',
      'C2 C2A C2B 1u',
    ]);
    // latin1 读取后的 Âµ 也要归一成 u（真实 .asc 是单字节 0xB5）
    const latin1 = (await readFile(path.join(FIXTURES, 'values.asc'))).toString('latin1');
    const direct = await importLtspiceAscText(latin1, { disableInstalledSymbols: true });
    expect(direct.netlist).toContain('C2 C2A C2B 1u');
  });

  it('gnd 符号 → 节点 0，不产生器件行', async () => {
    const r = await importFixture('gnd_symbol.asc');
    expect(deviceLines(r.netlist)).toEqual(['R1 IN 0 1k']);
    const ground = r.report.nets.find((n) => n.name === '0');
    expect(ground?.connections).toEqual(['R1.B']);
    expect(r.report.componentCount).toBe(1);
  });

  it('fail-closed：未知符号', async () => {
    await expect(importFixture('unknown_symbol.asc')).rejects.toMatchObject({
      name: 'AscImportError',
      code: 'UNKNOWN_SYMBOL',
    });
  });

  it('fail-closed：层次图（IOPIN）', async () => {
    await expect(importFixture('hierarchy.asc')).rejects.toMatchObject({ code: 'HIERARCHY' });
  });

  it('fail-closed：总线范围标签不在导线上（v1.1 BUS_AMBIGUOUS）', async () => {
    await expect(importFixture('bus.asc')).rejects.toMatchObject({ code: 'BUS_AMBIGUOUS' });
  });

  it('总线：BUSTAP + 单比特成员标签 → 成员网络名（LTspice 原样 B[i]）', async () => {
    const r = await importFixture('bus_taps.asc');
    expect(deviceLines(r.netlist)).toEqual(['R1 D[1] 0 1k', 'V1 D[1] 0 5']);
    expect(r.report.buses).toEqual([
      { name: 'D[0:3]', base: 'D', from: 0, to: 3, members: ['D[0]', 'D[1]', 'D[2]', 'D[3]'], usedMembers: ['D[1]'] },
    ]);
    expect(r.report.warnings).toEqual([]);
  });

  it('总线：成员标签越界 / 引脚直接落在总线 / 分支无成员标签 → fail-closed', async () => {
    const bus = 'Version 4\nSHEET 1 880 680\nWIRE 0 0 400 0\nFLAG 0 0 B[0:3]\n';
    // 成员标签越界
    await expect(importLtspiceAscText(`${bus}BUSTAP 200 0 200 80\nWIRE 200 80 216 80\nFLAG 200 80 B[9]\nSYMBOL res 200 64 R0\nSYMATTR InstName R1\nSYMATTR Value 1k\nWIRE 216 160 216 200\nFLAG 216 200 0\n`, BUILTIN_ONLY)).rejects.toMatchObject({ code: 'BUS_MEMBER' });
    // 引脚直接落在总线上（缺少 BUSTAP）
    await expect(importLtspiceAscText(`${bus}WIRE 200 0 216 80\nFLAG 216 80 B[2]\nSYMBOL res 200 64 R0\nSYMATTR InstName R1\nSYMATTR Value 1k\n`, BUILTIN_ONLY)).rejects.toMatchObject({ code: 'BUS_AMBIGUOUS' });
    // BUSTAP 分支没有单比特标签
    await expect(importLtspiceAscText(`${bus}BUSTAP 200 0 200 80\nWIRE 200 80 216 80\nSYMBOL res 200 64 R0\nSYMATTR InstName R1\nSYMATTR Value 1k\nWIRE 216 160 216 200\nFLAG 216 200 0\n`, BUILTIN_ONLY)).rejects.toMatchObject({ code: 'BUS_AMBIGUOUS' });
  });

  it('fail-closed：未连接引脚（可显式降级为 warning）', async () => {
    await expect(importFixture('unconnected.asc')).rejects.toMatchObject({ code: 'UNCONNECTED_PIN' });
    const relaxed = await importFixture('unconnected.asc', { allowUnconnectedPins: true });
    expect(relaxed.report.warnings.some((w) => w.code === 'UNCONNECTED_PIN')).toBe(true);
    expect(deviceLines(relaxed.netlist)).toEqual(['R1 RA N001 1k']);
  });

  it('多页：同一 .asc 的多个 SHEET 平面化合并，跨页 FLAG 同名连接', async () => {
    const r = await importFixture('multipage.asc');
    expect(deviceLines(r.netlist)).toEqual(['V1 IN 0 5', 'R1 IN 0 1k']);
    expect(r.report.pages).toBe(2);
    expect(r.report.sheet?.page).toBe(1);
    expect(r.report.nets.map((n) => n.name).sort()).toEqual(['0', 'IN']);
  });

  it('Prefix X：.asy 的 SpiceModel/Value/SpiceLine → `XU1 <nodes> <model> <params>`', async () => {
    const r = await importFixture('x_subckt.asc');
    expect(deviceLines(r.netlist)).toEqual(['V1 IN 0 5', 'XU1 IN OUT 0 RCX RVAL=1k']);
    expect(r.report.deviceCounts).toEqual({ V: 1, X: 1 });
    expect(r.report.modelFiles).toEqual([]);
    expect(r.report.warnings).toEqual([]);
  });

  it('Prefix X：ModelFile → `.lib <ModelFile>`，模型文件路径可解析', async () => {
    const r = await importFixture('x_modelfile.asc');
    expect(deviceLines(r.netlist)).toEqual(['V1 IN 0 5', 'XU1 IN OUT 0 DIVX']);
    expect(r.report.libraryDirectives).toEqual(['.lib x_modelfile.sub']);
    expect(r.report.modelFiles).toHaveLength(1);
    expect(r.report.modelFiles[0]!.raw).toBe('x_modelfile.sub');
    expect(r.report.modelFiles[0]!.resolved?.endsWith(path.join('fixtures', 'asc', 'x_modelfile.sub'))).toBe(true);
    expect(r.report.warnings).toEqual([]);
  });

  it('Prefix X：SpiceModel/Value 优先级、实例覆盖、SpiceOrder 空洞自动网络、缺少 SpiceOrder fail-closed', async () => {
    const pins = (orders: number[]) => orders.map((order, index) => `PIN 0 ${index * 64} NONE 0\nPINATTR PinName P${index + 1}\nPINATTR SpiceOrder ${order}\n`).join('');
    const asy = `Version 4\nSYMATTR Prefix X\nSYMATTR Value DISPLAY\nSYMATTR SpiceModel REALSUB\nSYMATTR SpiceLine P=1\n${pins([1, 2])}`;
    const asc = [
      'Version 4', 'SHEET 1 880 680',
      'FLAG 0 0 A', 'FLAG 0 64 B',
      'SYMBOL dual 0 0 R0', 'SYMATTR InstName U1',
      'TEXT 0 200 Left 2 !.subckt REALSUB A B\\nR1 A B 1k\\n.ends',
      'TEXT 0 300 Left 2 !.op',
    ].join('\n');
    const base = { disableInstalledSymbols: true, predefinedSymbols: new Map([['dual', asy]]) };
    // SpiceModel 优先于 Value；Value 不再作为额外 token（LTspice -netlist 的 Value token 会让网表无法回读）
    const plain = await importLtspiceAscText(asc, base);
    expect(deviceLines(plain.netlist)).toEqual(['XU1 A B REALSUB P=1']);
    // 实例 SpiceLine 覆盖符号 SpiceLine；实例 SpiceModel 覆盖符号 SpiceModel
    const overridden = await importLtspiceAscText(asc.replace('SYMATTR InstName U1', 'SYMATTR InstName U1\nSYMATTR SpiceLine Q=7\nSYMATTR SpiceModel OTHERSYM').replace('REALSUB A B', 'OTHERSYM A B').replace('.subckt REALSUB', '.subckt OTHERSYM'), base);
    expect(deviceLines(overridden.netlist)).toEqual(['XU1 A B OTHERSYM Q=7']);
    // SpiceOrder 空洞：节点列表按 max(order) 保留位置，空洞生成自动网络
    const gapAsy = `Version 4\nSYMATTR Prefix X\nSYMATTR SpiceModel GAPSUB\n${pins([1, 3])}`;
    const gapAsc = ['Version 4', 'SHEET 1 880 680', 'FLAG 0 0 A', 'FLAG 0 64 B', 'SYMBOL gap 0 0 R0', 'SYMATTR InstName U1', 'TEXT 0 200 Left 2 !.subckt GAPSUB A MID B\\nR1 A MID 1k\\nR2 MID B 1k\\n.ends'].join('\n');
    const gap = await importLtspiceAscText(gapAsc, { disableInstalledSymbols: true, predefinedSymbols: new Map([['gap', gapAsy]]) });
    const xLine = deviceLines(gap.netlist).find((l) => l.startsWith('XU1'))!;
    expect(xLine.split(' ')).toHaveLength(5); // XU1 A N001 C GAPSUB
    expect(xLine).toContain('GAPSUB');
    // 缺少 SpiceOrder → fail-closed
    const missing = 'Version 4\nSYMATTR Prefix X\nSYMATTR Value SUB\nPIN 0 0 NONE 0\nPINATTR PinName A\n';
    await expect(importLtspiceAscText(asc, { disableInstalledSymbols: true, predefinedSymbols: new Map([['dual', missing]]) })).rejects.toMatchObject({ code: 'X_PINS' });
    // SpiceOrder 重复 → fail-closed
    const dup = `Version 4\nSYMATTR Prefix X\nSYMATTR Value SUB\n${pins([1, 1])}`;
    await expect(importLtspiceAscText(asc, { disableInstalledSymbols: true, predefinedSymbols: new Map([['dual', dup]]) })).rejects.toMatchObject({ code: 'X_PINS' });
    // 没有模型定义来源 → fail-closed
    const noEvidence = `Version 4\nSYMATTR Prefix X\nSYMATTR Value UNKNOWNSUB\n${pins([1, 2])}`;
    await expect(importLtspiceAscText(asc.replace(/TEXT 0 200[^\n]*\n?/, ''), { disableInstalledSymbols: true, predefinedSymbols: new Map([['dual', noEvidence]]) })).rejects.toMatchObject({ code: 'X_MODEL' });
  });

  it('predefinedSymbols：从 .asy 文本读取引脚（自定义符号）', async () => {
    const asy = 'Version 4\nSYMATTR Prefix R\nSYMATTR Value R\nPIN 0 0 NONE 0\nPINATTR PinName A\nPINATTR SpiceOrder 2\nPIN 0 100 NONE 0\nPINATTR PinName B\nPINATTR SpiceOrder 1\n';
    const asc = [
      'Version 4', 'SHEET 1 880 680',
      'FLAG 0 0 TOP', 'FLAG 0 100 BOTTOM',
      'SYMBOL myres 0 0 R0', 'SYMATTR InstName RX', 'SYMATTR Value 4k7',
    ].join('\n');
    const r = await importLtspiceAscText(asc, { disableInstalledSymbols: true, predefinedSymbols: new Map([['myres', asy]]) });
    // SpiceOrder 2 的 A 在前：Netlist 顺序按 SpiceOrder 升序 → B(1)=BOTTOM 先、A(2)=TOP 后
    expect(deviceLines(r.netlist)).toEqual(['RX BOTTOM TOP 4k7']);
    expect(r.report.symbolSources['myres']).toBe('asy');
  });

  it('确定性：同一输入两次导入哈希一致', async () => {
    const a = await importFixture('primitives.asc');
    const b = await importFixture('primitives.asc');
    expect(a.report.netlistSha256).toBe(b.report.netlistSha256);
    expect(a.netlist).toBe(b.netlist);
  });
});

describe('LTspice .asc 跨文件层次图（v0.9）', () => {
  const netLines = (netlist: string): string[] => netlist.trim().split('\n');

  it('hier_divider：块符号 → 子图 IOPIN 端口 → X 实例 + `.subckt`（与 LTspice -netlist 结构一致）', async () => {
    const r = await importFixture('hier_divider/top.asc');
    expect(netLines(r.netlist)).toEqual([
      '* LTspice .asc schematic: top.asc',
      'XU1 IN OUT child',
      'V1 IN 0 5',
      'RL OUT 0 10k',
      '',
      '* block symbol definitions',
      '.subckt child IN OUT',
      'R1 IN OUT 1k',
      'R2 OUT 0 2k',
      '.param CVAL=1u',
      '.ends child',
      '',
      '.op',
      '.end',
    ]);
    expect(r.report.hierarchy).toEqual({
      maxDepth: 0,
      instances: [
        {
          ref: 'U1',
          symbol: 'child',
          child: 'child.asc',
          block: 'child',
          depth: 0,
          ports: [
            { pin: 'IN', port: 'IN', polarity: 'In' },
            { pin: 'OUT', port: 'OUT', polarity: 'Out' },
          ],
        },
      ],
      blocks: [{ name: 'child', ports: ['IN', 'OUT'], componentCount: 2, depth: 1 }],
    });
    expect(r.report.warnings).toEqual([]);
  });

  it('hier_nested：三层递归（top→mid→leaf）+ 同块多实例只生成一份 .subckt', async () => {
    const r = await importFixture('hier_nested/top.asc');
    expect(netLines(r.netlist)).toEqual([
      '* LTspice .asc schematic: top.asc',
      'XU1 IN MID mid',
      'XU3 MID OUT mid',
      'V1 IN 0 5',
      'RL OUT 0 1k',
      '',
      '* block symbol definitions',
      '.subckt mid IN OUT',
      'XU2 IN OUT leaf',
      '.param RMID=2k',
      '.ends mid',
      '',
      '.subckt leaf A B',
      'R1 A B {RLEAF}',
      'R2 B 0 {RLEAF}',
      '.param RLEAF=1k',
      '.ends leaf',
      '',
      '.op',
      '.end',
    ]);
    expect(r.report.hierarchy?.maxDepth).toBe(1);
    expect(r.report.hierarchy?.blocks.map((b) => b.name)).toEqual(['mid', 'leaf']);
    expect(r.report.hierarchy?.instances.map((i) => `${i.ref}@${i.depth}`)).toEqual(['U1@0', 'U3@0', 'U2@1']);
    expect(r.report.hierarchy?.instances.find((i) => i.ref === 'U2')?.ports).toEqual([
      { pin: 'A', port: 'A', polarity: 'In' },
      { pin: 'B', port: 'B', polarity: 'Out' },
    ]);
  });

  it.skipIf(!existsSync(LTSPICE_EXE))(
    '与 LTspice -netlist oracle 逐行对账（两个层次夹具，归一化 X§ / .backanno）',
    async () => {
      const normalizeOracle = (net: string): string[] =>
        net
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('*') && !line.startsWith('.backanno') && line !== '.end')
          .map((line) => line.replace(/^X§/, 'X'));
      const normalizeOurs = (net: string): string[] =>
        net
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('*') && line !== '.end');
      for (const fixture of ['hier_divider/top.asc', 'hier_nested/top.asc']) {
        const oracle = await ltspiceNetlistOracle(path.join(FIXTURES, fixture));
        expect(oracle, `${fixture} -netlist`).not.toBeNull();
        const ours = await importFixture(fixture);
        expect(normalizeOurs(ours.netlist), fixture).toEqual(normalizeOracle(oracle!));
      }
    },
    120_000,
  );

  /** 写一个临时层次夹具（files 的 key 为相对路径），返回 top.asc 绝对路径。 */
  async function writeHierarchyFixture(files: Record<string, string>): Promise<{ dir: string; top: string }> {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-asc-hier-'));
    for (const [rel, text] of Object.entries(files)) {
      const target = path.join(dir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text, 'latin1');
    }
    return { dir, top: path.join(dir, 'top.asc') };
  }

  const blockAsy = (pins: string[]): string =>
    `Version 4\nSymbolType BLOCK\nRECTANGLE Normal 48 192 -48 -32 2\n${pins
      .map((name, index) => `PIN 0 ${index * 64} RIGHT 8\nPINATTR PinName ${name}\nPINATTR SpiceOrder ${index + 1}`)
      .join('\n')}\n`;
  const childWithPorts = (ports: Array<{ name: string; polarity: string }>, body = ''): string =>
    `Version 4\nSHEET 1 880 680\n${ports
      .map((port, index) => `FLAG 0 ${index * 64} ${port.name}\nIOPIN 0 ${index * 64} ${port.polarity}`)
      .join('\n')}\nFLAG 0 176 0\nSYMBOL res -16 -16 R0\nSYMATTR InstName R1\nSYMATTR Value 1k\nWIRE 0 80 0 176\n${body}`;
  const topWithBlock = (block: string, extra = ''): string =>
    `Version 4\nSHEET 1 880 680\nSYMBOL ${block} 0 0 R0\nSYMATTR InstName U1\n${extra}TEXT 0 300 Left 2 !.op\n`;

  it('fail-closed：循环引用', async () => {
    const fixture = await writeHierarchyFixture({
      'a.asy': blockAsy(['P']),
      'a.asc': `Version 4\nSHEET 1 880 680\nFLAG 0 0 P\nIOPIN 0 0 In\nSYMBOL b 0 0 R0\nSYMATTR InstName U2\n`,
      'b.asy': blockAsy(['Q']),
      'b.asc': `Version 4\nSHEET 1 880 680\nFLAG 0 0 Q\nIOPIN 0 0 In\nSYMBOL a 0 0 R0\nSYMATTR InstName U3\n`,
      'top.asc': topWithBlock('a'),
    });
    try {
      await expect(importLtspiceAscFile(fixture.top)).rejects.toMatchObject({ code: 'HIERARCHY', detail: { kind: 'cycle' } });
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it('fail-closed：子图缺失 / 端口不匹配 / IOPIN 无 FLAG / 子图端口未映射 / 父图引脚未连接 / 深度超限', async () => {
    const cases: Array<{ files: Record<string, string>; code: string; kind?: string; opts?: { maxHierarchyDepth: number } }> = [
      {
        files: { 'top.asc': topWithBlock('nothere'), 'nothere.asy': blockAsy(['P']) },
        code: 'HIERARCHY',
        kind: 'missing-child',
      },
      {
        files: { 'top.asc': topWithBlock('child'), 'child.asy': blockAsy(['P']), 'child.asc': childWithPorts([{ name: 'Q', polarity: 'In' }]) },
        code: 'HIERARCHY',
        kind: 'port-missing',
      },
      {
        files: {
          'top.asc': topWithBlock('child'),
          'child.asy': blockAsy(['P']),
          'child.asc': 'Version 4\nSHEET 1 880 680\nIOPIN 0 0 In\nFLAG 0 176 0\nSYMBOL res -16 -16 R0\nSYMATTR InstName R1\nSYMATTR Value 1k\nWIRE 0 80 0 176\n',
        },
        code: 'HIERARCHY',
        kind: 'iopin-without-flag',
      },
      {
        files: {
          'top.asc': topWithBlock('child'),
          'child.asy': blockAsy(['A']),
          'child.asc': childWithPorts([
            { name: 'A', polarity: 'In' },
            { name: 'B', polarity: 'Out' },
          ]),
        },
        code: 'HIERARCHY',
        kind: 'unused-child-port',
      },
      {
        files: {
          'top.asc': topWithBlock('child', 'FLAG 0 0 IN\n'),
          'child.asy': blockAsy(['A', 'B']),
          'child.asc': childWithPorts([
            { name: 'A', polarity: 'In' },
            { name: 'B', polarity: 'Out' },
          ]),
        },
        code: 'UNCONNECTED_PIN',
      },
      {
        files: {
          'top.asc': `Version 4\nSHEET 1 880 680\nSYMBOL mid 0 0 R0\nSYMATTR InstName U1\nFLAG 0 0 IN\nTEXT 0 300 Left 2 !.op\n`,
          'mid.asy': blockAsy(['IN', 'OUT']),
          'mid.asc': `Version 4\nSHEET 1 880 680\nFLAG 0 0 IN\nIOPIN 0 0 In\nFLAG 0 160 OUT\nIOPIN 0 160 Out\nSYMBOL leaf 0 0 R0\nSYMATTR InstName U2\n`,
          'leaf.asy': blockAsy(['A']),
          'leaf.asc': childWithPorts([{ name: 'A', polarity: 'In' }]),
        },
        code: 'HIERARCHY',
        kind: 'depth',
        opts: { maxHierarchyDepth: 1 },
      },
    ];
    for (const testCase of cases) {
      const fixture = await writeHierarchyFixture(testCase.files);
      try {
        const promise = importLtspiceAscFile(fixture.top, testCase.opts ?? {});
        await expect(promise, JSON.stringify(testCase.files.top)).rejects.toMatchObject({
          code: testCase.code,
          ...(testCase.kind ? { detail: expect.objectContaining({ kind: testCase.kind }) } : {}),
        });
      } finally {
        await rm(fixture.dir, { recursive: true, force: true });
      }
    }
  });

  it('实例 `SYMATTR SpiceModel <file.asc>` 可显式指向子图（扩展能力，块名取子图文件名）', async () => {
    const fixture = await writeHierarchyFixture({
      'actual.asc': childWithPorts([{ name: 'P', polarity: 'In' }]),
      'alias.asy': blockAsy(['P']),
      'top.asc': topWithBlock('alias', 'SYMATTR SpiceModel actual.asc\nFLAG 0 0 IN\n'),
    });
    try {
      const r = await importLtspiceAscFile(fixture.top);
      expect(netLines(r.netlist)).toContain('XU1 IN actual');
      expect(r.report.hierarchy?.blocks.map((b) => b.name)).toEqual(['actual']);
      expect(r.report.hierarchy?.instances[0]?.child).toBe('actual.asc');
    } finally {
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });
});
describe('LTspice .asc 文件级 API / CLI', () => {
  it('isAscFile / materializeAscInput：.asc → 临时网表并可清理；非 .asc 返回 null', async () => {
    expect(isAscFile('x.asc')).toBe(true);
    expect(isAscFile('x.ASC')).toBe(true);
    expect(isAscFile('x.cir')).toBe(false);
    const asc = path.join(FIXTURES, 'rc_tran.asc');
    const prepared = await materializeAscInput(asc, BUILTIN_ONLY);
    expect(prepared).not.toBeNull();
    const text = await readFile(prepared!.netlistPath, 'utf8');
    expect(text).toContain('R1 IN OUT 1k');
    await prepared!.cleanup();
    expect(existsSync(prepared!.netlistPath)).toBe(false);
    expect(await materializeAscInput(path.join(FIXTURES, 'rc_tran.asc').replace(/\.asc$/, '.cir'), BUILTIN_ONLY)).toBeNull();
  });

  it('schematicCommand：写网表 + 摘要（--json 可解析）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-asc-cli-'));
    const out = path.join(dir, 'rc.net');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const report = await schematicCommand(path.join(FIXTURES, 'rc_tran.asc'), { out, installedSyms: false });
      expect(report.componentCount).toBe(3);
      const text = await readFile(out, 'utf8');
      expect(text).toContain('V1 IN 0 PULSE(0 5 1m 1u 1u 5m 10m)');
      const json = await schematicCommand(path.join(FIXTURES, 'rc_tran.asc'), { out, installedSyms: false, json: true });
      expect(json.netlistSha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      log.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const EXAMPLES = path.join(process.env['LOCALAPPDATA'] ?? '', 'LTspice', 'examples', 'Educational');
const APPLICATIONS = path.join(process.env['LOCALAPPDATA'] ?? '', 'LTspice', 'examples', 'Applications');
const LTSPICE_EXE = path.join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'ADI', 'LTspice', 'LTspice.exe');
const REAL = {
  TwoTau: path.join(EXAMPLES, 'TwoTau.asc'),
  stepAC: path.join(EXAMPLES, 'stepAC.asc'),
  MeasureBW: path.join(EXAMPLES, 'MeasureBW.asc'),
  astable: path.join(EXAMPLES, 'astable.asc'),
  SoftDiodeRecovery: path.join(EXAMPLES, 'SoftDiodeRecovery.asc'),
  AD4000: path.join(APPLICATIONS, 'AD4000.asc'),
};

/** 用本机 LTspice `-netlist` 生成 oracle 网表（headless；超时/失败返回 null）。 */
async function ltspiceNetlistOracle(ascPath: string): Promise<string | null> {
  if (!existsSync(LTSPICE_EXE) || !existsSync(ascPath)) return null;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-asc-oracle-'));
  try {
    const file = path.join(dir, path.basename(ascPath));
    await cp(path.dirname(ascPath), dir, { recursive: true });
    void file;
    const child = spawn(LTSPICE_EXE, ['-netlist', path.basename(ascPath)], { cwd: dir, windowsHide: true, stdio: 'ignore' });
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve(null);
      }, 60_000);
      child.on('close', (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
    if (code !== 0) return null;
    return await readFile(path.join(dir, path.basename(ascPath, path.extname(ascPath)) + '.net'), 'utf8');
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('LTspice .asc 导入：真实样例（本机 LTspice 安装时）', () => {
  it.skipIf(!existsSync(REAL.TwoTau))('TwoTau：E 源 Laplace + tran（与 -netlist oracle 一致）', async () => {
    const r = await importLtspiceAscFile(REAL.TwoTau);
    expect(deviceLines(r.netlist)).toEqual([
      'V1 N001 0 PULSE(-1 1 0 0 0 5m 10m) AC 1',
      'E2 B 0 N001 0 Laplace=1/(1+.001*s)**2',
      'E1 C 0 N001 0 Laplace=exp(-.001*s)/(1+.001*s)**2',
      'R1 N002 N001 1K',
      'C1 N002 0 1u',
      'R2 A N002 100K',
      'C2 A 0 .01u',
    ]);
    expect(r.report.directives).toEqual(['.tran 30m']);
  });

  it.skipIf(!existsSync(REAL.stepAC))('stepAC：AC 源 + .step param + {C} 参数透传', async () => {
    const r = await importLtspiceAscFile(REAL.stepAC);
    expect(r.report.deviceCounts).toEqual({ L: 2, C: 3, R: 2, I: 1 });
    expect(deviceLines(r.netlist)).toContain('I1 0 IN 0 AC 5m');
    expect(deviceLines(r.netlist)).toContain('C3 OUT IN {C}');
    expect(r.report.directives).toEqual(['.ac oct 200 5Meg 10Meg', '.step param C 50p 150p 50p']);
  });

  it.skipIf(!existsSync(REAL.MeasureBW))('MeasureBW：BJT 器件/Q 衬底节点/空 Value/多卡片 .measure 指令', async () => {
    const r = await importLtspiceAscFile(REAL.MeasureBW);
    expect(deviceLines(r.netlist)).toContain('Q1 OUT N001 N002 0 2N3904');
    expect(deviceLines(r.netlist)).toContain('V3 IN 0 AC 1'); // Value="" 被剥离，Value2="AC 1"
    const measures = r.report.directives.filter((d) => /^\.measure/.test(d));
    expect(measures).toHaveLength(2);
    expect(r.report.libraryDirectives.some((l) => /standard\.bjt/.test(l))).toBe(true);
  });

  it.skipIf(!existsSync(REAL.astable))('astable：NPN 多器件电路', async () => {
    const r = await importLtspiceAscFile(REAL.astable);
    expect(r.report.deviceCounts).toEqual({ R: 4, C: 2, V: 1, Q: 2 });
    expect(deviceLines(r.netlist)).toContain('Q1 N003 N005 0 0 2N3904');
  });

  it.skipIf(!existsSync(REAL.SoftDiodeRecovery))('SoftDiodeRecovery：D 模型 + 多卡片指令（字面 \\n 拆分）', async () => {
    const r = await importLtspiceAscFile(REAL.SoftDiodeRecovery);
    expect(deviceLines(r.netlist)).toContain('D3 N002 0 x');
    expect(r.report.directives).toContain('.model X D(Rs=0 Is=1e-10 tt=3u Vp={Vp} Cjo=10n)');
    expect(r.report.directives).toContain('.step param Vp list 0 .2 .4 .6 .8 1');
  });

  it.skipIf(!existsSync(REAL.AD4000) || !existsSync(LTSPICE_EXE))(
    'AD4000（真实样例 Applications）：Prefix X + ModelFile 与 -netlist oracle 结构对账',
    async () => {
      const r = await importLtspiceAscFile(REAL.AD4000);
      const xLine = deviceLines(r.netlist).find((line) => /^X/i.test(line));
      expect(xLine, 'X 子电路行').toBeDefined();
      const tokens = xLine!.split(/\s+/);
      // XU1 + 9 个 SpiceOrder 节点（含空洞自动网络）+ 模型 + SpiceLine 参数
      expect(tokens).toHaveLength(12);
      expect(tokens[0]).toBe('XU1');
      expect(tokens[3]).toBe('IN'); // SpiceOrder 3 = IN（FLAG 命名）
      expect(tokens[5]).toBe('0'); // SpiceOrder 5 = GND（FLAG 0）
      expect(tokens[9]).toBe('Vout'); // SpiceOrder 9 = Vout（FLAG 命名）
      expect(tokens[10]).toBe('AD4000');
      expect(tokens[11]).toBe('EN_Hi_Z=1');
      expect(r.report.modelFiles).toHaveLength(1);
      expect(r.report.modelFiles[0]!.raw).toBe('AD4000.sub');
      expect(r.report.modelFiles[0]!.symbols).toEqual(['U1']);
      expect(r.report.modelFiles[0]!.resolved).toMatch(/AD4000\.sub$/);
      expect(r.report.libraryDirectives).toEqual(['.lib AD4000.sub']);
      expect(r.report.warnings.map((w) => w.code)).toContain('MODEL_NOT_VERIFIED');

      // 结构对账 vs LTspice -netlist：X 行节点数/模型/参数一致；FLAG 命名节点逐位一致
      const oracle = await ltspiceNetlistOracle(REAL.AD4000);
      expect(oracle, 'LTspice -netlist 输出').not.toBeNull();
      const oracleX = oracle!.split(/\r?\n/).map((line) => line.trim()).find((line) => /^X/i.test(line));
      expect(oracleX).toBeDefined();
      const oracleTokens = oracleX!.replace(/^X§/i, 'X').split(/\s+/);
      // LTspice 版本敏感点（2026-10-20 实测）：26.0.2.1 对该符号的 -netlist X 行
      // 从 12 列变 14 列（多出附属/NC 节点，不接元件、不影响电路；同文件 e2e tran
      // 指标对拍 ≤1% 已证等价）。因此不锁定列数/列位置，只做语义对账：
      //   ① 模型名与参数 token 存在且一致；② FLAG 命名节点按顺序出现在 oracle 中；
      //   ③ oracle 不得比我们少展开（少了意味着 LTspice 语义剧变，需人工对账）。
      expect(oracleTokens.length).toBeGreaterThanOrEqual(tokens.length);
      const ourModel = tokens[tokens.length - 2]!;
      const ourParam = tokens[tokens.length - 1]!;
      expect(ourModel).toBe('AD4000');
      expect(ourParam).toBe('EN_Hi_Z=1');
      expect(oracleTokens).toContain(ourModel);
      expect(oracleTokens).toContain(ourParam);
      // FLAG 命名节点（IN/0/Vout）在两侧保留且顺序一致；自动网络名不逐字比较
      const named = tokens.slice(2, tokens.length - 2).filter((t) => /^(IN|0|Vout)$/.test(t));
      expect(named).toEqual(['IN', '0', 'Vout']);
      const oracleNamed = oracleTokens.filter((t) => /^(IN|0|Vout)$/.test(t));
      expect(oracleNamed).toEqual(named);
      // 其余器件行数量一致（LTspice 自动网络名不参与逐字比较）
      const oracleDeviceLines = oracle!
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[A-Za-z]/.test(line) && !/^X/.test(line));
      expect(deviceLines(r.netlist).filter((line) => !/^X/i.test(line))).toHaveLength(oracleDeviceLines.length);
    },
    120_000,
  );
});

describe('AscImportError 元信息', () => {
  it('错误带 code/detail，便于 CLI 单行报错', async () => {
    try {
      await importFixture('unknown_symbol.asc');
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AscImportError);
      const e = err as AscImportError;
      expect(e.code).toBe('UNKNOWN_SYMBOL');
      expect(e.detail['symbol']).toBe('mysterysym');
      expect(e.message).toContain('mysterysym');
    }
  });
});

it('writeFile 保留测试隔离（占位，避免 unused import 警告）', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-asc-w-'));
  await writeFile(path.join(dir, 'x.txt'), 'x');
  await rm(dir, { recursive: true, force: true });
});
