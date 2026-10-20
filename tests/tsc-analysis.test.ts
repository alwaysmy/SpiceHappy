/**
 * TSC 分析属性解码（task-24 TOP2）回归：
 *  - 合成 F2 记录（0x81/0x82/0x83）→ AC/TRAN/DC 解码值；
 *  - 合成 TSC：周期波形在有解码 .TRAN 时展开成 PWL，关闭解码时仍 fail-closed；
 *  - 用户显式 --analysis 优先于解码卡（不重复）；
 *  - 真实样例：Divider / TPS40007 / LMH6551（与 tina-export oracle 已核对的值）。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readTscAnalysis } from '../src/core/tina/tsc.js';
import { buildTscNetlist } from '../src/core/tina/tsc-netlist.js';
import { readTscInventory } from '../src/core/tina/tsc-reader.js';
import { buildTscFixture } from './support/tsc-fixture.js';

const EXAMPLES = process.env['TINA_EXAMPLES_DIR']
  ?? 'D:\\Program Files (x86)\\DesignSoft\\Tina 9 - TI\\EXAMPLES';

/** 一条 TSC 尾部分析记录：u8 tag | 0xf2 | u16 count | u32 len | payload。 */
function analysisRecord(tag: number, count: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head[0] = tag;
  head[1] = 0xf2;
  head.writeUInt16LE(count, 2);
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload]);
}

/** AC 记录：+0 起 4×u16(100)，+8 start，+40 stop。 */
function acPayload(start: number, stop: number, totalPoints = 100): Buffer {
  const p = Buffer.alloc(91);
  p.writeUInt16LE(totalPoints, 0);
  p.writeUInt16LE(totalPoints, 2);
  p.writeUInt16LE(totalPoints, 4);
  p.writeUInt16LE(totalPoints, 6);
  p.writeDoubleLE(start, 8);
  p.writeDoubleLE(stop, 40);
  return p;
}

/** TRAN 记录：6B flags + double tstart(+6) + double stop(+14) + double maxstep(+22)。 */
function tranPayload(stop: number, opts: { tstart?: number; uic?: boolean; maxStep?: number } = {}): Buffer {
  const p = Buffer.alloc(30);
  Buffer.from([0x01, 0x02, 0x01, opts.uic === true ? 0x02 : 0x01, 0x02, 0x02]).copy(p, 0);
  p.writeDoubleLE(opts.tstart ?? 0, 6);
  p.writeDoubleLE(stop, 14);
  p.writeDoubleLE(opts.maxStep ?? 1e-6, 22);
  return p;
}

/** 8cf2 记录：+176 是 TRAN 最大步长（1e10 表示未设置）。 */
function tmaxPayload(tmax: number): Buffer {
  const p = Buffer.alloc(184);
  p.writeDoubleLE(tmax, 176);
  return p;
}

/** DC 记录：+4 start，+20 stop。 */
function dcPayload(start: number, stop: number): Buffer {
  const p = Buffer.alloc(38);
  p.writeDoubleLE(start, 4);
  p.writeDoubleLE(stop, 20);
  return p;
}

/** 方波 type16 payload（readGeneratorWaveform code 5: +10 amp / +18 freq / +26 rise）。 */
function squarePayload(amplitude: number, frequency: number, rise: number): Buffer {
  const p = Buffer.alloc(24);
  p.writeDoubleLE(amplitude, 0);
  p.writeDoubleLE(frequency, 8);
  p.writeDoubleLE(rise, 16);
  return p;
}

