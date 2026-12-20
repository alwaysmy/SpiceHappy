import { describe, expect, it } from 'vitest';
import { diagnoseOperatingPoint } from '../src/core/diag/op-diag.js';
import { lintNetlistText } from '../src/core/lint/lint.js';
import { simulate } from '../src/core/sim/execute.js';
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

describe('simulate --diag (native device operating-region diagnostics)', () => {
  it('classifies NPN ACTIVE/SAT/CUTOFF and PNP ACTIVE accurately', async () => {
    const net = [
      '* BJT operating regions test',
      '.model QN NPN(Is=1e-14 Bf=100)',
      '.model QP PNP(Is=1e-14 Bf=100)',
      'Vcc vcc 0 10',
      '* Q_act: NPN active (Ib ~ 10uA -> Ic ~ 1mA, Vc ~ 8V)',
      'Rb1 vcc b1 930k',
      'Rc1 vcc c1 2k',
      'Q_act c1 b1 0 QN',
      '* Q_sat: NPN saturated (Ib ~ 1mA, Rc=2k tries Ic=5mA max)',
      'Rb2 vcc b2 9.3k',
      'Rc2 vcc c2 2k',
      'Q_sat c2 b2 0 QN',
      '* Q_off: NPN cutoff (base tied to 0)',
      'Rb3 b3 0 10k',
      'Rc3 vcc c3 2k',
      'Q_off c3 b3 0 QN',
      '* Q_pnp: PNP active (emitter at 10V, base ~ 9.3V, collector ~ 2V)',
      'Rb4 b4 0 930k',
      'Rc4 c4 0 2k',
      'Q_pnp c4 b4 vcc QP',
      '.op',
      '.end',
    ].join('\n');
    const res = await simulate({
      circuit: { kind: 'netlist-text', text: net, name: 'bjt_regions.cir' },
      solvers: ['native'],
      diag: true,
    });
    expect(res.status).toBe('ok');
    const run = res.runs[0]!;
    expect(run.diag).toBeDefined();
    expect(run.diag).not.toBeNull();
    const byName = new Map(run.diag!.devices!.map((d) => [d.name.toLowerCase(), d]));
    expect(byName.get('q_act')?.region).toBe('ACTIVE');
    expect(byName.get('q_sat')?.region).toBe('SAT');
    expect(byName.get('q_off')?.region).toBe('CUTOFF');
    expect(byName.get('q_pnp')?.region).toBe('ACTIVE');
    expect(byName.get('q_pnp')?.polarity).toBe('PNP');
    expect(run.diag!.summary.deviceCount).toBe(4);
    expect(run.diag!.summary.deviceRegionCounts).toEqual({ 'Q:ACTIVE': 2, 'Q:SAT': 1, 'Q:CUTOFF': 1 });
  });

  it('classifies NMOS SAT/LINEAR/CUTOFF and PMOS SAT accurately', async () => {
    const net = [
      '* MOS operating regions test',
      '.model MN NMOS(Vto=1 Kp=1m)',
      '.model MP PMOS(Vto=-1 Kp=1m)',
      'Vdd vdd 0 5',
      '* M_sat: Vgs=2V (>Vth=1), Vds=4V (>Vov=1) -> SAT',
      'Vg1 g1 0 2',
      'Rd1 vdd d1 2k',
      'M_sat d1 g1 0 0 MN W=10u L=10u',
      '* M_lin: Vgs=4V (Vov=3V), large Rd pulls Vds << 3V -> LINEAR',
      'Vg2 g2 0 4',
      'Rd2 vdd d2 10k',
      'M_lin d2 g2 0 0 MN W=10u L=10u',
      '* M_off: Vgs=0.2V (<Vth=1) -> CUTOFF',
      'Vg3 g3 0 0.2',
      'Rd3 vdd d3 2k',
      'M_off d3 g3 0 0 MN W=10u L=10u',
      '* M_psat: PMOS source=5V, gate=3V (|Vgs|=2 > 1), drain pulled low -> SAT',
      'Vg4 g4 0 3',
      'Rd4 d4 0 2k',
      'M_psat d4 g4 vdd vdd MP W=10u L=10u',
      '.op',
      '.end',
    ].join('\n');
    const res = await simulate({
      circuit: { kind: 'netlist-text', text: net, name: 'mos_regions.cir' },
      solvers: ['native'],
      diag: true,
    });
    expect(res.status).toBe('ok');
    const diag = res.runs[0]!.diag!;
    const byName = new Map(diag.devices!.map((d) => [d.name.toLowerCase(), d]));
    expect(byName.get('m_sat')?.region).toBe('SAT');
    expect(byName.get('m_lin')?.region).toBe('LINEAR');
    expect(byName.get('m_off')?.region).toBe('CUTOFF');
    expect(byName.get('m_psat')?.region).toBe('SAT');
    expect(byName.get('m_psat')?.polarity).toBe('PMOS');
  });

  it('classifies Diode FORWARD, REVERSE, and Zener BREAKDOWN accurately', async () => {
    const net = [
      '* Diode operating regions test',
      '.model DSTD D(Is=1e-14 N=1)',
      '.model DZ D(Is=1e-14 N=1 Bv=5.1 Ibv=1m)',
      'V1 v1 0 10',
      'Rf v1 df 1k',
      'D_fwd df 0 DSTD',
      'Rr v1 dr 1k',
      'D_rev 0 dr DSTD',
      'Rz v1 dz 1k',
      'D_zener 0 dz DZ',
      '.op',
      '.end',
    ].join('\n');
    const res = await simulate({
      circuit: { kind: 'netlist-text', text: net, name: 'diode_regions.cir' },
      solvers: ['native'],
      diag: true,
    });
    expect(res.status).toBe('ok');
    const diag = res.runs[0]!.diag!;
    const byName = new Map(diag.devices!.map((d) => [d.name.toLowerCase(), d]));
    expect(byName.get('d_fwd')?.region).toBe('FORWARD');
    expect(byName.get('d_rev')?.region).toBe('REVERSE');
    expect(byName.get('d_zener')?.region).toBe('BREAKDOWN');
  });

  it('omits diag when diag option is not requested', async () => {
    const net = ['* simple', 'V1 in 0 5', 'R1 in out 1k', 'R2 out 0 1k', '.op', '.end'].join('\n');
    const res = await simulate({
      circuit: { kind: 'netlist-text', text: net, name: 'plain.cir' },
      solvers: ['native'],
    });
    expect(res.status).toBe('ok');
    expect(res.runs[0]!.diag).toBeUndefined();
  });
});
