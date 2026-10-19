/**
 * LTspice .asc 原理图导入 v1 的单元回归：
 *  - 合成夹具：R/C/L/V/I/D/LED/Q/M/E/G/F/H、导线/FLAG/ junction、8 种朝向、
 *    Value2 续行与 AC、SpiceLine、µ 编码、GND 符号、指令；
 *  - fail-closed：未知符号 / 层次（IOPIN、Prefix X）/ 总线 / 多页 / 未连接引脚；
 *  - 文件级 API：materializeAscInput、schematicCommand、确定性哈希；
 *  - 真实 LTspice 样例（本机有安装时）：与 `-netlist` oracle 已知器件行对账。
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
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

  it('fail-closed：总线网络名', async () => {
    await expect(importFixture('bus.asc')).rejects.toMatchObject({ code: 'BUS' });
  });

  it('fail-closed：未连接引脚（可显式降级为 warning）', async () => {
    await expect(importFixture('unconnected.asc')).rejects.toMatchObject({ code: 'UNCONNECTED_PIN' });
    const relaxed = await importFixture('unconnected.asc', { allowUnconnectedPins: true });
    expect(relaxed.report.warnings.some((w) => w.code === 'UNCONNECTED_PIN')).toBe(true);
    expect(deviceLines(relaxed.netlist)).toEqual(['R1 RA N001 1k']);
  });

  it('fail-closed：多页原理图（多个 SHEET）', async () => {
    const text = ['Version 4', 'SHEET 1 880 680', 'SHEET 2 880 680', 'SYMBOL res 0 0 R0', 'SYMATTR InstName R1', 'SYMATTR Value 1k'].join('\n');
    await expect(importLtspiceAscText(text, BUILTIN_ONLY)).rejects.toMatchObject({ code: 'MULTI_PAGE' });
  });

  it('fail-closed：.asy Prefix X（层次）/ Prefix S（未支持器件）', async () => {
    const pins = 'PIN 0 0 NONE 0\nPINATTR PinName A\nPINATTR SpiceOrder 1\nPIN 0 64 NONE 0\nPINATTR PinName B\nPINATTR SpiceOrder 2\n';
    const asc = ['Version 4', 'SHEET 1 880 680', 'FLAG 0 0 A', 'FLAG 0 64 B', 'SYMBOL hier1 0 0 R0', 'SYMATTR InstName U1'].join('\n');
    await expect(importLtspiceAscText(asc, {
      disableInstalledSymbols: true,
      predefinedSymbols: new Map([['hier1', `Version 4\nSYMATTR Prefix X\n${pins}`]]),
    })).rejects.toMatchObject({ code: 'HIERARCHY' });
    await expect(importLtspiceAscText(asc.replace('hier1', 'swx'), {
      disableInstalledSymbols: true,
      predefinedSymbols: new Map([['swx', `Version 4\nSYMATTR Prefix S\n${pins}`]]),
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_DEVICE' });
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
const REAL = {
  TwoTau: path.join(EXAMPLES, 'TwoTau.asc'),
  stepAC: path.join(EXAMPLES, 'stepAC.asc'),
  MeasureBW: path.join(EXAMPLES, 'MeasureBW.asc'),
  astable: path.join(EXAMPLES, 'astable.asc'),
  SoftDiodeRecovery: path.join(EXAMPLES, 'SoftDiodeRecovery.asc'),
};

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
