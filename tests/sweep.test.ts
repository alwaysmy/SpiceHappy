import { describe, expect, it } from 'vitest';
import {
  expandMonteCarlo,
  expandSweep,
  formatValue,
  instantiateNetlist,
  Lcg,
  ltspiceMcLines,
  ltspiceStepLines,
  parseSpiceValue,
  type McSpec,
  type SweepSpec,
} from '../src/core/sweep/sweep.js';
import { parseSweepLog, statsOf } from '../src/core/sweep/stats.js';

describe('SPICE value parsing', () => {
  it('parses engineering suffixes', () => {
    expect(parseSpiceValue('1k')).toBe(1000);
    expect(parseSpiceValue('100k')).toBe(100000);
    expect(parseSpiceValue('100Meg')).toBe(100e6);
    expect(parseSpiceValue('1u')).toBeCloseTo(1e-6, 12);
    expect(parseSpiceValue('4.7n')).toBeCloseTo(4.7e-9, 15);
    expect(parseSpiceValue('2.2p')).toBeCloseTo(2.2e-12, 18);
    expect(parseSpiceValue('1.5')).toBe(1.5);
  });

  it('follows SPICE convention: M/m = milli, Meg = mega', () => {
    expect(parseSpiceValue('1M')).toBeCloseTo(1e-3, 12);
    expect(parseSpiceValue('1m')).toBeCloseTo(1e-3, 12);
    expect(parseSpiceValue('1Meg')).toBe(1e6);
  });

  it('accepts scientific notation', () => {
    expect(parseSpiceValue('1e3')).toBe(1000);
    expect(parseSpiceValue('1.5E-6')).toBeCloseTo(1.5e-6, 12);
  });

  it('round-trips through formatValue', () => {
    for (const v of [1000, 100e6, 1e-6, 4.7e-9, 2.2e-12, 5.5]) {
      expect(parseSpiceValue(formatValue(v))).toBeCloseTo(v, 10);
    }
  });
});

describe('sweep expansion', () => {
  it('lin sweep includes both endpoints', () => {
    const vals = expandSweep({ param: 'X', kind: 'lin', start: 0, stop: 10, points: 5 });
    expect(vals).toEqual([0, 2.5, 5, 7.5, 10]);
  });

  it('log sweep spans decades with requested density', () => {
    const vals = expandSweep({ param: 'X', kind: 'log', start: 1, stop: 1000, points: 3 });
    expect(vals.length).toBe(10); // 3 decades * 3 pts
    expect(vals[0]).toBeCloseTo(1, 9);
    expect(vals[vals.length - 1]).toBeCloseTo(1000, 6);
  });

  it('list sweep passes values through', () => {
    expect(expandSweep({ param: 'X', kind: 'list', values: [1, 10, 100] })).toEqual([1, 10, 100]);
  });
});

describe('netlist instantiation', () => {
  it('replaces {Param} placeholders with formatted values', () => {
    const net = 'R1 a b {Rval}\nC1 b 0 {Cval}\n.end';
    const out = instantiateNetlist(net, { Rval: 10000, Cval: 1e-6 });
    expect(out).toContain('R1 a b 10k');
    expect(out).toContain('C1 b 0 1u');
  });

  it('also rewrites .param definitions to stay consistent', () => {
    const net = '.param Rval=1k Cval=1u\nR1 a b {Rval}\n.end';
    const out = instantiateNetlist(net, { Rval: 4700 });
    expect(out).toContain('.param Rval=4.7k');
    expect(out).toContain('R1 a b 4.7k');
  });

  it('handles whitespace inside braces', () => {
    expect(instantiateNetlist('R1 a b { Rval }', { Rval: 1000 })).toBe('R1 a b 1k');
  });
});

