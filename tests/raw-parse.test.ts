import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { measureAc, measureTran } from '../src/core/measure/measure.js';
import { parseRaw } from '../src/core/raw/parse.js';

const SMOKE = path.resolve(import.meta.dirname, '..', 'examples', 'smoke');

/** Theory: RC lowpass R=1k C=1u -> fc = 1/(2*pi*R*C) = 159.155 Hz, phase -45 deg at fc. */
const FC_THEORY = 159.155;

describe('LTspice raw parsing', () => {
  const ac = parseRaw(readFileSync(path.join(SMOKE, 'ltspice', 'rc_ac.raw')));
  const tran = parseRaw(readFileSync(path.join(SMOKE, 'ltspice', 'rc_tran.raw')));

  it('detects dialect and encoding', () => {
    expect(ac.dialect).toBe('ltspice');
    expect(ac.encoding).toBe('utf16le');
    expect(ac.rawType).toBe('binary');
  });

  it('parses AC plot with complex frequency axis', () => {
    const plot = ac.plots[0]!;
    expect(plot.plotname).toBe('AC Analysis');
    expect(plot.nPoints).toBe(71);
    expect(plot.series[0]!.kind).toBe('complex');
    const names = plot.variables.map((v) => v.name);
    expect(names).toContain('V(out)');
  });

  it('parses binary float32 transient data', () => {
    const plot = tran.plots[0]!;
    expect(plot.plotname).toBe('Transient Analysis');
    expect(plot.series[0]!.kind).toBe('real');
    const t = (plot.series[0] as { kind: 'real'; data: Float64Array }).data;
    // time axis must be monotonically non-decreasing
    for (let i = 1; i < plot.nPoints; i++) expect(t[i]!).toBeGreaterThanOrEqual(t[i - 1]!);
  });

  it('measures V(out) cutoff near theory', () => {
    const plot = ac.plots[0]!;
    const vout = plot.variables.map((v) => v.name).indexOf('V(out)');
    const m = measureAc(plot, vout)!;
    expect(m.peakGainDb).toBeCloseTo(0, 1);
    expect(m.bandwidth3dB!).toBeGreaterThan(FC_THEORY * 0.95);
    expect(m.bandwidth3dB!).toBeLessThan(FC_THEORY * 1.05);
    expect(m.phaseAtBandwidth!).toBeCloseTo(-45, 0);
  });
});

describe('ngspice raw parsing', () => {
  const ac = parseRaw(readFileSync(path.join(SMOKE, 'ngspice', 'rc_ac.raw')));

  it('detects dialect and ASCII values section', () => {
    expect(ac.dialect).toBe('ngspice');
    expect(ac.encoding).toBe('utf8');
    expect(ac.rawType).toBe('ascii');
  });

  it('parses AC plot and measures cutoff near theory', () => {
    const plot = ac.plots[0]!;
    expect(plot.plotname).toBe('AC Analysis');
    expect(plot.nPoints).toBe(71);
    const vout = plot.variables.map((v) => v.name).indexOf('v(out)');
    const m = measureAc(plot, vout)!;
    expect(m.bandwidth3dB!).toBeCloseTo(FC_THEORY, 0);
    expect(m.phaseAtBandwidth!).toBeCloseTo(-45, 0);
  });
});

describe('cross-solver agreement', () => {
  it('AC bandwidth agrees between LTspice and ngspice within 1%', () => {
    const lt = parseRaw(readFileSync(path.join(SMOKE, 'ltspice', 'rc_ac.raw')));
    const ng = parseRaw(readFileSync(path.join(SMOKE, 'ngspice', 'rc_ac.raw')));
    const bwOf = (raw: ReturnType<typeof parseRaw>) => {
      const plot = raw.plots[0]!;
      const name = plot.variables.map((v) => v.name).find((n) => /v\(out\)/i.test(n))!;
      return measureAc(plot, plot.variables.map((v) => v.name).indexOf(name))!.bandwidth3dB!;
    };
    const ltBw = bwOf(lt);
    const ngBw = bwOf(ng);
    expect(Math.abs(ltBw - ngBw) / ngBw).toBeLessThan(0.01);
  });

  it('transient final value agrees between solvers', () => {
    const lt = parseRaw(readFileSync(path.join(SMOKE, 'ltspice', 'rc_tran.raw')));
    const ng = parseRaw(readFileSync(path.join(SMOKE, 'ngspice', 'rc_tran.raw')));
    const finalOf = (raw: ReturnType<typeof parseRaw>) => {
      const plot = raw.plots[0]!;
      const name = plot.variables.map((v) => v.name).find((n) => /v\(out\)/i.test(n))!;
      return measureTran(plot, plot.variables.map((v) => v.name).indexOf(name))!.final;
    };
    expect(Math.abs(finalOf(lt) - finalOf(ng))).toBeLessThan(1e-3);
  });
});
