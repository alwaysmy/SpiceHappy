import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildTscNetlist } from '../src/core/tina/tsc-netlist.js';
import { readTscInventory } from '../src/core/tina/tsc-reader.js';
import { extractSpiceFromTsc } from '../src/core/tina/tsc.js';

const RTD3 = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\RTD Simulator\\RTD3.TSC';
const DIVIDER = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\Precision\\Precise Active Voltage Divider.TSC';
const REF3312 = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\TI Test Circuits\\REF3312.TSC';
const ALLPASS = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\Filters_Others\\All-Pass Filter 455kHz.TSC';
const TLV431_TRANS = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\Smps\\TLV431\\TLV431_TRANS.TSC';
const TLV342 = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\TI Test Circuits\\TLV342.TSC';
const TPS61020 = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\Smps\\TPS6102X\\TPS61020_TINA_TRANS\\TPS61020_TRANS_STEADY.TSC';
const OPA830 = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\TI Test Circuits\\OPA830_Reference_Circuit.TSC';
const TPS40007 = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\Smps\\TPS40007\\TPS40007_START.TSC';

async function build(file: string, extraLines: string[] = []) {
  const buf = await readFile(file);
  const inv = readTscInventory(buf);
  const models = (await extractSpiceFromTsc(file)).lines;
  return buildTscNetlist(inv, buf, { modelLines: models, extraLines });
}

describe('TSC 纯静态网表原型（本机有 TINA 样例时运行）', () => {
  it.skipIf(!existsSync(RTD3))('RTD3：核心器件值/拓扑/模型块', async () => {
    const r = await build(RTD3);
    expect(r.warnings).toEqual([]);
    expect(r.text).toMatch(/^VT \S+ 0 25$/m);
    expect(r.text).toMatch(/^V2 \S+ 0 5$/m);
    expect(r.text).toMatch(/^Rbias \S+ \S+ 1000$/m);
    expect(r.text).toMatch(/^XU1 .* RTD3$/m);
    expect(r.text).toMatch(/^\.subckt RTD3\b/im);
    expect(r.text).toMatch(/^\.ends RTD3\b/im);

    const pins = new Map(r.componentPins.map((c) => [c.name, c.nodes]));
    expect(pins.get('VT')![1]).toBe('0');
    expect(pins.get('V2')![1]).toBe('0');
    expect(pins.get('Rbias')![0]).toBe(pins.get('V2')![0]);
    expect(pins.get('U1')![0]).toBe(pins.get('VT')![0]);
    expect(pins.get('U1')![1]).toBe('0');
    expect(pins.get('U1')![4]).toBe(pins.get('Rbias')![1]);
  });

  it.skipIf(!existsSync(DIVIDER))('Divider：Vref/V1/U1 节点与模型名', async () => {
    const r = await build(DIVIDER);
    expect(r.warnings).toEqual([]);
    expect(r.text).toMatch(/^Vref \S+ 0 2\.048$/m);
    expect(r.text).toMatch(/^V1 \S+ 0 5$/m);
    expect(r.text).toMatch(/^XU1 .* INA132E$/m);
    expect(r.text).toMatch(/^\.SUBCKT INA132E\b/im);

    const pins = new Map(r.componentPins.map((c) => [c.name, c.nodes]));
    expect(pins.get('Vref')![1]).toBe('0');
    expect(pins.get('V1')![1]).toBe('0');
    expect(pins.get('U1')![0]).toBe(pins.get('Vref')![0]);
    expect(pins.get('U1')![1]).toBe('Vout');
    expect(pins.get('U1')![2]).toBe(pins.get('V1')![0]);
    expect(pins.get('U1')![3]).toBe('0');
    // C1 是跨 V1 的 56-unit 水平电容，不是 Vout 对地
    expect(pins.get('C1')).toContain('0');
    expect(pins.get('C1')).toContain(pins.get('V1')![0]);
    expect(pins.get('C1')).not.toContain('Vout');
  });

  it.skipIf(!existsSync(REF3312))('REF3312：R1 的地端引脚正确落到地', async () => {
    const r = await build(REF3312);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^R1 \S+ 0 250$/m);
  });

  it.skipIf(!existsSync(ALLPASS))('All-Pass：SIN 波形与 DC 源不重复加 AC', async () => {
    const r = await build(ALLPASS);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^Vin \S+ \S+ DC 0 AC 1 SIN\(0 0\.5 6000000 0 0 0\)$/m);
    expect(r.text).toMatch(/^Vin_DC \S+ 0 DC 2\.5 AC 0$/m);
  });

  it.skipIf(!existsSync(TLV431_TRANS))('TLV431_TRANS：DC=0 时不生成多余的 _DC 源', async () => {
    const r = await build(TLV431_TRANS);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^V2 \S+ \S+ DC 0 AC 1 SIN\(0 1 10000 0 0 0\)$/m);
    expect(r.text).not.toMatch(/^V2_DC\b/m);
  });

  it.skipIf(!existsSync(TPS61020))('TPS61020：type9 PWL 点表与 type34 电流箭头', async () => {
    const r = await build(TPS61020);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^VG1 \S+ \S+ DC 0 AC 1 PWL\(0 1\.8 500u 1\.8 510u 2\.4 1m 2\.4 1010u 1\.8\)$/m);
    expect(r.text).toMatch(/^VIOut \S+ \S+ 0 ; meter IOut$/m);
    expect(r.text).not.toMatch(/^IIOut\b/m);
  });

  it.skipIf(!existsSync(TLV342))('TLV342：type5 周期波形按 .TRAN 展开，缺分析卡时拒绝', async () => {
    const withoutAnalysis = await build(TLV342);
    expect(withoutAnalysis.errors.some((e) => e.includes('周期波形需要'))).toBe(true);

    const r = await build(TLV342, ['.TRAN 10U 1M']);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^VG1 \S+ \S+ DC 0 AC 1 PWL\(0 0 /m);
  });

  it.skipIf(!existsSync(OPA830))('OPA830：type6 三角波按 .TRAN 展开', async () => {
    const r = await build(OPA830, ['.TRAN 10U 1M']);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^VG1 \S+ \S+ DC 0 AC 1 PWL\(0 0 2\.5e-7 2\.5 /m);
  });

  it.skipIf(!existsSync(TPS40007))('TPS40007：type3 六段 PWL 按 .TRAN 展开', async () => {
    const r = await build(TPS40007, ['.TRAN 1U 1M']);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^Vin \S+ \S+ DC 0 AC 1 PWL\(0 0 0\.000001 0 0\.000002 0 0\.000102 0 0\.000112 5 1\.000112 5 1\.000113 0 /m);
  });
});