describe('deterministic Monte Carlo', () => {
  const spec: McSpec = {
    params: [{ param: 'R', nominal: 1000, tol: 0.05, distribution: 'uniform' }],
    runs: 10,
    seed: 42,
  };

  it('is reproducible for the same seed', () => {
    const a = expandMonteCarlo(spec);
    const b = expandMonteCarlo(spec);
    expect(a).toEqual(b);
  });

  it('differs for a different seed', () => {
    const a = expandMonteCarlo(spec);
    const b = expandMonteCarlo({ ...spec, seed: 43 });
    expect(a).not.toEqual(b);
  });

  it('stays within the tolerance band (uniform)', () => {
    const samples = expandMonteCarlo({ ...spec, runs: 500 });
    for (const s of samples) {
      const dev = (s.values['R']! - 1000) / 1000;
      expect(Math.abs(dev)).toBeLessThanOrEqual(0.05 + 1e-12);
    }
  });

  it('uniform distribution is roughly centered on nominal', () => {
    const samples = expandMonteCarlo({ ...spec, runs: 2000 });
    const mean = samples.reduce((a, s) => a + s.values['R']!, 0) / samples.length;
    expect(Math.abs(mean - 1000) / 1000).toBeLessThan(0.01);
  });

  it('normal distribution rarely exceeds 3 sigma', () => {
    const samples = expandMonteCarlo({
      params: [{ param: 'R', nominal: 1000, tol: 0.05, distribution: 'normal' }],
      runs: 2000,
      seed: 7,
    });
    const over = samples.filter((s) => Math.abs(s.values['R']! - 1000) > 3 * (0.05 * 1000));
    expect(over.length / samples.length).toBeLessThan(0.01);
  });
});

