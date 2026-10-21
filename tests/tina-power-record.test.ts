/**
 * Regression for the TSC power-source silent-loss bug:
 * TINA stores a +28 V supply as a component record whose symbol name is "V+".
 * The reader originally rejected names containing '+', so the record was not
 * collected and the generated netlist silently omitted the supply.
 */
import { describe, expect, it } from 'vitest';
import { readTscInventory } from '../src/core/tina/tsc-reader.js';

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}
function i16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeInt16LE(n);
  return b;
}
function double(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(n);
  return b;
}

/** Build one type-67 (voltage source) record with name "V+" and value 28. */
function powerRecord(value: number): Buffer {
  const symbolId = Buffer.from('0850DAA820070123214532\0', 'latin1');
  const name = Buffer.from('V+\0', 'latin1');
  const desc = Buffer.from('\0', 'latin1');
  const head = Buffer.concat([
    Buffer.from([0x44]), // tag = typeId + 1 (type 67)
    Buffer.from([0x02, 0x36, 0x00]),
    u32(118), u16(184), u16(184), i16(-36), i16(27),
    Buffer.from([0x00, name.length]), name,
    u16(1), u16(2), u16(0), Buffer.from([symbolId.length]), symbolId,
  ]);
  const block = Buffer.alloc(0x40);
  block[0] = 1; // descLen
  block[1] = 0; // desc '\0'
  const valueOffset = 1 + 1 + 0x34;
  double(value).copy(block, valueOffset);
  return Buffer.concat([head, block]);
}

describe('TSC power-source records', () => {
  it('collects a V+ supply record instead of silently dropping it', () => {
    const inv = readTscInventory(powerRecord(28));
    expect(inv.components).toHaveLength(1);
    const c = inv.components[0]!;
    expect(c.typeId).toBe(67);
    expect(c.name).toBe('V+');
    expect(c.pinCount).toBe(2);
    expect(c.value).toBe(28);
  });
});
