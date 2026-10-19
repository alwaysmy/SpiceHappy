import { describe, expect, it } from 'vitest';
import { readTscInventoryFile } from '../src/core/tina/tsc-reader.js';
import { tinaExample } from './support/tina-env.js';

const RTD3 = tinaExample('RTD Simulator', 'RTD3.TSC');
const DIVIDER = tinaExample('Precision', 'Precise Active Voltage Divider.TSC');
const REF3312 = tinaExample('TI Test Circuits', 'REF3312.TSC');
const TPS2490 = tinaExample('HotSwap', 'TPS2490', 'TPS2490_TRANS_ILIM_PLIM.tsc');

describe('TSC 静态记录扫描（本机有 TINA 样例时运行）', () => {
  it.skipIf(!RTD3)('RTD3：组件/引脚数/导线', async () => {
    const inv = await readTscInventoryFile(RTD3!);
    expect(inv.components.map((c) => c.name)).toEqual(['VM1', 'VT', 'I-RTD', 'V-RTD', 'V2', 'Rbias', 'U1']);
    expect(inv.components.map((c) => c.pinCount)).toEqual([2, 2, 2, 2, 2, 2, 6]);
    expect(inv.components.map((c) => c.typeId)).toEqual([5, 67, 6, 5, 67, 9, 57]);
    expect(inv.wires).toHaveLength(4);
    expect(inv.wires.every((w) => w.h === 0)).toBe(true);
    expect(inv.polylines).toHaveLength(10);
    const u1 = inv.components.find((c) => c.name === 'U1')!;
    expect(u1.pins?.map((p) => `${p.text}:${p.dx},${p.dy}`)).toEqual([
      '4:-48,-16', '5:-48,8', '6:-16,40', '7:16,40', '1:48,-16', '2:48,8',
    ]);
  });

  it.skipIf(!DIVIDER)('Divider：组件/引脚数/导线', async () => {
    const inv = await readTscInventoryFile(DIVIDER!);
    expect(inv.components.map((c) => c.name)).toEqual(['V1', 'C1', 'Vout', 'Vref', 'U1']);
    expect(inv.components.map((c) => c.pinCount)).toEqual([2, 2, 1, 2, 7]);
    expect(inv.components.map((c) => c.typeId)).toEqual([67, 10, 4, 67, 57]);
    expect(inv.wires).toHaveLength(5);
    expect(inv.polylines).toHaveLength(9);
    const u1 = inv.components.find((c) => c.name === 'U1')!;
    expect(u1.pins).toHaveLength(7);
  });

  it.skipIf(!REF3312)('REF3312：数值字段按记录 schema 解析', async () => {
    const inv = await readTscInventoryFile(REF3312!);
    const values = Object.fromEntries(inv.components.map((c) => [c.name, c.value]));
    expect(values.VIN).toBe(3);
    expect(values.C1).toBeCloseTo(1e-6, 15);
    expect(values.C2).toBeCloseTo(1e-7, 15);
    expect(values.R1).toBe(250);
    expect(values.VOUT).toBeUndefined();
    expect(values.U1).toBeUndefined();
  });

  it.skipIf(!REF3312 || !TPS2490)('模型名按类型固定字段解析', async () => {
    const ref = await readTscInventoryFile(REF3312!);
    expect(ref.components.find((c) => c.name === 'U1')?.modelName).toBe('REF3312');

    const tps = await readTscInventoryFile(TPS2490!);
    expect(tps.components.find((c) => c.name === 'D1')?.modelName).toBe('BAT46W');
  });
});
