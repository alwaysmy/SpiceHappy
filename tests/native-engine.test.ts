import { describe, expect, it } from 'vitest';
import { NativeCircuit } from '../src/core/native/circuit.js';
import { parseNativeNetlist, parseSpiceNumber } from '../src/core/native/netlist.js';
import { parseNativeAnalysis, runNativeAnalysis } from '../src/core/native/analyze.js';

function circuit(text: string): NativeCircuit {
  return new NativeCircuit(parseNativeNetlist(text));
}

function bisect(f: (x: number) => number, lo: number, hi: number): number {
  let a = lo;
  let b = hi;
  let fa = f(a);
  for (let i = 0; i < 200; i++) {
    const m = (a + b) / 2;
    const fm = f(m);
    if (Math.abs(fm) < 1e-14 || b - a < 1e-14) return m;
    if (fa * fm <= 0) b = m;
    else {
      a = m;
      fa = fm;
    }
  }
  return (a + b) / 2;
}

describe('native engine: values and netlist parsing', () => {
  it('parses SPICE suffixes and units', () => {
    expect(parseSpiceNumber('1k')).toBe(1e3);
    expect(parseSpiceNumber('2.2uF')).toBeCloseTo(2.2e-6);
    expect(parseSpiceNumber('10MEG')).toBe(1e7);
    expect(parseSpiceNumber('1e-3')).toBe(1e-3);
    expect(parseSpiceNumber('25m')).toBe(0.025);
    expect(() => parseSpiceNumber('{R1}')).toThrow(/explicit numbers/);
  });

  it('rejects unknown subcircuits, includes and unsupported source waveforms', () => {
    expect(() => parseNativeNetlist('V1 a 0 1\nX1 a 0 MISSING_SUB\n')).toThrow(/unknown subcircuit/i);
    expect(() => parseNativeNetlist('V1 a 0 1\n.include foo.lib\n')).toThrow(/does not load/);
    expect(() => parseNativeNetlist('V1 a 0 AM(1 0.5 1k 10k 0)\nR1 a 0 1k\n')).toThrow(/not supported/);
  });

  it('parses PULSE/SIN/PWL sources', () => {
    const nl = parseNativeNetlist('V1 a 0 PULSE(0 5 1u 1u 1u 1m 2m)\nV2 b 0 SIN(0 1 1k)\nV3 c 0 PWL(0 0 1m 1 2m 0)\nR1 a 0 1k\nR2 b 0 1k\nR3 c 0 1k\n');
    expect(nl.elements.find((e) => e.name === 'V1')?.source?.kind).toBe('pulse');
    expect(nl.elements.find((e) => e.name === 'V2')?.source?.kind).toBe('sin');
    expect(nl.elements.find((e) => e.name === 'V3')?.source?.kind).toBe('pwl');
  });

  it('applies .model parameters and lets instance parameters override them', () => {
    const nl = parseNativeNetlist('.model DM D (Is=2e-14 N=1.2)\nD1 a 0 DM\nD2 a 0 DM Is=1e-14\nR1 a 0 1k\n');
    expect(nl.models.get('dm')?.params['is']).toBe(2e-14);
    const d2 = nl.elements.find((e) => e.name === 'D2')!;
    expect(d2.params['is']).toBe(1e-14);
  });
});