describe('TSC 分析属性解码（合成记录）', () => {
  it('82f2/83f2/81f2 → AC/TRAN/DC 字段与卡片', () => {
    const buf = Buffer.concat([
      analysisRecord(0x82, 21, acPayload(10, 1e6)),
      analysisRecord(0x83, 18, tranPayload(1e-6, 2e-9)),
      analysisRecord(0x81, 19, dcPayload(0, 1)),
    ]);
    const dec = readTscAnalysis(buf);
    expect(dec.ac).toMatchObject({ points: 20, start: 10, stop: 1e6, card: '.AC DEC 20 10 1e6' });
    expect(dec.tran?.step).toBeCloseTo(2e-9, 20);
    expect(dec.tran?.stop).toBeCloseTo(1e-6, 15);
    expect(dec.tran?.card).toBe('.TRAN 2e-9 1e-6');
    expect(dec.dc).toMatchObject({ start: 0, stop: 1 });
    expect(dec.warnings).toEqual([]);
  });

  it('TRAN 完整参数：tstart/tmax/UIC 写入 .TRAN 卡（oracle 同序）', () => {
    // UIC only
    const uicOnly = readTscAnalysis(analysisRecord(0x83, 18, tranPayload(1e-6, { uic: true })));
    expect(uicOnly.tran).toMatchObject({ uic: true, tstart: 0 });
    expect(uicOnly.tran?.card).toBe('.TRAN 2e-9 1e-6 UIC');
    expect(uicOnly.tran?.tmax).toBeUndefined();

    // tstart > 0（TPS2491 形态：.TRAN 38U 19M 14M）
    const withStart = readTscAnalysis(analysisRecord(0x83, 18, tranPayload(0.019, { tstart: 0.014 })));
    expect(withStart.tran?.tstart).toBeCloseTo(0.014, 12);
    expect(withStart.tran?.card).toBe('.TRAN 3.8e-5 0.019 0.014');
    expect(withStart.tran?.uic).toBe(false);

    // tmax + UIC（TPS40007/UCC3803 形态：.TRAN 5U 2.5M 0 25N UIC）
    const withMax = readTscAnalysis(Buffer.concat([
      analysisRecord(0x83, 18, tranPayload(2.5e-3, { uic: true })),
      analysisRecord(0x8c, 32, tmaxPayload(2.5e-8)),
    ]));
    expect(withMax.tran).toMatchObject({ uic: true, tstart: 0 });
    expect(withMax.tran?.tmax).toBeCloseTo(2.5e-8, 20);
    expect(withMax.tran?.card).toBe('.TRAN 5e-6 0.0025 0 2.5e-8 UIC');

    // 1e10 哨兵 = tmax 未设置
    const sentinel = readTscAnalysis(Buffer.concat([
      analysisRecord(0x83, 18, tranPayload(1e-6)),
      analysisRecord(0x8c, 32, tmaxPayload(1e10)),
    ]));
    expect(sentinel.tran?.tmax).toBeUndefined();
    expect(sentinel.tran?.card).toBe('.TRAN 2e-9 1e-6');
  });

  it('83f2 旧版本布局（stop 在 +12）自动识别并解码（921fd9 样本形态）', () => {
    // 常规 +14 在这个 28 字节 payload 上会读成次正规垃圾 → 回退 +12 得到真实 stop。
    const legacy = Buffer.alloc(28);
    Buffer.from([0x01, 0x02, 0x01, 0x01, 0x00, 0x00]).copy(legacy, 0);
    legacy.writeDoubleLE(1e-6, 12);
    const dec = readTscAnalysis(analysisRecord(0x83, 18, legacy));
    expect(dec.tran?.stop).toBeCloseTo(1e-6, 15);
    expect(dec.tran?.step).toBeCloseTo(2e-9, 20);
    expect(dec.tran?.legacyLayout).toBe(true);
    expect(dec.tran?.card).toBe('.TRAN 2e-9 1e-6');
    expect(dec.warnings).toEqual([]);
  });

  it('DC 只解数值不生成 .DC 卡（扫描源/启用未解码），warning 可见', () => {
    const buf = Buffer.concat([
      analysisRecord(0x82, 21, acPayload(10, 1e6)),
      analysisRecord(0x83, 18, tranPayload(1e-6)),
      analysisRecord(0x81, 19, dcPayload(0, 1)),
    ]);
    const dec = readTscAnalysis(buf);
    expect(dec.dc).toMatchObject({ start: 0, stop: 1 });
    const inv = readTscInventory(buf);
    const built = buildTscNetlist(inv, buf);
    expect(built.text).not.toMatch(/^\.DC /m);
    expect(built.warnings.some((w) => w.includes('DC 扫描参数'))).toBe(true);
  });

  it('DEC 点数由总点数/十倍频程反推（100/6→16，100/4→25，100/8→12）', () => {
    for (const [start, stop, expected] of [
      [10, 1e7, 16],
      [1e4, 1e8, 25],
      [10, 1e9, 12],
    ] as const) {
      const dec = readTscAnalysis(analysisRecord(0x82, 21, acPayload(start, stop)));
      expect(dec.ac?.points).toBe(expected);
    }
  });

  it('记录不完整/字段非法 → 不解码（warning 而非猜测）', () => {
    const bad = Buffer.concat([
      analysisRecord(0x82, 21, Buffer.alloc(20)), // 太短
      analysisRecord(0x83, 18, Buffer.alloc(10)),
    ]);
    const dec = readTscAnalysis(bad);
    expect(dec.ac).toBeUndefined();
    expect(dec.tran).toBeUndefined();
  });
});