describe('LTspice injection', () => {
  it('emits .step lines with formatted values', () => {
    const specs: SweepSpec[] = [{ param: 'Rval', kind: 'list', values: [1000, 10000] }];
    const [line] = ltspiceStepLines(specs);
    expect(line).toBe('.step param Rval list 1k 10k');
  });

  it('emits MC lines as a step index plus values() lookup', () => {
    const lines = ltspiceMcLines({
      params: [{ param: 'R', nominal: 1000, tol: 0.01 }],
      runs: 3,
      seed: 1,
    });
    expect(lines[0]).toMatch(/^\.step param __mc_run list 1 2 3$/);
    expect(lines[1]).toMatch(/^\.param R = values\(__mc_run, /);
  });
});

describe('sweep log parsing', () => {
  it('parses .step + .meas tables (multi-step format)', () => {
    const log = [
      'Measurement: f3db',
      '\tstep\tmag(v(out))\tFROM\tTO',
      '\t   1\t158.8\t1\t1e6',
      '\t   2\t15.88\t1\t1e6',
      '',
      'Measurement: gain_dc',
      '\tstep\tmag(v(out))\tFROM\tTO',
      '\t   1\t0.9999\t1\t1e6',
      '\t   2\t0.9998\t1\t1e6',
    ].join('\n');
    const rep = parseSweepLog(log);
    expect(rep.samples.length).toBe(2);
    expect(rep.samples[0]!.measures['f3db']).toBeCloseTo(158.8, 6);
    expect(rep.samples[1]!.measures['f3db']).toBeCloseTo(15.88, 6);
    expect(rep.stats['f3db']!.n).toBe(2);
  });

  it('parses single-run log (WHEN takes the AT value, not the threshold)', () => {
    const log = 'f3db: mag(v(out))=0.7079 AT 177.445446255\ngain_dc: mag(v(out)) =(-0.000137304823478dB,0°) at 1';
    const rep = parseSweepLog(log);
    expect(rep.samples.length).toBe(1);
    // WHEN 型必须取 AT 后的横轴值（频率），不是阈值 0.7079
    expect(rep.samples[0]!.measures['f3db']).toBeCloseTo(177.445, 3);
    expect(rep.samples[0]!.measures['gain_dc']).toBeCloseTo(-0.0001373, 6);
  });

  it('parses LTspice FIND 步进表：取 at 列横轴值（24.x 唯一可用写法）', () => {
    // 双版本实测日志样本（LTspice 24.1.3 / XVII 17.0.36，RC 1k/1u dec 20）
    const log = [
      'Measurement: f3db',
      '  step\tmag(v(out))\tat',
      '     1\t(-3.00056175342dB,0°) \t158.799939395',
      '     2\t(-3.00056175342dB,0°) \t15.8799939395',
    ].join('\n');
    const rep = parseSweepLog(log);
    expect(rep.samples.length).toBe(2);
    expect(rep.samples[0]!.measures['f3db']).toBeCloseTo(158.799939395, 6);
    expect(rep.samples[1]!.measures['f3db']).toBeCloseTo(15.8799939395, 6);
    expect(rep.warnings).toEqual([]);
  });

  it('LTspice 24 的 999999 回退表：整表剔除 + warning，样本不出现哨兵', () => {
    // 24.1.3 实测：`.meas ac ... WHEN` 失败时打印窗口上界-1（默认 1..1e6 → 999999）
    const log = [
      'Measurement: f3db',
      '  step\tf3db\tFROM\tTO',
      '     1\t999999\t1\t1000000',
      '     2\t999999\t1\t1000000',
    ].join('\n');
    const rep = parseSweepLog(log);
    expect(rep.samples).toEqual([]);
    expect(rep.stats).toEqual({});
    expect(rep.warnings.some((w) => /999999/.test(w))).toBe(true);
    expect(rep.warnings.some((w) => /excluded/.test(w))).toBe(true);
  });

  it('LTspice 24 回退哨兵混在有效 FIND 表中：只剔除哨兵块，保留有效测量', () => {
    const log = [
      'Measurement: f3db',
      '  step\tmag(v(out))\tat',
      '     1\t(-3.0dB,0°) \t158.8',
      '     2\t(-3.0dB,0°) \t15.88',
      'Measurement: unreach',
      '  step\tunreach\tFROM\tTO',
      '     1\t999999\t1\t1000000',
      '     2\t999999\t1\t1000000',
    ].join('\n');
    const rep = parseSweepLog(log);
    expect(rep.samples.length).toBe(2);
    expect(rep.samples[0]!.measures['f3db']).toBeCloseTo(158.8, 6);
    expect(rep.samples[0]!.measures['unreach']).toBeUndefined();
    expect(rep.warnings.some((w) => /unreach/.test(w) && /999999/.test(w))).toBe(true);
  });

  it('LTspice XVII 的 FAIL\'ed 行与 24 单次运行回退行都记 warning、不进样本', () => {
    const failedLog = 'Measurement "unreach" FAIL\'ed\nf3db: mag(v(out))=0.7079 AT 158.808';
    const rep1 = parseSweepLog(failedLog);
    expect(rep1.samples[0]!.measures['unreach']).toBeUndefined();
    expect(rep1.samples[0]!.measures['f3db']).toBeCloseTo(158.808, 6);
    expect(rep1.warnings.some((w) => /FAIL'ed/.test(w) && /unreach/.test(w))).toBe(true);

    const singleFallback = 'f3db=999999 FROM 1 TO 1000000';
    const rep2 = parseSweepLog(singleFallback);
    expect(rep2.samples).toEqual([]);
    expect(rep2.warnings.some((w) => /999999/.test(w))).toBe(true);
  });
});

describe('statistics', () => {
  it('computes mean/stddev/3sigma for a known sample', () => {
    const s = statsOf('x', [1, 2, 3, 4, 5]);
    expect(s.n).toBe(5);
    expect(s.mean).toBeCloseTo(3, 12);
    expect(s.stdDev).toBeCloseTo(Math.sqrt(2.5), 12);
    expect(s.min).toBe(1);
    expect(s.max).toBe(5);
    expect(s.range).toBe(4);
    expect(s.mean3Sigma[0]).toBeCloseTo(3 - 3 * Math.sqrt(2.5), 12);
  });

  it('flags outliers beyond 3 sigma', () => {
    // 需要足够多的"正常"样本让 σ 变小，单个离群点才会超出 3σ
    const normal = Array.from({ length: 50 }, (_, i) => 100 + (i % 5) * 0.1); // 100..100.4，σ 很小
    const values = [...normal, 500]; // 一个明确离群点
    const rep = parseSweepLog(
      ['Measurement: x', 'step\tv', ...values.map((v, i) => `\t${i + 1}\t${v}`)].join('\n'),
    );
    expect(rep.stats['x']!.outliers).toContain(51);
  });

  it('reports CV percent', () => {
    const s = statsOf('x', [100, 100, 100]);
    expect(s.cvPercent).toBeCloseTo(0, 9);
  });
});