describe('native engine: DC', () => {
  it('DC divider', () => {
    const c = circuit('V1 in 0 10\nR1 in out 1k\nR2 out 0 2k\n');
    const { voltages } = c.solveDc();
    expect(voltages['out']).toBeCloseTo(20 / 3, 12);
    c.dispose();
  });

  it('current source', () => {
    const c = circuit('I1 0 out 1m\nR1 out 0 1k\n');
    const { voltages } = c.solveDc();
    expect(voltages['out']).toBeCloseTo(1, 12);
    c.dispose();
  });

  it('inverting op-amp (ideal VCVS)', () => {
    const c = circuit('V1 in 0 1\nR1 in inv 1k\nR2 inv out 10k\nE1 out 0 0 inv 100k\n');
    const { voltages } = c.solveDc();
    expect(voltages['out']).toBeCloseTo(-10, 2);
    c.dispose();
  });

  it('solves a zero-diagonal system (TINA would return 102)', () => {
    const c = circuit('V1 in 0 1\nE1 out 0 in 0 2\n');
    const { voltages } = c.solveDc();
    expect(voltages['out']).toBeCloseTo(2, 12);
    c.dispose();
  });

  it('diode DC matches the analytic reference', () => {
    const c = circuit('V1 in 0 5\nR1 in d 1k\nD1 d 0\n');
    const { voltages } = c.solveDc();
    const vt = (1.380649e-23 / 1.602176634e-19) * 300.15;
    const ref = bisect((vd) => (5 - vd) / 1e3 - 1e-14 * (Math.exp(vd / vt) - 1), 0, 1);
    expect(voltages['d']).toBeCloseTo(ref, 6);
    c.dispose();
  });

  it('zener reverse breakdown clamps like SPICE (continuous BV/IBV knee)', () => {
    const c = circuit('V1 in 0 10\nR1 in out 1k\nD1 0 out DZ\n.model DZ D(Is=1e-14 N=1 BV=5.1 IBV=0.05)\n');
    const { voltages } = c.solveDc();
    // LTspice 24.1.3 / ngspice-46 reference for the same netlist: 5.0402 V.
    expect(voltages['out']).toBeCloseTo(5.04023, 3);
    c.dispose();
  });

  it('BJT common-emitter bias matches the self-consistent reference', () => {
    const c = circuit('V1 5 0 5\nRb 5 b 1meg\nRc 5 c 1k\nQ1 c b 0 NPN Is=1e-14 Bf=100\n');
    const { voltages } = c.solveDc();
    const vt = (1.380649e-23 / 1.602176634e-19) * 300.15;
    const ref = bisect((vbe) => vbe - vt * Math.log(100 * (5 - vbe) / (1e6 * 1e-14)), 0, 0.9);
    expect(voltages['b']).toBeCloseTo(ref, 3);
    const ic = 100 * (5 - voltages['b']!) / 1e6;
    expect(voltages['c']).toBeCloseTo(5 - ic * 1e3, 2);
    c.dispose();
  });

  it('MOS common-source saturation', () => {
    const c = circuit('Vdd 5 0 5\nVg g 0 2\nRd 5 d 1k\nM1 d g 0 0 Vto=1 Kp=1m\n');
    const { voltages } = c.solveDc();
    expect(voltages['d']).toBeCloseTo(4.5, 2);
    c.dispose();
  });
});

