import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readTscInventoryFile } from '../src/core/tina/tsc-reader.js';

const RTD3 = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\RTD Simulator\\RTD3.TSC';
const DIVIDER = 'C:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\Precision\\Precise Active Voltage Divider.TSC';

describe('TSC 静态记录扫描（本机有 TINA 样例时运行）', () => {
  it.skipIf(!existsSync(RTD3))('RTD3：组件/引脚数/导线', async () => {
    const inv = await readTscInventoryFile(RTD3);
    expect(inv.components.map((c) => c.name)).toEqual(['VM1', 'VT', 'I-RTD', 'V-RTD', 'V2', 'Rbias', 'U1']);
    expect(inv.components.map((c) => c.pinCount)).toEqual([2, 2, 2, 2, 2, 2, 6]);
    expect(inv.wires).toHaveLength(4);
    expect(inv.wires.every((w) => w.h === 0)).toBe(true);
  });

  it.skipIf(!existsSync(DIVIDER))('Divider：组件/引脚数/导线', async () => {
    const inv = await readTscInventoryFile(DIVIDER);
    expect(inv.components.map((c) => c.name)).toEqual(['V1', 'C1', 'Vout', 'Vref', 'U1']);
    expect(inv.components.map((c) => c.pinCount)).toEqual([2, 2, 1, 2, 7]);
    expect(inv.wires).toHaveLength(5);
  });
});
