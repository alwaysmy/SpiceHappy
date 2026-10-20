/**
 * typeId 映射回归：
 *  - 仪器/虚拟测试/开关符号（12 个 typeId）：TINA 不导出网表 → 跳过 + warning；
 *  - 43/44/64 二极管类：型号名 + 内置模型卡（model-cards.ts）→ 生成 D 行 + .MODEL；\n *  - 真实器件（12/87/88/89/161 等）不得静默跳过：无法忠实映射时 fail-closed error；
 *  - typeId 64（内嵌 .MODEL 文本的二极管）：解出模型名/参数，生成 D 行 + .MODEL 卡；
 *  - typeId 20/36/85 等已识别的真实器件：字段可解但引脚/模型不可解 → fail-closed error；
 *  - typeId 37：按纯 C + 容值导出；
 *  - 其它未知 typeId 同样 fail-closed。
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { buildTscNetlist } from '../src/core/tina/tsc-netlist.js';
import { readTscInventory } from '../src/core/tina/tsc-reader.js';
import { extractSpiceFromTsc } from '../src/core/tina/tsc.js';
import { buildTscFixture } from './support/tsc-fixture.js';
import { tinaExample } from './support/tina-env.js';

function buildWith(components: Parameters<typeof buildTscFixture>[0] extends undefined ? never : NonNullable<Parameters<typeof buildTscFixture>[0]['components']>) {
  const buf = buildTscFixture({ tinaVersion: 'TINA 9.3.150 SF-TI', components });
  const inv = readTscInventory(buf);
  return { buf, inv, built: buildTscNetlist(inv, buf) };
}

const deviceLines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l && !l.startsWith('*') && !l.startsWith('.'));

const TPS61000 = tinaExample('Smps', 'QS Manual Circuits', 'Input Step Transient TPS61000.TSC');
const LM7322 = tinaExample('TI Test Circuits', 'LM7322.TSC');
const BQ25504 = tinaExample('Smps', 'BQ25504', 'BQ25504_TRANS.tsc');
const LM4702 = tinaExample('TI Test Circuits', 'LM4702.TSC');
const UC28600 = tinaExample('Smps', 'UC28600', 'UC28600 PMP1905_TRANS.TSC');
async function buildReal(file: string) {
  const buf = await readFile(file);
  const inv = readTscInventory(buf);
  return buildTscNetlist(inv, buf, { modelLines: (await extractSpiceFromTsc(file)).lines, decodeAnalysis: false });
}

describe('typeId 映射', () => {
  it('typeId 20（VCVS/E）：增益解码 + 标定矩形布局 → 生成 E 行（4 节点 + 增益）', () => {
    const { inv, built } = buildWith([{ typeId: 20, name: 'Ein1', value: 0.5, pinCount: 4 }]);
    expect(inv.components.find((c) => c.typeId === 20)!.value).toBeCloseTo(0.5, 12);
    const line = deviceLines(built.text).find((l) => /^Ein1\b/.test(l));
    expect(line).toBeDefined();
    expect(line!.split(/\s+/)).toHaveLength(6); // name + 4 nodes + gain
    expect(line).toContain('0.5');
    expect(built.errors).toEqual([]);
  });

  it.each([32, 35, 46, 47, 52, 59, 60, 61, 81, 83, 86, 96])('仪器/虚拟符号 typeId=%i 跳过且不产生器件行', (typeId) => {
    const { built } = buildWith([{ typeId, name: 'INST1', value: 0, pinCount: 2 }]);
    expect(built.errors).toEqual([]);
    expect(built.warnings.some((w) => w.includes('未导出符号') && w.includes(`typeId=${typeId}`))).toBe(true);
    expect(deviceLines(built.text).some((l) => l.startsWith('INST1'))).toBe(false);
  });

  it.each([12, 89, 161])('真实器件 typeId=%i 不得静默跳过 → fail-closed error', (typeId) => {
    const { built } = buildWith([{ typeId, name: 'X1', value: 0, pinCount: 2 }]);
    expect(built.errors.some((e) => e.includes(`typeId=${typeId}`) && e.includes('fail-closed'))).toBe(true);
    expect(deviceLines(built.text).some((l) => /^X?X1\b/.test(l))).toBe(false);
  });

  it('typeId 87（NPN）：内嵌 .MODEL → Q 行 + Q_<part>_N_1 模型卡（pin 表来自标定）', () => {
    const { built } = buildWith([{
      typeId: 87,
      name: 'T1',
      value: 0,
      pinCount: 3,
      blockText: '.MODEL QN2222A NPN (IS=51.6f BF=367)',
    }]);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^QT1\b/.test(l));
    expect(line).toBeDefined();
    expect(line!.split(/\s+/)).toHaveLength(5); // name + C/B/E + model
    expect(line).toContain('Q_QN2222A_N_1');
    expect(built.text).toContain('.MODEL Q_QN2222A_N_1 NPN(');
  });

  it('typeId 88（PNP）：内嵌 .MODEL → Q 行 + Q_<part>_P_1 模型卡', () => {
    const { built } = buildWith([{
      typeId: 88,
      name: 'T2',
      value: 0,
      pinCount: 3,
      blockText: '.MODEL QN2907A PNP (IS=51.6f BF=367)',
    }]);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^QT2\b/.test(l));
    expect(line).toBeDefined();
    expect(line).toContain('Q_QN2907A_P_1');
  });
  it('typeId 64：内嵌 .MODEL 文本 → D 行 + 重命名模型卡', () => {
    const { built } = buildWith([{
      typeId: 64,
      name: 'SD1',
      value: 0,
      pinCount: 2,
      blockText: '.MODEL MBRM120L D(IS=1.52E-8 N=0.638 BV=20)',
    }]);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^DSD1\b/.test(l));
    expect(line).toBeDefined();
    expect(line).toContain('D_MBRM120L_1');
    expect(built.text).toContain('.MODEL D_MBRM120L_1 D(IS=1.52E-8 N=0.638 BV=20)');
  });

  it('typeId 43（Zener）：型号名 → 内置模型卡 → D 行（不再 fail-closed）', () => {
    const { built } = buildWith([{
      typeId: 43,
      name: 'Z1',
      value: 0,
      pinCount: 2,
      blockText: '\x01\x06BZV80\x00\x09Standard\x00',
    }]);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^DZ1\b/.test(l));
    expect(line).toBeDefined();
    expect(line).toContain('D_BZV80_1');
    expect(built.text).toContain('.MODEL D_BZV80_1 D(');
  });

  it('typeId 44（LED）：型号名 → 内置模型卡 → D 行', () => {
    const { built } = buildWith([{
      typeId: 44,
      name: 'LED1',
      value: 0,
      pinCount: 2,
      blockText: '\x01\x07CQX35A\x00\x09Standard\x00',
    }]);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^DLED1\b/.test(l));
    expect(line).toBeDefined();
    expect(line).toContain('D_CQX35A_1');
  });

  it('typeId 64 缺内嵌模型文本：回退内置模型卡（如 BAS40）', () => {
    const { built } = buildWith([{
      typeId: 64,
      name: 'SD1',
      value: 0,
      pinCount: 2,
      blockText: '\x01\x06BAS40\x00\x09Standard\x00',
    }]);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^DSD1\b/.test(l));
    expect(line).toContain('D_BAS40_1');
    expect(built.text).toContain('.MODEL D_BAS40_1 D(');
  });

  it('未知型号且无内嵌模型 → fail-closed，并在错误里给出型号名', () => {
    const { built } = buildWith([{
      typeId: 43,
      name: 'Z9',
      value: 0,
      pinCount: 2,
      blockText: '\x01\x06ZZ999\x00\x09Standard\x00',
    }]);
    expect(built.errors.some((e) => e.includes('ZZ999') && e.includes('模型卡未内置'))).toBe(true);
    expect(deviceLines(built.text).some((l) => /^DZ9\b/.test(l))).toBe(false);
  });
  it('typeId 36（PotMeter 宏）：Res/Percent 可解码，但引脚顺序未定 → fail-closed error', () => {
    const { built } = buildWith([{ typeId: 36, name: 'P1', value: 50, pinCount: 3 }]);
    expect(built.errors.some((e) => e.includes('typeId=36') && e.includes('Res=50') && e.includes('fail-closed'))).toBe(true);
    expect(deviceLines(built.text).some((l) => /P1/.test(l))).toBe(false);
  });

  it('typeId 37（带 TINA 内部模型名电容）：解出容值并按纯 C 导出 + warning', () => {
    const { built } = buildWith([{ typeId: 37, name: 'C3', value: 47e-6, pinCount: 2 }]);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^C3\b/.test(l));
    expect(line).toBeDefined();
    expect(line!.split(/\s+/)).toHaveLength(4); // name + 2 nodes + value
    expect(line).toContain('0.000047');
    expect(built.warnings.some((w) => w.includes('typeId37') && w.includes('纯电容'))).toBe(true);
  });

  it('typeId 85（IC741 宏）：模型名/描述可解，但引脚顺序不可解 → fail-closed error', () => {
    const { built } = buildWith([{ typeId: 85, name: 'OP1', value: 0, pinCount: 5 }]);
    expect(built.errors.some((e) => e.includes('typeId=85') && e.includes('fail-closed'))).toBe(true);
    expect(deviceLines(built.text).some((l) => /^X?OP1\b/.test(l))).toBe(false);
  });

  it.skipIf(!LM7322)('typeId 161（3 引脚 E VALUE）：块内 pin/别名/表达式 → E 行（LM7322 oracle 逐字一致）', async () => {
    const built = await buildReal(LM7322!);
    expect(built.errors).toEqual([]);
    expect(deviceLines(built.text)).toContain('ECS1 VCM 0 VALUE = {(V(VSS,0)+V(VDD,0))*0.5}');
  });

  it.skipIf(!BQ25504)('typeId 161（4 引脚 G TABLE）：表数据解码 → G 行 + TABLE', async () => {
    const built = await buildReal(BQ25504!);
    expect(built.errors).toEqual([]);
    const line = deviceLines(built.text).find((l) => /^GCS1\b/.test(l));
    expect(line).toBeDefined();
    expect(line).toContain('TABLE {V(VIN_DC,0)} =');
    expect(line).toContain('(-1,0)');
  });
  it.skipIf(!LM4702)('typeId 87/88 未选型号（SPICE-BJT 默认）→ 默认 Q__NPN/Q__PNP 模型卡', async () => {
    const built = await buildReal(LM4702!);
    expect(built.errors).toEqual([]);
    const lines = deviceLines(built.text);
    expect(lines.some((l) => /^QT5\b/.test(l) && l.includes('Q__NPN_N_1'))).toBe(true);
    expect(lines.some((l) => /^QT6\b/.test(l) && l.includes('Q__PNP_P_1'))).toBe(true);
  });
  it('其它未知 typeId 同样 fail-closed error（不静默）', () => {
    const { built } = buildWith([{ typeId: 99, name: 'X1', value: 0, pinCount: 2 }]);
    expect(built.errors.some((e) => e.includes('unsupported component typeId=99'))).toBe(true);
  });

  it.skipIf(!UC28600)('typeId 89（IRFR222）：oracle 连接集对账 → 生成 M 行 + ME_IRFR222_N_1', async () => {
    const built = await buildReal(UC28600!);
    const lines = deviceLines(built.text);
    const m = lines.find((l) => /^MIRFRC20\b/.test(l));
    expect(m).toBeDefined();
    expect(m).toMatch(/^MIRFRC20 Top_Drain Top_OUT (\S+) \1 ME_IRFR222_N_1 NRD=0 NRS=0$/);
    expect(built.text).toContain('.MODEL ME_IRFR222_N_1 NMOS(');
  });

  it.skipIf(!TPS61000)('真实样例 TPS61000：typeId64 生成 DSD1/MBRM120L 模型（与 tina-export 一致）', async () => {
    const buf = await readFile(TPS61000);
    const inv = readTscInventory(buf);
    const models = (await extractSpiceFromTsc(TPS61000)).lines;
    const built = buildTscNetlist(inv, buf, { modelLines: models });
    expect(built.errors).toEqual([]);
    const line = built.text.split(/\r?\n/).find((l) => /^DSD1\b/.test(l));
    expect(line).toContain('D_MBRM120L_1');
    expect(built.text).toContain('.MODEL D_MBRM120L_1 D(IS=1.52E-8 N=0.638 BV=20');
  });
});