describe('native engine: transient', () => {
  it('RC charge (backward Euler)', () => {
    const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
    const r = c.solveTran(5e-3, 1e-5, 'be', { uic: true });
    const tau = 1e-3;
    let err = 0;
    for (let i = 1; i < r.times.length; i++) {
      const t = r.times[i]!;
      err = Math.max(err, Math.abs(r.voltages['out']![i]! - 5 * (1 - Math.exp(-t / tau))));
    }
    expect(err).toBeLessThan(0.02);
    c.dispose();
  });

  it('RC charge (trapezoidal is second order)', () => {
    const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
    const r = c.solveTran(5e-3, 1e-5, 'trap', { uic: true });
    const tau = 1e-3;
    let err = 0;
    for (let i = 1; i < r.times.length; i++) {
      const t = r.times[i]!;
      err = Math.max(err, Math.abs(r.voltages['out']![i]! - 5 * (1 - Math.exp(-t / tau))));
    }
    expect(err).toBeLessThan(1e-3);
    c.dispose();
  });

  it('RL current rise', () => {
    const c = circuit('V1 in 0 5\nR1 in out 1k\nL1 out 0 1m\n');
    const r = c.solveTran(5e-6, 1e-8, 'be', { uic: true });
    const tau = 1e-6;
    let err = 0;
    for (let i = 1; i < r.times.length; i++) {
      const t = r.times[i]!;
      const iL = (5 - r.voltages['out']![i]!) / 1e3;
      err = Math.max(err, Math.abs(iL - (5 / 1e3) * (1 - Math.exp(-t / tau))));
    }
    expect(err).toBeLessThan(2e-5);
    c.dispose();
  });

  it('PULSE source drives an RC charge from the DC operating point', () => {
    const c = circuit('V1 in 0 PULSE(0 5 0 1u 1u 1 2)\nR1 in out 1k\nC1 out 0 1u\n');
    const r = c.solveTran(3e-3, 1e-5);
    expect(r.voltages['out']![0]).toBeCloseTo(0, 12);
    const tau = 1e-3;
    let err = 0;
    for (let i = 1; i < r.times.length; i++) {
      const t = r.times[i]!;
      err = Math.max(err, Math.abs(r.voltages['out']![i]! - 5 * (1 - Math.exp(-t / tau))));
    }
    expect(err).toBeLessThan(0.02);
    c.dispose();
  });

  it('transient without UIC starts at the DC operating point (SPICE semantics)', () => {
    const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
    const r = c.solveTran(3e-3, 1e-5);
    expect(r.voltages['out']![0]).toBeCloseTo(5, 9);
    expect(r.voltages['out']![r.voltages['out']!.length - 1]).toBeCloseTo(5, 9);
    c.dispose();
  });

  it('t=0 sample keeps the per-node DC operating point (not the first node voltage)', () => {
    // 回归：nodeSamples 初始化曾用 arr.set(stateV)，把"节点值向量"当成了
    // "时间序列"，于是所有节点的 t=0 采样都等于第 0 个节点的电压。
    const c = circuit('V1 in 0 10\nR1 in out 1k\nR2 out 0 2k\n');
    const r = c.solveTran(1e-4, 1e-5);
    expect(r.voltages['in']![0]).toBeCloseTo(10, 9);
    expect(r.voltages['out']![0]).toBeCloseTo(20 / 3, 9);
    expect(r.branchCurrents['V1']![0]).toBeCloseTo(-10 / 3e3, 12);
    c.dispose();
  });

  describe('UIC consistent initial state (t=0)', () => {
    it('RC: v(in)=5 (source at t=0), v(out)=0 (cap IC), i(v1)=-5 mA (charging current)', () => {
      const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
      const r = c.solveTran(5e-4, 1e-5, 'trap', { uic: true });
      expect(r.times[0]).toBe(0);
      expect(r.warnings).toEqual([]);
      expect(r.voltages['in']![0]).toBeCloseTo(5, 12);
      expect(r.voltages['out']![0]).toBeCloseTo(0, 12);
      expect(r.branchCurrents['V1']![0]).toBeCloseTo(-5e-3, 12);
      c.dispose();
    });

    it('RL: inductor starts at 0 A → out is pulled to 5 V with no source current', () => {
      const c = circuit('V1 in 0 5\nR1 in out 1k\nL1 out 0 1m\n');
      const r = c.solveTran(1e-6, 1e-8, 'be', { uic: true });
      expect(r.voltages['in']![0]).toBeCloseTo(5, 12);
      expect(r.voltages['out']![0]).toBeCloseTo(5, 12);
      expect(r.branchCurrents['V1']![0]).toBeCloseTo(0, 12);
      expect(r.branchCurrents['L1']![0]).toBeCloseTo(0, 12);
      c.dispose();
    });

    it('time-dependent sources are evaluated at t=0 (PULSE starts at v1)', () => {
      const hi = circuit('V1 in 0 PULSE(5 0 0 1u 1u 1m 2m)\nR1 in out 1k\nC1 out 0 1u\n');
      const rHi = hi.solveTran(1e-5, 1e-6, 'trap', { uic: true });
      expect(rHi.voltages['in']![0]).toBeCloseTo(5, 12);
      hi.dispose();

      const lo = circuit('V1 in 0 PULSE(0 5 1u 1u 1u 1m 2m)\nR1 in out 1k\nC1 out 0 1u\n');
      const rLo = lo.solveTran(2e-6, 1e-6, 'trap', { uic: true });
      expect(rLo.voltages['in']![0]).toBeCloseTo(0, 12);
      lo.dispose();
    });

    it('series capacitors pin the intermediate node to 0 V', () => {
      const c = circuit('V1 in 0 5\nR1 in a 1k\nC1 a out 1u\nC2 out 0 1u\n');
      const r = c.solveTran(1e-4, 1e-6, 'trap', { uic: true });
      expect(r.warnings).toEqual([]);
      expect(r.voltages['in']![0]).toBeCloseTo(5, 12);
      expect(r.voltages['a']![0]).toBeCloseTo(0, 12);
      expect(r.voltages['out']![0]).toBeCloseTo(0, 12);
      c.dispose();
    });

    it('falls back to a short-step limit with a warning when cap ICs conflict with an ideal source', () => {
      // 去耦电容直接并在 5 V 源两端：引脚 v(C)=0 与 v(source)=5 矛盾（奇异）。
      const res = runNativeAnalysis('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\nC2 in 0 1u\n', '.tran 10u 100u UIC');
      expect(res.warnings.some((w) => /UIC initial state is singular/i.test(w))).toBe(true);
      const plot = res.raw.plots[0]!;
      const first = new Map(plot.variables.map((v, i) => [v.name, plot.series[i]!.kind === 'real' ? plot.series[i]!.data[0] : NaN]));
      // 脉冲充电后电源值胜出；输出电容仍保持初值（≈0）
      expect(first.get('v(in)')).toBeCloseTo(5, 6);
      expect(Math.abs(first.get('v(out)')!)).toBeLessThan(1e-4);
    });
  });

  describe('.tran tstart / tmax (SPICE output window + step cap)', () => {
    function maxStep(times: Float64Array): number {
      let worst = 0;
      for (let i = 1; i < times.length; i++) worst = Math.max(worst, times[i]! - times[i - 1]!);
      return worst;
    }

    it('tmax caps the fixed step: dt = min(tstep, tmax)', () => {
      const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
      const r = c.solveTran(1e-3, 100e-6, 'trap', { uic: true, tmax: 20e-6 });
      expect(r.times[0]).toBe(0);
      expect(maxStep(r.times)).toBeLessThanOrEqual(20e-6 + 1e-18);
      // 与直接使用 20u 步长逐位一致（tmax 只是步长钳制，不改变积分路径）
      const ref = c.solveTran(1e-3, 20e-6, 'trap', { uic: true });
      expect(r.times.length).toBe(ref.times.length);
      for (let i = 0; i < r.times.length; i++) expect(r.voltages['out']![i]).toBeCloseTo(ref.voltages['out']![i]!, 15);
      c.dispose();
    });

    it('tmax larger than tstep leaves tstep alone', () => {
      const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
      const r = c.solveTran(5e-4, 10e-6, 'trap', { uic: true, tmax: 100e-6 });
      expect(maxStep(r.times)).toBeCloseTo(10e-6, 15);
      c.dispose();
    });

    it('tstart emits only samples at/after tstart but still integrates from 0', () => {
      const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
      const full = c.solveTran(5e-3, 10e-6, 'trap', { uic: true });
      const win = c.solveTran(5e-3, 10e-6, 'trap', { uic: true, tstart: 1e-3 });
      expect(win.times[0]).toBeCloseTo(1e-3, 12);
      expect(win.times.length).toBe(401); // 1ms..5ms，10u 步长
      expect(win.times[win.times.length - 1]).toBeCloseTo(5e-3, 12);
      // 是同一数学轨迹的切片（起点由 0→1ms 的积分决定，非零状态起点）
      const offset = full.times.findIndex((t) => Math.abs(t - win.times[0]!) < 1e-15);
      expect(offset).toBe(100);
      expect(win.voltages['out']![0]).toBeCloseTo(full.voltages['out']![offset]!, 15);
      // 1 ms = 1 τ：从 0 积分到窗口起点的值（不是 0）
      expect(win.voltages['out']![0]).toBeCloseTo(5 * (1 - Math.exp(-1)), 2);
      c.dispose();
    });

    it('a non-multiple tstart rounds up to the first sample >= tstart', () => {
      const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
      const tstart = 2.5e-5;
      const r = c.solveTran(1e-3, 10e-6, 'trap', { uic: true, tstart });
      expect(r.times[0]).toBeGreaterThanOrEqual(tstart);
      expect(r.times[0]! - tstart).toBeLessThan(10e-6);
      expect(r.times[0]).toBeCloseTo(3e-5, 15);
      c.dispose();
    });

    it('a tstart smaller than one step still excludes the t=0 sample', () => {
      const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
      const r = c.solveTran(1e-3, 10e-6, 'trap', { uic: true, tstart: 1e-12 });
      expect(r.times[0]).toBeGreaterThanOrEqual(1e-12);
      expect(r.times[0]).toBeCloseTo(1e-5, 15);
      c.dispose();
    });

    it('analysis card `.tran 10u 5m 1m 100u`: first sample >= 1 ms, step <= 100 us', () => {
      const r = runNativeAnalysis('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n', '.tran 10u 5m 1m 100u UIC');
      const plot = r.raw.plots[0]!;
      const time = plot.series[0]!.kind === 'real' ? plot.series[0]!.data : new Float64Array();
      expect(time[0]).toBeGreaterThanOrEqual(1e-3 - 1e-15);
      expect(time[0]).toBeCloseTo(1e-3, 12);
      expect(maxStep(time)).toBeLessThanOrEqual(100e-6 + 1e-18);
      expect(time[1]! - time[0]!).toBeCloseTo(10e-6, 15); // tmax > tstep：步长仍是 tstep
      expect(plot.nPoints).toBe(401);
    });

    it('analysis card with tmax < tstep clamps the output step', () => {
      const r = runNativeAnalysis('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n', '.tran 100u 5m 1m 20u UIC');
      const time = r.raw.plots[0]!.series[0]!.kind === 'real' ? r.raw.plots[0]!.series[0]!.data : new Float64Array();
      expect(Math.max(...Array.from(time).map((t, i) => (i === 0 ? 0 : t - time[i - 1]!)))).toBeLessThanOrEqual(20e-6 + 1e-18);
      expect(time[0]).toBeGreaterThanOrEqual(1e-3 - 1e-15);
    });

    it('rejects invalid tstart/tmax explicitly', () => {
      expect(() => parseNativeAnalysis('.tran 10u 5m 5m')).toThrow(/tstart .* must be smaller than tstop/);
      expect(() => parseNativeAnalysis('.tran 10u 5m 6m')).toThrow(/must be smaller than tstop/);
      expect(() => parseNativeAnalysis('.tran 10u 5m -1u')).toThrow(/tstart must be >= 0/);
      expect(() => parseNativeAnalysis('.tran 10u 5m 0 0')).toThrow(/tmax must be positive/);
      const c = circuit('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n');
      expect(() => c.solveTran(1e-3, 1e-5, 'trap', { tstart: 1e-3 })).toThrow(/must be smaller than tstop/);
      expect(() => c.solveTran(1e-3, 1e-5, 'trap', { tmax: 0 })).toThrow(/tmax must be positive/);
      c.dispose();
    });
  });
});

