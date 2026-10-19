/**
 * typeId 映射（task-24 TOP4）回归：
 *  - typeId 20 = VCVS(E)：已识别（4 引脚/增益），默认 fail-closed 跳过，实验开关可生成 E 行；
 *  - 仪器/虚拟测试符号（32/61/64/83/87/88）：TINA 不导出网表 → 跳过 + warning；
 *  - 仍在 v1 范围外的 typeId 保持 `unsupported component typeId=` warning。
 */
import { describe, expect, it, vi } from 'vitest';
import { buildTscNetlist } from '../src/core/tina/tsc-netlist.js';
import { readTscInventory } from '../src/core/tina/tsc-reader.js';
import { buildTscFixture } from './support/tsc-fixture.js';

function buildWith(components: Parameters<typeof buildTscFixture>[0] extends undefined ? never : NonNullable<Parameters<typeof buildTscFixture>[0]['components']>) {
  const buf = buildTscFixture({ tinaVersion: 'TINA 9.3.150 SF-TI', components });
  const inv = readTscInventory(buf);
  return { buf, inv, built: buildTscNetlist(inv, buf) };
}

const deviceLines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l && !l.startsWith('*') && !l.startsWith('.'));

describe('typeId 映射', () => {
  it('typeId 20（VCVS/E）：增益可从记录解码，默认不生成器件（fail-closed）', () => {
    const { inv } = buildWith([{ typeId: 20, name: 'Ein1', value: 0.5, pinCount: 4 }]);
    const comp = inv.components.find((c) => c.typeId === 20)!;
    expect(comp.value).toBeCloseTo(0.5, 12);
    const { built } = buildWith([{ typeId: 20, name: 'Ein1', value: 0.5, pinCount: 4 }]);
    expect(built.errors).toEqual([]);
    expect(built.warnings.some((w) => w.includes('typeId=20') && w.includes('引脚顺序'))).toBe(true);
    expect(deviceLines(built.text).some((l) => /^Ein1\b/.test(l))).toBe(false);
  });

  it('typeId 20：实验开关下按候选布局生成 E 行（4 节点 + 增益）', () => {
    vi.stubEnv('TSC_E_EXPERIMENTAL', '1');
    try {
      const { built } = buildWith([{ typeId: 20, name: 'Ein1', value: 0.25, pinCount: 4 }]);
      const line = deviceLines(built.text).find((l) => /^Ein1\b/.test(l));
      expect(line).toBeDefined();
      expect(line!.split(/\s+/)).toHaveLength(6); // name + 4 nodes + gain
      expect(line).toContain('0.25');
      expect(built.errors).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([32, 35, 43, 44, 47, 52, 59, 61, 64, 81, 83, 87, 88, 161])('仪器/虚拟符号 typeId=%i 跳过且不产生器件行', (typeId) => {
    const { built } = buildWith([{ typeId, name: 'INST1', value: 0, pinCount: 2 }]);
    expect(built.errors).toEqual([]);
    expect(built.warnings.some((w) => w.includes('未导出符号') && w.includes(`typeId=${typeId}`))).toBe(true);
    expect(deviceLines(built.text).some((l) => l.startsWith('INST1'))).toBe(false);
  });

  it('其它未知 typeId 仍报 unsupported warning（不静默）', () => {
    const { built } = buildWith([{ typeId: 99, name: 'X1', value: 0, pinCount: 2 }]);
    expect(built.warnings.some((w) => w.includes('unsupported component typeId=99'))).toBe(true);
  });
});


