import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { diagnoseOperatingPoint } from '../src/core/diag/op-diag.js';
import { lintNetlistText } from '../src/core/lint/lint.js';
import { simulate } from '../src/core/sim/execute.js';
import { collectIncludeDeps } from '../src/core/sim/run.js';
import { SIM_REQUEST_SCHEMA, SIM_RESULT_SCHEMA } from '../src/core/sim/schema.js';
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

describe('audit regression suite (op-diag, device-diag, lint, include deps, schema)', () => {
  it('does not falsely clamp mid-rail node in single-supply divider or flag capacitor zero current', () => {
    const raw: RawFile = {
      dialect: 'ngspice',
      rawType: 'ascii',
      plots: [
        {
          plotname: 'Operating Point',
          flags: 'real',
          nPoints: 1,
          variables: [
            { index: 0, name: 'v(vdd_io)', type: 'voltage' },
            { index: 1, name: 'v(out)', type: 'voltage' },
            { index: 2, name: 'v(vp)', type: 'voltage' },
            { index: 3, name: 'i(c1)', type: 'current' },
            { index: 4, name: 'i(vdd)', type: 'current' },
          ],
          series: [
            { kind: 'real', data: new Float64Array([5]) },
            { kind: 'real', data: new Float64Array([2.5]) },
            { kind: 'real', data: new Float64Array([4.99]) },
            { kind: 'real', data: new Float64Array([0]) },
            { kind: 'real', data: new Float64Array([-2.5e-3]) },
          ],
        },
      ],
    };
    const diag = diagnoseOperatingPoint(raw)!;
    expect(diag.rails).toEqual({ vMin: 0, vMax: 5, span: 5 });
    // v(out)=2.5V is mid-rail (not clamped), v(vdd_io) is supply (excluded), v(vp)=4.99V is clamped high
    expect(diag.clampedNodes.map((n) => n.node)).toEqual(['v(vp)']);
    expect(diag.nearZeroBranches).toEqual([]);
  });

  it('ignores non-OP single-point plots such as Integrated Noise', () => {
    const raw: RawFile = {
      dialect: 'ngspice',
      rawType: 'ascii',
      plots: [
        {
          plotname: 'Integrated Noise',
          flags: 'real',
          nPoints: 1,
          variables: [{ index: 0, name: 'v(onoise_total)', type: 'voltage' }],
          series: [{ kind: 'real', data: new Float64Array([2e-5]) }],
        },
      ],
    };
    expect(diagnoseOperatingPoint(raw)).toBeNull();
  });

  it('matches solver physics for forward body bias, MOS body diode current, VDMOS mtriode, low-IBV Zener, and large-IS BJT', async () => {
    const net = [
      '* physics edge cases',
      '.model MFB NMOS(Vto=1 Kp=1m Gamma=1 Phi=0.6)',
      '.model MBD NMOS(Vto=1 Kp=1m Is=1e-14)',
      '.model MVD VDMOS(Vto=1 Kp=1m mtriode=2)',
      '.model DZLO D(Is=1e-14 N=1 Bv=5 Ibv=100n)',
      '.model QBIG NPN(Is=1e-9 Bf=100)',
      '* Forward body bias: Vbs=+0.2V -> Vth drops from 1.0 to ~0.858V, Vgs=0.95V -> SAT',
      'Vs1 s1 0 -0.2',
      'Vg1 g1 s1 0.95',
      'Vd1 d1 0 5',
      'M_fb d1 g1 s1 0 MFB W=10u L=10u',
      '* Body diode forward biased: Vd=-0.6V, Vg=Vs=Vb=0 -> |id| > 10uA',
      'Vd2 d2 0 -0.6',
      'M_bd d2 0 0 0 MBD W=10u L=10u',
      '* VDMOS mtriode=2: Vov=1V, Vds=0.75V -> mt*Vds=1.5 >= 1 -> SAT',
      'Vg3 g3 0 2',
      'Vd3 d3 0 0.75',
      'M_vd d3 g3 0 MVD',
      '* Low-IBV Zener at breakdown',
      'Vz vz 0 10',
      'Rz vz dz 1Meg',
      'D_zlo 0 dz DZLO',
      '* Large-IS BJT conducting at Vbe=0.35V',
      'Vb4 b4 0 0.35',
      'Vc4 c4 0 5',
      'Q_big c4 b4 0 QBIG',
      '.op',
      '.end',
    ].join('\n');
    const res = await simulate({
      circuit: { kind: 'netlist-text', text: net, name: 'physics_edges.cir' },
      solvers: ['native'],
      diag: true,
    });
    expect(res.status).toBe('ok');
    const byName = new Map(res.runs[0]!.diag!.devices!.map((d) => [d.name.toLowerCase(), d]));
    const mFb = byName.get('m_fb');
    expect(mFb?.kind === 'M' && mFb.region).toBe('SAT');
    expect(mFb?.kind === 'M' && mFb.vth).toBeLessThan(0.9);
    const mBd = byName.get('m_bd');
    expect(mBd?.kind === 'M' && mBd.id).toBeLessThan(-1e-5);
    const mVd = byName.get('m_vd');
    expect(mVd?.kind === 'M' && mVd.region).toBe('SAT');
    const dZlo = byName.get('d_zlo');
    expect(dZlo?.kind === 'D' && dZlo.region).toBe('BREAKDOWN');
    const qBig = byName.get('q_big');
    expect(qBig?.kind === 'Q' && qBig.region).toBe('ACTIVE');
  });

  it('handles .lib sections, missing includes, subckt-scoped models, wrdata forbid, $ comments, and element parsing edge cases in lint', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'spicehappy-lint-audit-'));
    try {
      await writeFile(
        path.join(tmpDir, 'corners.lib'),
        [
          '.lib tt',
          '.model D_TT D(Is=1e-14)',
          '.subckt ext_buf in out',
          'R1 in out 1k',
          '.ends ext_buf',
          '.endl',
          '.lib ff',
          '.model D_FF D(Is=2e-14)',
          '.endl',
        ].join('\n'),
        'utf8',
      );

      // 1. .lib section isolation + external subckt pin check + $ comment + Q positional area + 3-pin VDMOS + E POLY
      const net1 = [
        '* lib section test',
        '.lib corners.lib tt',
        '.model QN NPN(Is=1e-14)',
        '.model MVD VDMOS(Vto=1 Kp=1m)',
        'V1 in 0 5',
        'D1 in mid D_TT',
        'D2 mid 0 D_FF',
        'Q1 in mid 0 QN 2',
        'M1 in mid 0 MVD',
        'E1 out 0 POLY(1) in 0 0 1',
        'R_ps $G_DPWR out 10k',
        'V_ps $G_DPWR 0 5',
        'X1 out 0 ext_buf $ inline comment',
        '.end',
        'R_AFTER_END a b 1k',
      ].join('\n');
      const rep1 = await lintNetlistText(net1, {
        baseDir: tmpDir,
        subckt: 'ext_buf',
        pins: ['in', 'out'],
      });
      // D_FF is only in `ff` section -> must be hard UNDEFINED_MODEL (not downgraded!)
      expect(rep1.issues.some((i) => i.code === 'UNDEFINED_MODEL' && i.message.includes('D_FF'))).toBe(true);
      // No UNREADABLE_INCLUDE (internal `.lib tt` header was NOT treated as a file path)
      expect(rep1.issues.some((i) => i.code === 'UNREADABLE_INCLUDE')).toBe(false);
      // External subckt pin check succeeded, Q1 positional area, M1 3-pin VDMOS, E1 POLY, $ comment, post-.end all clean
      expect(rep1.issues.some((i) => i.code === 'SUBCKT_NOT_FOUND')).toBe(false);
      expect(rep1.issues.some((i) => i.code === 'UNDEFINED_SUBCKT')).toBe(false);
      expect(rep1.issues.some((i) => i.message.includes('R_AFTER_END'))).toBe(false);

      // 2. Missing .include emits UNREADABLE_INCLUDE warning + .subckt local .model does not leak
      const net2 = [
        '* scope + missing include',
        '.include missing_432.cir',
        '.subckt blk a b gain = 2',
        '.model LOCAL_D D(Is=1e-14)',
        'D1 a b LOCAL_D',
        '.ends blk',
        'V1 x 0 5',
        'X1 x y blk',
        'D2 y 0 LOCAL_D',
        '.control',
        'wrdata out.txt v(x)',
        '.endc',
      ].join('\n');
      const rep2 = await lintNetlistText(net2, {
        baseDir: tmpDir,
        subckt: 'blk',
        pins: ['a', 'b'],
        forbid: ['wrdata'],
      });
      expect(rep2.issues.some((i) => i.code === 'UNREADABLE_INCLUDE')).toBe(true);
      expect(rep2.issues.some((i) => i.code === 'SUBCKT_PIN_MISMATCH')).toBe(false);
      expect(rep2.issues.some((i) => i.code === 'FORBIDDEN_DIRECTIVE' && i.message.includes('wrdata'))).toBe(true);
      expect(rep2.issues.some((i) => i.code === 'MISSING_END')).toBe(true);
      expect(rep2.issues.some((i) => i.message.includes('LOCAL_D'))).toBe(true);

      // 3. collectIncludeDeps handles `.lib file section` and inline comments
      const topPath = path.join(tmpDir, 'top.cir');
      await writeFile(topPath, '* top\n.lib corners.lib tt ; corner\n.end\n', 'utf8');
      const deps = await collectIncludeDeps(topPath, tmpDir);
      expect(deps.map((d) => path.basename(d))).toEqual(['corners.lib']);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps SIM_REQUEST_SCHEMA and SIM_RESULT_SCHEMA in sync with runtime', () => {
    expect(SIM_REQUEST_SCHEMA.properties.solvers.items.enum).toContain('auto');
    expect(SIM_REQUEST_SCHEMA.properties).toHaveProperty('nativeOptions');
    expect(SIM_REQUEST_SCHEMA.properties).toHaveProperty('diag');
    expect(SIM_REQUEST_SCHEMA.properties.circuit.oneOf[1].properties).toHaveProperty('baseDir');
    expect(SIM_RESULT_SCHEMA.properties.circuit.properties.importedFrom.enum).toEqual(['asc', 'tsc']);
    expect(SIM_RESULT_SCHEMA.properties.runs.items.properties.routedFrom.enum).toEqual(['hspice', 'auto']);
    expect(SIM_RESULT_SCHEMA.properties.measurements.items.properties.source.enum).toContain('derived');
  });

  it('closes round-2 audit edge cases in lint, op-diag, and BJT saturation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'sh-lint-r2-'));
    try {
      // External library with subckt-local .model (must not leak globally)
      const extLib = path.join(tmpDir, 'ext_scoped.lib');
      await writeFile(
        extLib,
        [
          '.subckt blk a b gain =2',
          '.model EXT_LOCAL D(Is=1e-14)',
          'D1 a b EXT_LOCAL',
          '.ends blk',
        ].join('\n'),
        'utf8',
      );

      // 1. Absolute .include without baseDir + external subckt local model non-leak +
      //    gain =2 + E POLY(1) control node + $comment + Q {AREA} & 10mil
      const net = [
        '* r2 audit regression',
        `.include "${extLib}"`,
        '.model QN NPN(Is=1e-14 Bf=100)',
        'V1 in 0 1',
        'E1 out 0 POLY(1) in 0 0 1',
        'R1 out 0 1k $comment',
        'X1 out 0 blk gain =2 $tailcomment',
        'D_leak out 0 EXT_LOCAL',
        'Q1 out in 0 QN {AREA}',
        'Q2 out in 0 QN 10mil',
        '.end',
      ].join('\n');
      const rep = await lintNetlistText(net);
      expect(rep.issues.some((i) => i.code === 'UNREADABLE_INCLUDE')).toBe(false);
      expect(rep.issues.some((i) => i.code === 'DANGLING_NODE')).toBe(false);
      expect(rep.issues.some((i) => i.code === 'UNDEFINED_SUBCKT')).toBe(false);
      expect(
        rep.issues.some((i) => i.code === 'UNDEFINED_MODEL' && i.message.includes('EXT_LOCAL')),
      ).toBe(true);
      expect(rep.issues.some((i) => i.message.includes('{AREA}') || i.message.includes('10mil'))).toBe(false);

      // 2. Direct lint of a sectioned .lib file does not emit bogus UNREADABLE_INCLUDE for `.lib tt`
      const libText = ['.lib tt', '.model D1 D(Is=1e-14)', '.subckt s a b', 'D1 a b D1', '.ends', '.endl'].join('\n');
      const libRep = await lintNetlistText(libText, { baseDir: tmpDir });
      expect(libRep.issues.some((i) => i.code === 'UNREADABLE_INCLUDE')).toBe(false);

      // 3. op-diag treats V(vin) as supply so 5V/2.5V divider is not falsely clamped
      const divRaw: RawFile = {
        title: 'vin divider',
        date: '',
        plots: [
          {
            plotname: 'Operating Point',
            flags: 'real',
            nVariables: 2,
            nPoints: 1,
            variables: [
              { index: 0, name: 'V(vin)', type: 'voltage' },
              { index: 1, name: 'V(out)', type: 'voltage' },
            ],
            series: [
              { kind: 'real', data: new Float64Array([5]) },
              { kind: 'real', data: new Float64Array([2.5]) },
            ],
          },
        ],
      };
      const divDiag = diagnoseOperatingPoint(divRaw);
      expect(divDiag?.summary.clampedCount).toBe(0);

      // 4. Low-current BJT saturation (Vb=0.35V, Vc=Ve=0, Is=1e-14) classifies as SAT
      const satNet = [
        '* low-current bjt sat',
        '.model QN NPN(Is=1e-14 Bf=100)',
        'Vb b 0 0.35',
        'Vc c 0 0',
        'Q1 c b 0 QN',
        '.op',
        '.end',
      ].join('\n');
      const satRes = await simulate({
        circuit: { kind: 'netlist-text', text: satNet, name: 'bjt_low_sat.cir' },
        solvers: ['native'],
        diag: true,
      });
      expect(satRes.status).toBe('ok');
      const q1 = satRes.runs[0]?.diag?.devices?.find((d) => d.name.toLowerCase() === 'q1');
      expect(q1?.region).toBe('SAT');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