describe('native engine: AC', () => {
  it('RC low-pass at the cutoff frequency', () => {
    const c = circuit('V1 in 0 AC 1\nR1 in out 1k\nC1 out 0 1u\n');
    const fc = 1 / (2 * Math.PI * 1e3 * 1e-6);
    const r = c.solveAc([fc]);
    const mag = Math.hypot(r.voltages['out']!.re[0]!, r.voltages['out']!.im[0]!);
    expect(mag).toBeCloseTo(1 / Math.SQRT2, 6);
    c.dispose();
  });

  it('sweep matches the analytic magnitude and phase', () => {
    const c = circuit('V1 in 0 AC 1\nR1 in out 1k\nC1 out 0 1u\n');
    const fc = 1 / (2 * Math.PI * 1e3 * 1e-6);
    const r = c.acSweep(1, 1e6, 5);
    let worstMag = 0;
    let worstPhase = 0;
    for (let i = 0; i < r.freqs.length; i++) {
      const f = r.freqs[i]!;
      const re = r.voltages['out']!.re[i]!;
      const im = r.voltages['out']!.im[i]!;
      const h = Math.hypot(re, im);
      const ph = Math.atan2(im, re);
      worstMag = Math.max(worstMag, Math.abs(h - 1 / Math.sqrt(1 + (f / fc) ** 2)));
      worstPhase = Math.max(worstPhase, Math.abs(ph - -Math.atan(f / fc)));
    }
    expect(worstMag).toBeLessThan(1e-9);
    expect(worstPhase).toBeLessThan(1e-9);
    c.dispose();
  });

  it('linearizes nonlinear devices for AC at the DC operating point', () => {
    const c = circuit('V1 in 0 AC 1\nR1 in d 1k\nD1 d 0\n');
    const r = c.solveAc([1e3]);
    const mag = Math.hypot(r.voltages['d']!.re[0]!, r.voltages['d']!.im[0]!);
    expect(Number.isFinite(mag)).toBe(true);
    expect(mag).toBeGreaterThan(0);
    expect(mag).toBeLessThan(1);
    c.dispose();
  });
});

