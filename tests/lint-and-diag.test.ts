import { describe, expect, it } from 'vitest';
import { diagnoseOperatingPoint } from '../src/core/diag/op-diag.js';
import { lintNetlistText } from '../src/core/lint/lint.js';
import type { RawFile } from '../src/core/raw/types.js';

describe('spicehappy lint (static zero-sim netlist checks)', () => {
  it('catches T11-style .subckt pin typo (vcp ven vs vcc vee)', async () => {
    const net = [
      '* instrumentation amplifier',
      '.subckt inamp vip vim vout vcp ven gnd',
      'R1 vip vout 10k',
      'R2 vim gnd 10k',
      '.ends inamp',
      '.end',
    ].join('\n');
    const rep = await lintNetlistText(net, {
      subckt: 'inamp',
      pins: ['vip', 'vim', 'vout', 'vcc', 'vee', 'gnd'],
    });
    expect(rep.ok).toBe(false);
    expect(rep.issues.some((i) => i.code === 'SUBCKT_PIN_MISMATCH')).toBe(true);
  });

  it('catches duplicate instances, undefined .model/.subckt, dangling nodes, and forbidden directives', async () => {
    const net = [
      '* buggy netlist',
      'V1 in 0 5',
      'R1 in mid 1k',
      'R1 mid 0 2k',
      'D1 mid float D_MISSING',
      'X1 in out SUB_MISSING',
      '.control',
      'op',
      '.endc',
      '.end',
    ].join('\n');
    const rep = await lintNetlistText(net, { target: 'native' });
    expect(rep.ok).toBe(false);
    const codes = new Set(rep.issues.map((i) => i.code));
    expect(codes.has('DUPLICATE_INSTANCE')).toBe(true);
    expect(codes.has('UNDEFINED_MODEL')).toBe(true);
    expect(codes.has('UNDEFINED_SUBCKT')).toBe(true);
    expect(codes.has('DANGLING_NODE')).toBe(true);
    expect(codes.has('FORBIDDEN_DIRECTIVE')).toBe(true);
  });

  it('passes cleanly on valid netlist with matching .subckt signature', async () => {
    const net = [
      '* clean netlist',
      '.model D1N4148 D(Is=2.52n N=1.752)',
      '.subckt stage in out vcc gnd',
      'R1 in out 1k',
      'D1 out gnd D1N4148',
      'R2 out vcc 10k',
      '.ends stage',
      'V1 vcc 0 5',
      'V2 in 0 1',
      'X1 in out vcc 0 stage',
      'Rload out 0 10k',
      '.op',
      '.end',
    ].join('\n');
    const rep = await lintNetlistText(net, {
      subckt: 'stage',
      pins: ['in', 'out', 'vcc', 'gnd'],
      target: 'ngspice',
    });
    expect(rep.ok).toBe(true);
    expect(rep.errors).toBe(0);
    expect(rep.warnings).toBe(0);
  });
});

describe('diagnoseOperatingPoint (--diag)', () => {
  it('flags rail-clamped output nodes and near-zero branch currents (T12/T14 patterns)', () => {
    const raw: RawFile = {
      dialect: 'ngspice',
      rawType: 'ascii',
      plots: [
        {
          plotname: 'Operating Point',
          flags: 'real',
          nPoints: 1,
          variables: [
            { index: 0, name: 'v(vcc)', type: 'voltage' },
            { index: 1, name: 'v(vee)', type: 'voltage' },
            { index: 2, name: 'v(out)', type: 'voltage' },
            { index: 3, name: 'v(mid)', type: 'voltage' },
            { index: 4, name: 'i(vcc)', type: 'current' },
            { index: 5, name: 'i(vbg)', type: 'current' },
          ],
          series: [
            { kind: 'real', data: new Float64Array([15]) },
            { kind: 'real', data: new Float64Array([-15]) },
            { kind: 'real', data: new Float64Array([-14.98]) },
            { kind: 'real', data: new Float64Array([0.65]) },
            { kind: 'real', data: new Float64Array([-1e-3]) },
            { kind: 'real', data: new Float64Array([1e-14]) },
          ],
        },
      ],
    };
    const diag = diagnoseOperatingPoint(raw);
    expect(diag).not.toBeNull();
    expect(diag!.rails).toEqual({ vMin: -15, vMax: 15, span: 30 });
    expect(diag!.clampedNodes.map((n) => n.node)).toEqual(['v(out)']);
    expect(diag!.clampedNodes[0]!.rail).toBe('low');
    expect(diag!.nearZeroBranches.map((b) => b.branch)).toEqual(['i(vbg)']);
    expect(diag!.summary).toEqual({
      nodeCount: 4,
      branchCount: 2,
      clampedCount: 1,
      nearZeroBranchCount: 1,
      nonFiniteCount: 0,
    });
  });
});