describe('TSC 分析解码 → 静态网表（合成 TSC）', () => {
  const base = buildTscFixture({
    tinaVersion: 'TINA 9.3.150 SF-TI',
    components: [
      {
        typeId: 16,
        name: 'VG1',
        value: 0,
        pinCount: 2,
        waveform: { code: 5, payload: squarePayload(1, 50e6, 1e-12) },
      },
    ],
  });

  it('周期波形用解码的 TRAN stop 展开（不再是“超出可展开范围”）', () => {
    const buf = Buffer.concat([base, analysisRecord(0x83, 18, tranPayload(4e-8))]);
    const inv = readTscInventory(buf);
    const built = buildTscNetlist(inv, buf);
    expect(built.errors).toEqual([]);
    expect(built.analyses).toContain('.TRAN 8e-11 4e-8');
    expect(built.text).toMatch(/PWL\(/);
  });

  it('decodeAnalysis:false 且无显式分析卡 → 仍 fail-closed', () => {
    const buf = Buffer.concat([base, analysisRecord(0x83, 18, tranPayload(4e-8))]);
    const inv = readTscInventory(buf);
    const built = buildTscNetlist(inv, buf, { decodeAnalysis: false });
    expect(built.errors.some((e) => e.includes('周期波形需要') || e.includes('超出可展开范围'))).toBe(true);
  });

  it('用户显式 .TRAN 优先于解码卡，不重复写入', () => {
    const lowFreq = buildTscFixture({
      tinaVersion: 'TINA 9.3.150 SF-TI',
      components: [{ typeId: 16, name: 'VG1', value: 0, pinCount: 2, waveform: { code: 5, payload: squarePayload(1, 1e3, 1e-5) } }],
    });
    const buf = Buffer.concat([lowFreq, analysisRecord(0x83, 18, tranPayload(4e-8))]);
    const inv = readTscInventory(buf);
    const built = buildTscNetlist(inv, buf, { extraLines: ['.TRAN 1U 1M'] });
    expect(built.errors).toEqual([]);
    expect(built.text.match(/^\.TRAN /gm)).toHaveLength(1);
    expect(built.text).toContain('.TRAN 1U 1M');
    expect(built.analyses).toContain('.TRAN 1U 1M');
    expect(built.analyses).not.toContain('.TRAN 8e-11 4e-8');
  });

  it('有解码 AC 时 .AC 卡写入网表', () => {
    const buf = Buffer.concat([base, analysisRecord(0x82, 21, acPayload(10, 1e6))]);
    const inv = readTscInventory(buf);
    const built = buildTscNetlist(inv, buf);
    expect(built.analyses).toContain('.AC DEC 20 10 1e6');
    expect(built.text).toContain('.AC DEC 20 10 1e6');
  });
});

const DIVIDER = path.join(EXAMPLES, 'Precision', 'Precise Active Voltage Divider.TSC');
const TPS40007 = path.join(EXAMPLES, 'Smps', 'TPS40007', 'TPS40007_START.TSC');
const LMH6551 = path.join(EXAMPLES, 'NSC Test Circuits', 'LMH6551 Test Circuit.TSC');
const TPS2491 = path.join(EXAMPLES, 'HotSwap', 'TPS2491', 'TPS2491_TRANS_ILIM_PLIM.tsc');

describe('TSC 分析解码：真实样例（本机有 TINA 安装时）', () => {
  it.skipIf(!existsSync(DIVIDER))('Divider：AC DEC 20 10 1MEG + TRAN 2N 1U（与 tina-export 一致）', async () => {
    const { readFile } = await import('node:fs/promises');
    const buf = await readFile(DIVIDER);
    const dec = readTscAnalysis(buf);
    expect(dec.ac).toMatchObject({ points: 20, start: 10, stop: 1e6 });
    expect(dec.tran?.stop).toBeCloseTo(1e-6, 15);
    expect(dec.tran?.step).toBeCloseTo(2e-9, 20);
  });

  it.skipIf(!existsSync(TPS40007))('TPS40007：TRAN 完整参数 5U 2.5M 0 25N UIC（与 oracle 一致）', async () => {
    const { readFile } = await import('node:fs/promises');
    const dec = readTscAnalysis(await readFile(TPS40007));
    expect(dec.ac).toMatchObject({ points: 20, start: 10, stop: 1e6 });
    expect(dec.tran?.stop).toBeCloseTo(2.5e-3, 12);
    expect(dec.tran?.step).toBeCloseTo(5e-6, 15);
    expect(dec.tran?.tstart).toBe(0);
    expect(dec.tran?.tmax).toBeCloseTo(2.5e-8, 20);
    expect(dec.tran?.uic).toBe(true);
    expect(dec.tran?.card).toBe('.TRAN 5e-6 0.0025 0 2.5e-8 UIC');
  });

  it.skipIf(!existsSync(TPS2491))('TPS2491：tstart=14M 写入 .TRAN 第三参数（与 oracle 一致）', async () => {
    const { readFile } = await import('node:fs/promises');
    const dec = readTscAnalysis(await readFile(TPS2491));
    expect(dec.tran?.stop).toBeCloseTo(0.019, 12);
    expect(dec.tran?.tstart).toBeCloseTo(0.014, 12);
    expect(dec.tran?.uic).toBe(false);
    expect(dec.tran?.card).toBe('.TRAN 3.8e-5 0.019 0.014');
  });

  it.skipIf(!existsSync(LMH6551))('LMH6551：周期波形文件解码后静态构建无 error', async () => {
    const { readFile } = await import('node:fs/promises');
    const { extractSpiceFromTsc } = await import('../src/core/tina/tsc.js');
    const buf = await readFile(LMH6551);
    const inv = readTscInventory(buf);
    const models = (await extractSpiceFromTsc(LMH6551)).lines;
    const built = buildTscNetlist(inv, buf, { modelLines: models });
    expect(built.errors).toEqual([]);
    expect(built.analyses.length).toBeGreaterThanOrEqual(1);
    expect(built.text).toMatch(/PWL\(/);
  });
});