describe('native analysis cards', () => {
  it('parses .op/.tran/.ac/.dc', () => {
    expect(parseNativeAnalysis('.op')).toEqual({ kind: 'op' });
    const tran = parseNativeAnalysis('.tran 80u 40m');
    expect(tran.kind).toBe('tran');
    if (tran.kind === 'tran') {
      expect(tran.tstep).toBeCloseTo(8e-5, 15);
      expect(tran.tstop).toBeCloseTo(0.04, 15);
    }
    expect(parseNativeAnalysis('.ac dec 10 1 1meg')).toMatchObject({ kind: 'ac', scale: 'dec', points: 10, fstart: 1, fstop: 1e6 });
    expect(parseNativeAnalysis('.dc V1 0 1 0.1')).toMatchObject({ kind: 'dc', source: 'V1', start: 0, stop: 1, step: 0.1 });
  });

  it('rejects unsupported analyses explicitly', () => {
    expect(() => parseNativeAnalysis('.noise V(out) V1 dec 10 1 1meg')).toThrow(/does not support/);
    expect(() => parseNativeAnalysis('.tf V(out) V1')).toThrow(/does not support/);
  });

  it('produces comparable metrics for .op and .tran', () => {
    const op = runNativeAnalysis('V1 in 0 10\nR1 in out 1k\nR2 out 0 2k\n', '.op');
    expect(op.metrics.plots[0]!.kind).toBe('op');
    expect(op.metrics.plots[0]!.variables['v(out)']).toMatchObject({ kind: 'op' });

    const tran = runNativeAnalysis('V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n', '.tran 10u 5m UIC');
    const t = tran.metrics.plots[0]!;
    expect(t.kind).toBe('tran');
    const vout = t.variables['v(out)']!;
    expect(vout.kind).toBe('tran');
    if (vout.kind === 'tran') {
      expect(vout.final).toBeGreaterThan(4.9);
      expect(vout.final).toBeLessThan(5);
    }
  });

  it('runs a DC sweep', () => {
    const dc = runNativeAnalysis('V1 in 0 0\nR1 in out 1k\nR2 out 0 1k\n', '.dc V1 0 2 0.5');
    const vars = dc.metrics.plots[0]!.variables['v(out)'];
    expect(vars).toBeDefined();
    if (vars?.kind === 'tran') {
      expect(vars.max).toBeCloseTo(1, 9);
      expect(vars.final).toBeCloseTo(1, 9);
    }
  });
});
