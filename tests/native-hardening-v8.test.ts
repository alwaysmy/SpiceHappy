import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import path from 'node:path';
import { parseNativeAnalysis, runNativeAnalysis } from '../src/core/native/analyze.js';
import { NativeCircuit } from '../src/core/native/circuit.js';
import { runMonteCarloPreSampled } from '../src/core/native/montecarlo.js';
import { evaluateSpiceExpr, preprocessNativeNetlist } from '../src/core/native/preprocess.js';
import { parseNativeNetlist } from '../src/core/native/netlist.js';
import { importDialectNetlist } from '../src/core/native/dialect.js';
import { evalMosCaps, evalMosLevel1, stepIntegratorCoeffs, type CompiledMos } from '../src/core/native/devices.js';
import { createWasmSolver, DenseSolver } from '../src/core/sim/sparse-solver.js';
import { comparisonWarnings } from '../src/core/sim/execute.js';
import { compareSolverMetrics, DEFAULT_TOLERANCES } from '../src/core/validate/compare.js';
import { extractMetrics } from '../src/core/validate/metrics.js';
import { SOLVERS } from '../src/solvers/registry.js';
import type { RawPlot } from '../src/core/raw/types.js';

const ngspiceAvailable = (await SOLVERS.ngspice.detect({})).available;

const execFileAsync = promisify(execFile);
const TSX_CLI = path.resolve(process.cwd(), 'src/cli/index.ts');

function getOpVal(plot: RawPlot, varName: string): number {
  const idx = plot.variables.findIndex((v) => v.name.toLowerCase() === varName.toLowerCase());
  expect(idx, `expected variable ${varName} in plot`).toBeGreaterThanOrEqual(0);
  const s = plot.series[idx]!;
  expect(s.kind).toBe('real');
  return (s as { kind: 'real'; data: Float64Array }).data[0]!;
}

describe('native-hardening-v8 regressions', () => {
  describe('Batch 1: .temp, resistor TC1/TC2/TCE, JFET thermal, .dc fail-closed', () => {
    it('propagates .temp into behavioral TEMP and .param expressions', () => {
      const net = [
        '* temp propagation',
        '.temp 85',
        '.param k={TEMP + 15}',
        'V1 ref 0 {k}',
        'Rref ref 0 1k',
        'B1 out 0 V=TEMP',
        'Rout out 0 1k',
        '.op',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      const plot = res.raw.plots[0]!;
      expect(getOpVal(plot, 'v(ref)')).toBeCloseTo(100, 6);
      expect(getOpVal(plot, 'v(out)')).toBeCloseTo(85, 6);
    });

    it('scales resistors with TC1/TC2 and TCE according to .temp and TNOM', () => {
      const net = [
        '* resistor thermal scaling',
        '.temp 127',
        'I1 0 n1 1m',
        'R1 n1 0 1k TC1=1e-3 TC2=1e-5 TNOM=27',
        'I2 0 n2 1m',
        'R2 n2 0 1k TCE=0.5 TNOM=27',
        '.op',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      const plot = res.raw.plots[0]!;
      // dT = 100: R1 = 1000 * (1 + 0.1 + 0.1) = 1200 ohm => 1.2 V
      expect(getOpVal(plot, 'v(n1)')).toBeCloseTo(1.2, 6);
      // R2 = 1000 * 1.01^(0.5 * 100) = 1000 * 1.01^50
      const expectedR2 = 1000 * Math.pow(1.01, 50);
      expect(getOpVal(plot, 'v(n2)')).toBeCloseTo(expectedR2 * 1e-3, 5);
    });

    it('scales JFET VTO (VTOTC) and BETA (BETATCE) with .temp', () => {
      const makeNet = (tempC: number) => [
        '* jfet temp',
        `.temp ${tempC}`,
        'Vdd d 0 10',
        'Rd d dj 1k',
        'J1 dj 0 0 JMOD',
        '.model JMOD NJF(VTO=-2 BETA=1m VTOTC=-2m BETATCE=-0.5 TNOM=27)',
        '.op',
        '.end',
      ].join('\n');
      const r27 = runNativeAnalysis(makeNet(27), '.op');
      const r127 = runNativeAnalysis(makeNet(127), '.op');
      const id27 = getOpVal(r27.raw.plots[0]!, 'id(j1)');
      const id127 = getOpVal(r127.raw.plots[0]!, 'id(j1)');
      // At 27C: VTO=-2, BETA=1m => Id = 1m * (0 - (-2))^2 = 4mA
      expect(id27).toBeCloseTo(4e-3, 5);
      // At 127C: VTO=-2.2, BETA=1m * 1.01^(-50) => Id = BETA * 2.2^2
      const expectedId127 = 1e-3 * Math.pow(1.01, -50) * 2.2 * 2.2;
      expect(id127).toBeCloseTo(expectedId127, 5);
    });

    it('fails closed on unknown .dc source, duplicate 2D .dc source, >2D .dc, and invalid .dc TEMP', () => {
      const net = 'V1 in 0 5\nV2 b 0 1\nR1 in 0 1k\nR2 b 0 1k\n.end\n';
      expect(() => runNativeAnalysis(net, '.dc Vmissing 0 5 1')).toThrow(/\.dc sweep requires an existing.*VMISSING/i);
      expect(() => runNativeAnalysis(net, '.dc V1 0 5 1 V1 0 5 1')).toThrow(/cannot sweep 'V1' twice/i);
      expect(() => runNativeAnalysis(net, '.dc V1 0 5 1 V2 0 5 1 TEMP 0 50 25')).toThrow(/at most 2D \.dc/i);
      expect(() => runNativeAnalysis(net, '.dc TEMP -300 25 25')).toThrow(/invalid \.dc TEMP/i);
    });
  });

  describe('Nonlinear physics, preprocessor & dialect edge-case fixes', () => {
    it('computes non-zero MOSFET body-effect gmb at vsb === 0 and zero when clamped', () => {
      const dev: CompiledMos = {
        d: 0, g: 1, s: 2, b: 3,
        pol: 1,
        isVdmos: false, mtriode: 1,
        vto0: 0.7,
        beta: 1e-3,
        lam: 0.02,
        gamma: 0.5,
        phi: 0.6,
        isat: 1e-14,
        vt: 0.02585,
        vcrit: 0.7,
        oxideCap: 0, cgsOvl: 0, cgdOvl: 0, cgbOvl: 0,
        cgdmax: 0, cgdmin: 0, vdmosA: 1, cgsVdmos: 0,
        czbd: 0, czbs: 0, pb: 0.8, mj: 0.5, fc: 0.5, fcpb: 0.4, f1: 0, f2: 1, f3: 0,
        hasCap: false,
      };
      const atZero = evalMosLevel1(dev, 2.0, 3.0, 0);
      const expectedDvth = 0.5 / (2 * Math.sqrt(0.6));
      expect(atZero.gmb).toBeCloseTo(atZero.gm * expectedDvth, 10);
      expect(atZero.gmb).toBeGreaterThan(0);

      // When phi + vsb <= 0.01, sArg is clamped so dvth/dvsb === 0 => gmb === 0
      const clamped = evalMosLevel1(dev, 2.0, 3.0, -0.6);
      expect(clamped.gmb).toBe(0);
    });

    it('matches SPICE/math precedence for unary minus vs exponentiation (-2^2 = -4)', () => {
      const empty = new Map<string, number>();
      expect(evaluateSpiceExpr('-2^2', empty)).toBe(-4);
      expect(evaluateSpiceExpr('-2**2', empty)).toBe(-4);
      expect(evaluateSpiceExpr('(-2)^2', empty)).toBe(4);
      expect(evaluateSpiceExpr('2^-3', empty)).toBeCloseTo(0.125, 12);
    });

    it('does not corrupt offset + coeff*V(in) in tryLowerAffineEValue', () => {
      const net = [
        '* affine E value',
        'V1 in 0 3',
        'E1 out 0 VALUE={1 + 2*V(in)}',
        'R1 out 0 1k',
        '.op',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      // 1 + 2*3 = 7 V (previously corrupted to 3*3 = 9 V)
      expect(getOpVal(res.raw.plots[0]!, 'v(out)')).toBeCloseTo(7, 6);
    });

    it('fixes dialect POLY(1) odd powers, .func variable capture, and compact MOS TOX units', () => {
      const polyNet = [
        '* poly odd degree 5',
        'V1 in 0 -2',
        'E1 out 0 POLY(1) in 0 0 0 0 0 0 1',
        'R1 out 0 1k',
        '.op',
        '.end',
      ].join('\n');
      const polyRes = runNativeAnalysis(polyNet, '.op');
      expect(getOpVal(polyRes.raw.plots[0]!, 'v(out)')).toBeCloseTo(-32, 4);

      const funcImp = importDialectNetlist('.func add(a,b) = {a + 2*b}\nV1 n1 0 {add(b, 1)}\n.param b=5\n');
      expect(funcImp.netlist).toContain('((b) + 2*(1))');

      const mosImp = importDialectNetlist('.model N1 NMOS(LEVEL=49 VTH0=0.5 U0=400 TOX=10n)\n', { importCompactModels: true });
      // u0=400 cm^2/Vs = 0.04 m^2/Vs, epsOx=3.453e-11, tox=1e-8 => KP = 0.04 * 3.453e-3 = 1.3812e-4
      expect(mosImp.netlist).toMatch(/KP=1\.381\d?e-4/i);
    });

    it('wraps phase difference modulo 360 deg in compareSolverMetrics', () => {
      const makeAcPlot = (phaseDeg: number): RawPlot => {
        const rad = (phaseDeg * Math.PI) / 180;
        const freqs = Float64Array.of(10, 100, 1000);
        // Include a 1 -> 0.5 rolloff so phaseAt3dB / phase metrics are populated
        const mags = [1.0, 0.707, 0.2];
        const re = Float64Array.from(mags, (g) => g * Math.cos(rad));
        const im = Float64Array.from(mags, (g) => g * Math.sin(rad));
        return {
          title: 'AC', plotname: 'AC Analysis', command: '.ac dec 2 10 1000',
          flags: ['complex'], rawParams: {},
          variables: [{ name: 'frequency', type: 'frequency' }, { name: 'v(out)', type: 'complex' }],
          nPoints: 3,
          series: [{ kind: 'real', data: freqs }, { kind: 'complex', re, im }],
        };
      };
      const m1 = extractMetrics({ dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [makeAcPlot(179)] });
      const m2 = extractMetrics({ dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [makeAcPlot(-179)] });
      const cmp = compareSolverMetrics('ngspice', 'native', m1, m2, DEFAULT_TOLERANCES);
      expect(cmp.verdict).toBe('pass');
      const phaseEntry = cmp.metrics.find((m) => m.metric.toLowerCase().includes('phase'));
      expect(phaseEntry).toBeDefined();
      expect(phaseEntry!.absDiff).toBeCloseTo(2, 6);
    });

    it('converges cleanly on high-Vbe BJT overdrive via C1 linear continuation', () => {
      const net = [
        '* high Vbe BJT overdrive',
        'Vcc c 0 5',
        'Rc c q_c 100',
        'Vbb b 0 3',
        'Rb b q_b 100',
        'Q1 q_c q_b 0 QMOD',
        '.model QMOD NPN(IS=1e-14 BF=100)',
        '.op',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      const plot = res.raw.plots[0]!;
      expect(Number.isFinite(getOpVal(plot, 'v(q_c)'))).toBe(true);
      expect(getOpVal(plot, 'ic(q1)')).toBeGreaterThan(0.04);
    });
  });

  describe('Batch 2: Device branch & terminal current export + .meas ic/ib/ie/id/ig/is', () => {
    it('exports i(r*), i(d*), ic/ib/ie(q*), id/ig/is(m*) with KCL and supports .meas', () => {
      const net = [
        '* device currents + meas',
        'Vcc vcc 0 12',
        'Rc vcc c 2k',
        'Rb vcc b 200k',
        'Q1 c b e QNPN',
        'Re e 0 1k',
        '.model QNPN NPN(IS=1e-14 BF=100 RB=50 RC=10 RE=5)',
        '.meas op meas_ic avg ic(q1)',
        '.meas op meas_ir avg i(rc)',
        '.op',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op', {}, ['.meas op meas_ic avg ic(q1)', '.meas op meas_ir avg i(rc)']);
      const plot = res.raw.plots[0]!;
      const names = plot.variables.map((v) => v.name);
      // Synthetic parasitic resistors must NOT leak into exported variables
      expect(names.some((n) => n.includes('r__q_'))).toBe(false);

      const ic = getOpVal(plot, 'ic(q1)');
      const ib = getOpVal(plot, 'ib(q1)');
      const ie = getOpVal(plot, 'ie(q1)');
      const irc = getOpVal(plot, 'i(rc)');
      // Exact KCL & series equality
      expect(ic).toBeCloseTo(irc, 9);
      expect(ic + ib + ie).toBeCloseTo(0, 9);
      expect(ic).toBeGreaterThan(2e-3);
      expect(ib).toBeGreaterThan(2e-5);
      // .meas ic(q1) and i(rc)
      const mIc = res.measurements.find((m) => m.name === 'meas_ic');
      const mIr = res.measurements.find((m) => m.name === 'meas_ir');
      expect(mIc?.value).toBeCloseTo(ic, 9);
      expect(mIr?.value).toBeCloseTo(irc, 9);
    });

    it('exports i(r*) and i(c*) in transient and complex AC without duplicating i(l*)', () => {
      const net = [
        '* RLC tran + ac currents',
        'V1 in 0 DC 0 AC 1 PULSE(0 5 0 1u 1u 1m 2m)',
        'R1 in n1 100',
        'L1 n1 out 10m',
        'C1 out 0 10u',
        '.end',
      ].join('\n');
      const acRes = runNativeAnalysis(net, '.ac dec 5 10 10k');
      const acNames = acRes.raw.plots[0]!.variables.map((v) => v.name);
      expect(acNames).toContain('i(r1)');
      expect(acNames).toContain('i(c1)');
      expect(acNames.filter((n) => n === 'i(l1)').length).toBe(1);

      const tranRes = runNativeAnalysis(net, '.tran 10u 500u');
      const tranNames = tranRes.raw.plots[0]!.variables.map((v) => v.name);
      expect(tranNames).toContain('i(r1)');
      expect(tranNames).toContain('i(c1)');
      expect(tranNames.filter((n) => n === 'i(l1)').length).toBe(1);
    });
  });

  describe('CLI regressions: sim --analysis single/repeated & run -s native hint', () => {
    it('accepts single --analysis flag on CLI sim without throwing parseStringList error', async () => {
      const circuit = path.resolve(process.cwd(), 'examples/regression/03_bjt_diffpair_op_ac.net');
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', TSX_CLI, 'sim', circuit, '-s', 'native', '--analysis', '.op', '--json'],
        { cwd: process.cwd(), timeout: 20_000 },
      );
      const parsed = JSON.parse(stdout);
      expect(parsed.status).toBe('ok');
      expect(parsed.runs[0].analysis).toBe('.op');
      expect(parsed.runs[0].metrics.plots[0].variables['ic(q1)']).toBeDefined();
    }, 25_000);

    it('gives actionable hint when passing -s native to run subcommand', async () => {
      const circuit = path.resolve(process.cwd(), 'examples/regression/03_bjt_diffpair_op_ac.net');
      let stderr = '';
      let exitCode = 0;
      try {
        await execFileAsync(
          process.execPath,
          ['--import', 'tsx', TSX_CLI, 'run', circuit, '-s', 'native'],
          { cwd: process.cwd(), timeout: 20_000 },
        );
      } catch (err: unknown) {
        const e = err as { stderr?: string; code?: number };
        stderr = e.stderr ?? '';
        exitCode = e.code ?? 1;
      }
      expect(exitCode).not.toBe(0);
      expect(stderr).toMatch(/spicehappy sim -s native/i);
    }, 25_000);
  });

  describe('Batch 3: WASM KLU symbolic reuse, DC Stages 2-4, AC I(L) coupling & parser/execute fail-closed', () => {
    it('WASM KLU preserves explicit zeros in analyzePattern and frees numeric factor on singular refactor', async () => {
      const solver = await createWasmSolver();
      try {
        expect(solver.backendName).toBe('klu');
        // 2x2 CSC with explicit zero at (0, 1) during analyzePattern
        const indptr = new Int32Array([0, 2, 4]);
        const indices = new Int32Array([0, 1, 0, 1]);
        const dataZeroOff = new Float64Array([2, 0, 0, 4]);
        solver.analyzePattern(2, indptr, indices, dataZeroOff);
        const epochAfterAnalyze = solver.realFactorEpoch;
        // Now fill the previously-zero (0, 1) slot: must succeed via factorizeNumeric without rc=5 thrash
        const dataNonZeroOff = new Float64Array([2, 0, 1, 4]);
        expect(solver.factorizeNumeric(dataNonZeroOff)).toBe(true);
        expect(solver.realFactorEpoch).toBeGreaterThan(epochAfterAnalyze);
        // Solve [[2, 1], [0, 4]] * x = [5, 8] => x = [1.5, 2]
        const x = solver.solve(new Float64Array([5, 8]));
        expect(x[0]).toBeCloseTo(1.5, 10);
        expect(x[1]).toBeCloseTo(2.0, 10);

        // Singular numeric refactor must throw and not leave a stale singular factor usable by solve()
        expect(() => solver.factorizeNumeric(new Float64Array([0, 0, 0, 0]))).toThrow(/failed|singular/i);
        expect(() => solver.solve(new Float64Array([1, 1]))).toThrow(/failed/i);

        // Complex symbolic reuse with explicit (0,0) becoming non-zero
        const re0 = new Float64Array([2, 0, 0, 4]);
        const im0 = new Float64Array([0, 0, 0, 0]);
        solver.analyzePatternComplex(2, indptr, indices, re0, im0);
        const re1 = new Float64Array([2, 0, 1, 4]);
        const im1 = new Float64Array([0, 0, 0, 0]);
        solver.factorizeNumericComplex(re1, im1);
        const xc = solver.solveComplex(new Float64Array([5, 8]), new Float64Array([0, 0]));
        expect(xc.re[0]).toBeCloseTo(1.5, 10);
        expect(xc.re[1]).toBeCloseTo(2.0, 10);
      } finally {
        solver.dispose();
      }
    });

    it('keeps AC inductor branch rows when B/H sources sense I(L) and matches analytical response', () => {
      const net = [
        '* AC I(L) coupling test',
        'V1 in 0 AC 1',
        'R1 in n1 10',
        'L1 n1 0 1m',
        'B1 out 0 V=100*I(L1)',
        'Rload out 0 1k',
        '.end',
      ].join('\n');
      const ac = runNativeAnalysis(net, '.ac dec 2 1k 10k');
      const plot = ac.raw.plots[0]!;
      const freqIdx = plot.variables.findIndex((v) => v.name === 'frequency');
      const outIdx = plot.variables.findIndex((v) => v.name === 'v(out)');
      expect(outIdx).toBeGreaterThanOrEqual(0);
      const freqs = (plot.series[freqIdx]! as { kind: 'real'; data: Float64Array }).data;
      const outSeries = plot.series[outIdx]! as { kind: 'complex'; re: Float64Array; im: Float64Array };
      for (let i = 0; i < freqs.length; i++) {
        const w = 2 * Math.PI * freqs[i]!;
        // I(L1) = 1 / (10 + j*w*1e-3), V(out) = 100 * I(L1)
        const denom = 100 + (w * 1e-3) ** 2;
        const expRe = (100 * 10) / denom;
        const expIm = (-100 * w * 1e-3) / denom;
        expect(outSeries.re[i]).toBeCloseTo(expRe, 5);
        expect(outSeries.im[i]).toBeCloseTo(expIm, 5);
      }
    });

    it('fails closed on behavioral references to unknown nodes or non-branch currents', () => {
      const badNode = [
        '* typo node',
        'V1 in 0 1',
        'B1 out 0 V=2*V(in_typo)',
        'R1 out 0 1k',
        '.end',
      ].join('\n');
      expect(() => runNativeAnalysis(badNode, '.op')).toThrow(/unknown node 'in_typo'/i);

      const badCurr = [
        '* non-branch current',
        'V1 in 0 1',
        'R1 in 0 1k',
        'B1 out 0 V=10*I(R1)',
        'R2 out 0 1k',
        '.end',
      ].join('\n');
      expect(() => runNativeAnalysis(badCurr, '.op')).toThrow(/no MNA branch current/i);
    });

    it('handles nested .subckt/.ends and B-source mixed V(node)*{param} scoping', () => {
      const net = [
        '* nested subckt and B-source param',
        '.param g=3',
        '.subckt outer in out',
        '  .subckt inner a b',
        '    R1 a b 1k',
        '  .ends inner',
        '  X1 in mid inner',
        '  R2 mid 0 1k',
        '  B1 out 0 V=V(mid)*{g}',
        '.ends outer',
        'V1 vin 0 4',
        'Xtop vin vout outer',
        'Rload vout 0 10k',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      const plot = res.raw.plots[0]!;
      // mid = 2V, out = 2V * 3 = 6V
      expect(getOpVal(plot, 'v(vout)')).toBeCloseTo(6.0, 6);
    });

    it('fails closed on unrecognized body cards and unsupported C/L/V/I instance parameters', () => {
      const badCard = ['* title', 'V1 in 0 1', 'N1 in 0 1k', '.end'].join('\n');
      expect(() => parseNativeNetlist(badCard)).toThrow(/unrecognized element card/i);

      const badCap = ['* title', 'V1 in 0 1', 'C1 in 0 1u Rser=0.5', '.end'].join('\n');
      expect(() => parseNativeNetlist(badCap)).toThrow(/unsupported C instance parameter/i);

      const badSrc = ['* title', 'V1 in 0 5 Rser=50', 'R1 in 0 1k', '.end'].join('\n');
      expect(() => parseNativeNetlist(badSrc)).toThrow(/unsupported V source parameter/i);

      // Supported IC= on C and L must still parse cleanly
      const okCap = ['* title', 'V1 in 0 1', 'C1 in 0 1u IC=0.5', 'L1 in 0 1m IC=1m', '.end'].join('\n');
      expect(() => parseNativeNetlist(okCap)).not.toThrow();
    });

    it('surfaces not_comparable comparisons in comparisonWarnings', () => {
      const warns = comparisonWarnings([
        {
          analysisId: 'tran#1',
          reference: 'ltspice',
          solver: 'native',
          verdict: 'not_comparable',
          metrics: [{ variable: 'v(a)', metric: 'final', ref: 1, other: NaN, diff: NaN, verdict: 'not_comparable', note: 'non-finite value' }],
          onlyInRef: [],
          onlyInOther: [],
        },
      ]);
      expect(warns.length).toBe(1);
      expect(warns[0]).toMatch(/not comparable/i);
    });

    it('lexically scopes nested .subckt definitions without global name collision', () => {
      const net = [
        '* sibling nested subckts sharing inner name CELL',
        '.subckt A p n',
        '.subckt CELL x y',
        'R1 x y 1k',
        '.ends CELL',
        'X1 p n CELL',
        '.ends A',
        '.subckt B p n',
        '.subckt CELL x y',
        'R1 x y 3k',
        '.ends CELL',
        'X1 p n CELL',
        '.ends B',
        'V1 in 0 4',
        'XA in mid A',
        'XB mid 0 B',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      const plot = res.raw.plots[0]!;
      // R_A = 1k, R_B = 3k -> V(mid) = 4 * 3 / (1 + 3) = 3V
      expect(getOpVal(plot, 'v(mid)')).toBeCloseTo(3.0, 6);
    });

    it('does not double-map B-source V(port) inside mixed braces inside .subckt', () => {
      const net = [
        '* B-source with {V(in)}*{gain} inside subckt',
        '.subckt AMP in out PARAMS: gain=2.5',
        'B1 out 0 V={V(in)}*{gain}',
        'Rload out 0 1k',
        '.ends AMP',
        'V1 vin 0 2',
        'X1 vin vout AMP',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      const plot = res.raw.plots[0]!;
      expect(getOpVal(plot, 'v(vout)')).toBeCloseTo(5.0, 6);
    });

    it('fails closed on spaced or bare unknown C/L instance parameters', () => {
      const spacedCap = ['* title', 'V1 in 0 1', 'C1 in 0 1u Rser = 10', '.end'].join('\n');
      expect(() => parseNativeNetlist(spacedCap)).toThrow(/unsupported C instance parameter/i);

      const bareInd = ['* title', 'V1 in 0 1', 'L1 in 0 1m unknown', '.end'].join('\n');
      expect(() => parseNativeNetlist(bareInd)).toThrow(/unsupported L instance parameter/i);
    });

    it('matches solver KCL for high-forward-bias diode current extraction (arg > 40)', () => {
      // With Is=1e-18 and I=1A, v/nVt = ln(1e18) ~ 41.4 > 40; KCL requires i(D1) == -i(V1)
      const net = [
        '* high forward arg diode KCL',
        'V1 in 0 1.5',
        'R1 in a 1',
        'D1 a 0 DHIGH',
        '.model DHIGH D(Is=1e-18 N=1)',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(net, '.op');
      const plot = res.raw.plots[0]!;
      const iV1 = -getOpVal(plot, 'i(v1)');
      const iD1 = getOpVal(plot, 'i(d1)');
      expect(iV1).toBeGreaterThan(0.1);
      expect(Math.abs(iD1 - iV1) / iV1).toBeLessThan(1e-6);
    });

    it('preserves machine-precision KCL for TRAN capacitor currents in adaptive PULSE RC and UIC LC tank', () => {
      // 1. Adaptive PULSE RC (triggers adaptive LTE + breakpoint locking + linear output interpolation)
      const rcNet = [
        '* Series RC PULSE KCL check',
        'V1 in 0 PULSE(0 5 0 1u 1u 2.5m 5m)',
        'R1 in out 1k',
        'C1 out 0 1u',
        '.end',
      ].join('\n');
      const rcRes = runNativeAnalysis(rcNet, '.tran 10u 10m');
      const rcPlot = rcRes.raw.plots[0]!;
      const irIdx = rcPlot.variables.findIndex((v) => v.name.toLowerCase() === 'i(r1)');
      const icIdx = rcPlot.variables.findIndex((v) => v.name.toLowerCase() === 'i(c1)');
      expect(irIdx).toBeGreaterThanOrEqual(0);
      expect(icIdx).toBeGreaterThanOrEqual(0);
      const irSeries = rcPlot.series[irIdx]!;
      const icSeries = rcPlot.series[icIdx]!;
      expect(irSeries.kind).toBe('real');
      expect(icSeries.kind).toBe('real');
      if (irSeries.kind === 'real' && icSeries.kind === 'real') {
        let maxKclErr = 0;
        for (let k = 0; k < irSeries.data.length; k++) {
          const err = Math.abs(icSeries.data[k]! - irSeries.data[k]!);
          if (err > maxKclErr) maxKclErr = err;
        }
        expect(maxKclErr).toBeLessThan(1e-12);
      }

      // 2. Fixed-step/UIC LC Tank: i(C1) + i(L1) == 0 at every sample
      const lcNet = [
        '* Ideal LC tank UIC KCL check',
        'L1 n1 0 1m IC=0',
        'C1 n1 0 1u IC=5',
        '.end',
      ].join('\n');
      const lcRes = runNativeAnalysis(lcNet, '.tran 5u 1m uic');
      const lcPlot = lcRes.raw.plots[0]!;
      const ilIdx = lcPlot.variables.findIndex((v) => v.name.toLowerCase() === 'i(l1)');
      const icLcIdx = lcPlot.variables.findIndex((v) => v.name.toLowerCase() === 'i(c1)');
      expect(ilIdx).toBeGreaterThanOrEqual(0);
      expect(icLcIdx).toBeGreaterThanOrEqual(0);
      const ilSeries = lcPlot.series[ilIdx]!;
      const icLcSeries = lcPlot.series[icLcIdx]!;
      if (ilSeries.kind === 'real' && icLcSeries.kind === 'real') {
        let maxKclErr = 0;
        for (let k = 0; k < ilSeries.data.length; k++) {
          const err = Math.abs(icLcSeries.data[k]! + ilSeries.data[k]!);
          if (err > maxKclErr) maxKclErr = err;
        }
        expect(maxKclErr).toBeLessThan(1e-12);
      }
    });

    it('reports singular error code (1) instead of symbolic failure on numerically singular KLU matrix', async () => {
      const solver = await createWasmSolver();
      try {
        if (!solver.supportsRealSymbolicReuse || !solver.analyzePattern) return;
        const indptr = new Int32Array([0, 2, 4]);
        const indices = new Int32Array([0, 1, 0, 1]);
        const data = new Float64Array([1, 1, 1, 1]);
        expect(() => solver.analyzePattern!(2, indptr, indices, data)).toThrow(/singular/i);
      } finally {
        solver.dispose();
      }
    });

    it('tracks DenseSolver.realFactorEpoch across factorize and dispose', () => {
      const solver = new DenseSolver();
      const e0 = solver.realFactorEpoch;
      solver.factorize(2, new Int32Array([0, 1, 2]), new Int32Array([0, 1]), new Float64Array([2, 4]));
      const e1 = solver.realFactorEpoch;
      expect(e1).toBeGreaterThan(e0);
      solver.dispose();
      expect(solver.realFactorEpoch).toBeGreaterThan(e1);
    });

    it('preserves KCL for UIC t=0 capacitor current and R=0 resistor current', () => {
      const uicRc = [
        '* UIC RC t=0 KCL',
        'V1 in 0 5',
        'R1 in out 1k',
        'C1 out 0 1u IC=0',
        '.end',
      ].join('\n');
      const res = runNativeAnalysis(uicRc, '.tran 1u 100u uic');
      const plot = res.raw.plots[0]!;
      const ir = plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'i(r1)')]!;
      const ic = plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'i(c1)')]!;
      expect(ir.kind).toBe('real');
      expect(ic.kind).toBe('real');
      if (ir.kind === 'real' && ic.kind === 'real') {
        expect(Math.abs(ic.data[0]! - 5e-3)).toBeLessThan(1e-9);
        expect(Math.abs(ic.data[0]! - ir.data[0]!)).toBeLessThan(1e-9);
      }

      const rZero = ['* R=0 current check', 'V1 in 0 1', 'R1 in out 0', 'R2 out 0 1k', '.end'].join('\n');
      const rzPlot = runNativeAnalysis(rZero, '.op').raw.plots[0]!;
      expect(getOpVal(rzPlot, 'i(r1)')).toBeCloseTo(getOpVal(rzPlot, 'i(r2)'), 9);
    });

    it('uses lexical scoping when global subckt is invoked inside another subckt with shadowing local', () => {
      const net = [
        '* lexical scope shadowing test',
        '.subckt CELL p n',
        'R1 p n 1k',
        '.ends CELL',
        '.subckt WRAP p n',
        'X1 p n CELL',
        '.ends WRAP',
        '.subckt OUTER p n',
        '.subckt CELL a b',
        'R2 a b 9k',
        '.ends CELL',
        'X2 p n WRAP',
        '.ends OUTER',
        'V1 in 0 1',
        'X3 in 0 OUTER',
        '.end',
      ].join('\n');
      const plot = runNativeAnalysis(net, '.op').raw.plots[0]!;
      expect(Math.abs(getOpVal(plot, 'i(v1)'))).toBeCloseTo(1e-3, 9);
    });

    it('parenthesizes negative params in B-source, accepts spaced = params, RMOD after value, and .dc comments', () => {
      const negParam = [
        '* negative param precedence',
        '.param a=-2',
        'B1 out 0 V={a^2}',
        'R1 out 0 1k',
        '.end',
      ].join('\n');
      expect(getOpVal(runNativeAnalysis(negParam, '.op').raw.plots[0]!, 'v(out)')).toBeCloseTo(4, 6);

      const spaced = [
        '* spaced equals and R value before model',
        '.options temp = 85',
        '.model RMOD R(tc1 = 0.001)',
        'V1 in 0 1',
        'R1 in out 1k RMOD',
        'R2 out 0 1k',
        '.end',
      ].join('\n');
      const parsed = parseNativeNetlist(spaced);
      expect(parsed.temperatureC).toBeCloseTo(85, 6);
      const r1 = parsed.elements.find((e) => e.name === 'R1')!;
      expect(r1.model).toBe('rmod');
      // 1k * (1 + tc1 * (85 - 27)) = 1058 ohm
      expect(r1.value).toBeCloseTo(1058, 6);

      const dc = parseNativeAnalysis('.dc V1 0 5 1 ; sweep comment');
      expect(dc.kind).toBe('dc');
    });

    it('emits comparisonWarnings for warn verdict', () => {
      const warns = comparisonWarnings([
        {
          analysisId: 'ac#1',
          solver: 'ngspice',
          verdict: 'warn',
          metrics: [
            {
              plot: 'AC Analysis',
              variable: 'v(out)',
              metric: 'bw3dB',
              ref: 1000,
              other: null,
              diff: null,
              absDiff: null,
              tolerance: '±5%',
              verdict: 'warn',
              note: 'present in one solver only',
            },
          ],
          onlyInRef: [],
          onlyInOther: [],
        },
      ]);
      expect(warns.length).toBe(1);
      expect(warns[0]).toMatch(/warning/i);
      expect(warns[0]).toMatch(/v\(out\)\.bw3dB/);
    });

    it('extracts BJT/MOS transient displacement currents and AC small-signal currents without series resistors', () => {
      const bjtNet = [
        '* BJT no series R displacement & AC current',
        'Vcc c 0 5',
        'Rc c q_c 2k',
        'Vbb b_in 0 DC 0.72 AC 1 PULSE(0.7 0.75 0 1n 1n 50n 100n)',
        'Rb b_in b 1k',
        'Q1 q_c b 0 QN',
        '.model QN NPN(IS=1e-14 BF=100 CJE=10p CJC=5p TF=1n)',
        '.end',
      ].join('\n');
      const bjtTran = runNativeAnalysis(bjtNet, '.tran 0.2n 4n').raw.plots[0]!;
      const ibIdx = bjtTran.variables.findIndex((v) => v.name.toLowerCase() === 'ib(q1)');
      const icIdx = bjtTran.variables.findIndex((v) => v.name.toLowerCase() === 'ic(q1)');
      const ieIdx = bjtTran.variables.findIndex((v) => v.name.toLowerCase() === 'ie(q1)');
      const rbIdx = bjtTran.variables.findIndex((v) => v.name.toLowerCase() === 'i(rb)');
      expect(ibIdx).toBeGreaterThanOrEqual(0);
      expect(icIdx).toBeGreaterThanOrEqual(0);
      expect(ieIdx).toBeGreaterThanOrEqual(0);
      const ibSeries = bjtTran.series[ibIdx] as { kind: 'real'; data: Float64Array };
      const icSeries = bjtTran.series[icIdx] as { kind: 'real'; data: Float64Array };
      const ieSeries = bjtTran.series[ieIdx] as { kind: 'real'; data: Float64Array };
      const rbSeries = bjtTran.series[rbIdx] as { kind: 'real'; data: Float64Array };
      // During the 1ns rising edge, base displacement current flows noticeably above DC baseline
      let maxIbDiff = 0;
      for (let k = 0; k < ibSeries.data.length; k++) {
        expect(Math.abs(icSeries.data[k]! + ibSeries.data[k]! + ieSeries.data[k]!)).toBeLessThan(1e-12);
        maxIbDiff = Math.max(maxIbDiff, Math.abs(ibSeries.data[k]! - ibSeries.data[0]!));
      }
      expect(maxIbDiff).toBeGreaterThan(2e-5);
      // Verify peak ib tracks external Rb current accurately via solver companion nlCapCurrents
      const peakIb = Math.max(...Array.from(ibSeries.data, Math.abs));
      const peakRb = Math.max(...Array.from(rbSeries.data, Math.abs));
      expect(Math.abs(peakIb - peakRb) / peakRb).toBeLessThan(0.05);

      const bjtAc = runNativeAnalysis(bjtNet, '.ac dec 2 1k 10meg').raw.plots[0]!;
      const acRc = bjtAc.series[bjtAc.variables.findIndex((v) => v.name.toLowerCase() === 'i(rc)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const acIc = bjtAc.series[bjtAc.variables.findIndex((v) => v.name.toLowerCase() === 'ic(q1)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const acRb = bjtAc.series[bjtAc.variables.findIndex((v) => v.name.toLowerCase() === 'i(rb)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const acIb = bjtAc.series[bjtAc.variables.findIndex((v) => v.name.toLowerCase() === 'ib(q1)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      for (let f = 0; f < acIc.re.length; f++) {
        expect(Math.hypot(acIc.re[f]! - acRc.re[f]!, acIc.im[f]! - acRc.im[f]!)).toBeLessThan(1e-9);
        expect(Math.hypot(acIb.re[f]! - acRb.re[f]!, acIb.im[f]! - acRb.im[f]!)).toBeLessThan(1e-9);
      }

      const mosNet = [
        '* MOS no series R displacement & AC current',
        'Vdd d 0 5',
        'Rd d dm 1k',
        'Vg g_in 0 DC 2 AC 1 PULSE(1.5 2.5 0 1n 1n 50n 100n)',
        'Rg g_in g 500',
        'M1 dm g 0 0 MN W=10u L=1u',
        '.model MN NMOS(VTO=0.7 KP=2e-4 CGSO=1n CGDO=0.5n)',
        '.end',
      ].join('\n');
      const mosTran = runNativeAnalysis(mosNet, '.tran 0.2n 4n').raw.plots[0]!;
      const igIdx = mosTran.variables.findIndex((v) => v.name.toLowerCase() === 'ig(m1)');
      const rgIdx = mosTran.variables.findIndex((v) => v.name.toLowerCase() === 'i(rg)');
      const igSeries = mosTran.series[igIdx] as { kind: 'real'; data: Float64Array };
      const rgSeries = mosTran.series[rgIdx] as { kind: 'real'; data: Float64Array };
      expect(Math.max(...Array.from(igSeries.data, Math.abs))).toBeGreaterThan(1e-5);
      expect(Math.abs(Math.max(...Array.from(igSeries.data, Math.abs)) - Math.max(...Array.from(rgSeries.data, Math.abs))) / Math.max(...Array.from(rgSeries.data, Math.abs))).toBeLessThan(0.05);

      const mosAc = runNativeAnalysis(mosNet, '.ac dec 2 1k 10meg').raw.plots[0]!;
      const macRd = mosAc.series[mosAc.variables.findIndex((v) => v.name.toLowerCase() === 'i(rd)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const macId = mosAc.series[mosAc.variables.findIndex((v) => v.name.toLowerCase() === 'id(m1)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const macRg = mosAc.series[mosAc.variables.findIndex((v) => v.name.toLowerCase() === 'i(rg)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const macIg = mosAc.series[mosAc.variables.findIndex((v) => v.name.toLowerCase() === 'ig(m1)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      for (let f = 0; f < macId.re.length; f++) {
        expect(Math.hypot(macId.re[f]! - macRd.re[f]!, macId.im[f]! - macRd.im[f]!)).toBeLessThan(1e-9);
        expect(Math.hypot(macIg.re[f]! - macRg.re[f]!, macIg.im[f]! - macRg.im[f]!)).toBeLessThan(1e-9);
      }

      const diodeAcNet = [
        '* Diode no Rs AC current',
        'V1 a 0 DC 0.7 AC 1',
        'R1 a d 1k',
        'D1 d 0 DM',
        '.model DM D(IS=1e-14 N=1 CJO=10p TT=1n)',
        '.end',
      ].join('\n');
      const dAc = runNativeAnalysis(diodeAcNet, '.ac dec 2 1k 10meg').raw.plots[0]!;
      const dR = dAc.series[dAc.variables.findIndex((v) => v.name.toLowerCase() === 'i(r1)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const dI = dAc.series[dAc.variables.findIndex((v) => v.name.toLowerCase() === 'i(d1)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      for (let f = 0; f < dI.re.length; f++) {
        expect(Math.hypot(dI.re[f]! - dR.re[f]!, dI.im[f]! - dR.im[f]!)).toBeLessThan(1e-9);
      }

      const jfetAcNet = [
        '* JFET AC current',
        'Vdd dd 0 10',
        'Rd dd d 1k',
        'Vg g 0 DC -0.5 AC 1',
        'J1 d g 0 JM',
        '.model JM NJF(VTO=-2 BETA=1m)',
        '.end',
      ].join('\n');
      const jAc = runNativeAnalysis(jfetAcNet, '.ac dec 2 1k 100k').raw.plots[0]!;
      const jRd = jAc.series[jAc.variables.findIndex((v) => v.name.toLowerCase() === 'i(rd)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const jId = jAc.series[jAc.variables.findIndex((v) => v.name.toLowerCase() === 'id(j1)')] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      for (let f = 0; f < jId.re.length; f++) {
        expect(Math.hypot(jId.re[f]! - jRd.re[f]!, jId.im[f]! - jRd.im[f]!)).toBeLessThan(1e-9);
      }
    });
  });

  describe('JFET CGS/CGD junction capacitances (AC & TRAN)', () => {
    it('stamps bias-dependent CGS/CGD in AC for NJF & PJF with exact gate/drain KCL', () => {
      const net = [
        '* Symmetric NJF & PJF common-source stages with CGS/CGD',
        '.model JN NJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=5p CGD=3p PB=0.8 FC=0.5)',
        '.model JP PJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=5p CGD=3p PB=0.8 FC=0.5)',
        'Vdd vdd 0 12',
        'Vss vss 0 -12',
        'Vin1 in1 0 DC -0.5 AC 1',
        'Rg1 in1 g1 10k',
        'Rd1 vdd d1 2k',
        'J1 d1 g1 0 JN',
        'Vin2 in2 0 DC 0.5 AC 1',
        'Rg2 in2 g2 10k',
        'Rd2 vss d2 2k',
        'J2 d2 g2 0 JP',
        '.end',
      ].join('\n');
      const ac = runNativeAnalysis(net, '.ac dec 20 1k 100Meg');
      const plot = ac.raw.plots[0]!;
      const m1 = ac.metrics.plots[0]!.variables['v(d1)'] as { peakGainDb: number; bw3dB?: number };
      const m2 = ac.metrics.plots[0]!.variables['v(d2)'] as { peakGainDb: number; bw3dB?: number };

      expect(m1.bw3dB).toBeDefined();
      expect(m2.bw3dB).toBeDefined();
      // Miller-multiplied CGD + CGS with Rg=10k gives a MHz-range -3 dB pole
      expect(m1.bw3dB!).toBeGreaterThan(5e5);
      expect(m1.bw3dB!).toBeLessThan(2e7);
      // Symmetric NJF and PJF must match in both gain and -3 dB bandwidth
      expect(Math.abs(m1.peakGainDb - m2.peakGainDb)).toBeLessThan(0.01);
      expect(Math.abs(m1.bw3dB! - m2.bw3dB!) / m1.bw3dB!).toBeLessThan(0.005);

      const getC = (name: string) =>
        plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === name)] as {
          kind: 'complex';
          re: Float64Array;
          im: Float64Array;
        };
      const ig1 = getC('ig(j1)');
      const irg1 = getC('i(rg1)');
      const id1 = getC('id(j1)');
      const ird1 = getC('i(rd1)');
      const ig2 = getC('ig(j2)');
      const irg2 = getC('i(rg2)');
      const id2 = getC('id(j2)');
      const ird2 = getC('i(rd2)');

      let maxGateMag = 0;
      for (let f = 0; f < ig1.re.length; f++) {
        maxGateMag = Math.max(maxGateMag, Math.hypot(ig1.re[f]!, ig1.im[f]!));
        expect(Math.hypot(ig1.re[f]! - irg1.re[f]!, ig1.im[f]! - irg1.im[f]!)).toBeLessThan(1e-11);
        expect(Math.hypot(id1.re[f]! - ird1.re[f]!, id1.im[f]! - ird1.im[f]!)).toBeLessThan(1e-11);
        expect(Math.hypot(ig2.re[f]! - irg2.re[f]!, ig2.im[f]! - irg2.im[f]!)).toBeLessThan(1e-11);
        expect(Math.hypot(id2.re[f]! - ird2.re[f]!, id2.im[f]! - ird2.im[f]!)).toBeLessThan(1e-11);
      }
      // At 100 MHz, gate displacement current must be non-trivial (> 10 uA)
      expect(maxGateMag).toBeGreaterThan(1e-5);
    });

    it('integrates JFET CGS/CGD charges in TRAN for NJF & PJF with exact KCL', () => {
      const net = [
        '* NJF & PJF transient step with CGS/CGD Miller capacitance',
        '.model JN NJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=10p CGD=5p PB=1.0 FC=0.5)',
        '.model JP PJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=10p CGD=5p PB=1.0 FC=0.5)',
        'Vdd vdd 0 12',
        'Vss vss 0 -12',
        'Vin1 in1 0 PULSE(-1.2 -0.2 50n 20n 20n 200n 500n)',
        'Rg1 in1 g1 5k',
        'Rd1 vdd d1 2k',
        'J1 d1 g1 0 JN',
        'Vin2 in2 0 PULSE(1.2 0.2 50n 20n 20n 200n 500n)',
        'Rg2 in2 g2 5k',
        'Rd2 vss d2 2k',
        'J2 d2 g2 0 JP',
        '.end',
      ].join('\n');
      const tr = runNativeAnalysis(net, '.tran 2n 400n');
      const plot = tr.raw.plots[0]!;
      const getR = (name: string) =>
        (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === name)] as { kind: 'real'; data: Float64Array }).data;

      const ig1 = getR('ig(j1)');
      const irg1 = getR('i(rg1)');
      const id1 = getR('id(j1)');
      const ird1 = getR('i(rd1)');
      const ig2 = getR('ig(j2)');
      const irg2 = getR('i(rg2)');
      const id2 = getR('id(j2)');
      const ird2 = getR('i(rd2)');
      const vd1 = getR('v(d1)');
      const vd2 = getR('v(d2)');

      let maxIg1 = 0;
      let maxIgKclErr = 0;
      let maxIdKclErr = 0;
      for (let k = 0; k < ig1.length; k++) {
        maxIg1 = Math.max(maxIg1, Math.abs(ig1[k]!));
        maxIgKclErr = Math.max(
          maxIgKclErr,
          Math.abs(ig1[k]! - irg1[k]!),
          Math.abs(ig2[k]! - irg2[k]!),
        );
        maxIdKclErr = Math.max(
          maxIdKclErr,
          Math.abs(id1[k]! - ird1[k]!),
          Math.abs(id2[k]! - ird2[k]!),
        );
        // Symmetric NJF and PJF drain waveforms must be exact negatives
        expect(Math.abs(vd1[k]! + vd2[k]!)).toBeLessThan(1e-6);
      }
      // Non-trivial displacement gate current during 20 ns edge (> 50 uA)
      expect(maxIg1).toBeGreaterThan(5e-5);
      // Gate KCL (linear Rg vs exact integrated jfetIgs+jfetIgd) holds to sub-nA
      expect(maxIgKclErr).toBeLessThan(1e-9);
      // Drain KCL (quadratic Id(vgs) evaluated on linearly interpolated grid vs Rd) within < 0.2% of ~3 mA
      expect(maxIdKclErr).toBeLessThan(5e-6);
    });

    it('keeps UIC t=0 nonlinear-cap current consistent with init OP KCL for diode & JFET', () => {
      const net = [
        '* UIC t=0 nonlinear cap KCL consistency (diode + JFET)',
        'V1 in 0 5',
        'R1 in a 1k',
        'D1 a 0 DM',
        'C1 a 0 10n IC=0.6',
        'Vdd vdd 0 5',
        'Rg a g 1k',
        'Rd vdd d 1k',
        'J1 d g 0 JM',
        '.model DM D(IS=1e-14 N=1 CJO=20p VJ=0.7 M=0.5)',
        '.model JM NJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=5p CGD=3p PB=0.8 FC=0.5)',
        '.end',
      ].join('\n');
      const tr = runNativeAnalysis(net, '.tran 2n 100n UIC');
      const plot = tr.raw.plots[0]!;
      const getR = (name: string) =>
        (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === name)] as { kind: 'real'; data: Float64Array }).data;
      const ir1 = getR('i(r1)');
      const irg = getR('i(rg)');
      const id1 = getR('i(d1)');
      const ic1 = getR('i(c1)');
      const ig1 = getR('ig(j1)');
      // At t=0 under UIC, linear C1 is clamped to IC=0.6V while D1 & J1 nonlinear cap currents are 0
      expect(Math.abs(ir1[0]! - id1[0]! - ic1[0]! - irg[0]!)).toBeLessThan(1e-11);
      expect(Math.abs(irg[0]! - ig1[0]!)).toBeLessThan(1e-11);
      // For t > 0, KCL at both node a and JFET gate node g holds across the charging transient
      let maxNodeAErr = 0;
      let maxGateErr = 0;
      for (let k = 1; k < ir1.length; k++) {
        maxNodeAErr = Math.max(maxNodeAErr, Math.abs(ir1[k]! - id1[k]! - ic1[k]! - irg[k]!));
        maxGateErr = Math.max(maxGateErr, Math.abs(irg[k]! - ig1[k]!));
      }
      expect(maxNodeAErr).toBeLessThan(1e-6);
      expect(maxGateErr).toBeLessThan(1e-8);
    });

    it('supports MESFET (Z) CGS/CGD, named AREA/M scaling, forward-bias fc*pb, and sparse path', () => {
      const net = [
        '* MESFET with CGS/CGD, named AREA=2 M=2, forward-bias pulse',
        '.model ZM NMF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=4p CGD=2p PB=0.8 FC=0.5)',
        'Vdd vdd 0 5',
        'Vin in 0 DC 0.6 AC 1 PULSE(-0.5 0.65 20n 10n 10n 80n 200n)',
        'Rg in g 1k',
        'Rd vdd d 500',
        'Z1 d g 0 ZM AREA=2 M=2',
        '.end',
      ].join('\n');
      // Compare dense vs forced sparse (denseFastThreshold: 0)
      const denseAc = runNativeAnalysis(net, '.ac dec 10 1k 100Meg');
      const sparseAc = runNativeAnalysis(net, '.ac dec 10 1k 100Meg', { denseFastThreshold: 0 });
      const dBw = (denseAc.metrics.plots[0]!.variables['v(d)'] as { bw3dB?: number }).bw3dB!;
      const sBw = (sparseAc.metrics.plots[0]!.variables['v(d)'] as { bw3dB?: number }).bw3dB!;
      expect(dBw).toBeGreaterThan(1e5);
      expect(Math.abs(dBw - sBw) / dBw).toBeLessThan(1e-6);

      // Verify AREA=2 * M=2 = 4x scaling vs unit-area device
      const unitNet = net.replace('Z1 d g 0 ZM AREA=2 M=2', 'Z1 d g 0 ZM');
      const unitAc = runNativeAnalysis(unitNet, '.ac dec 10 1k 100Meg');
      const unitBw = (unitAc.metrics.plots[0]!.variables['v(d)'] as { bw3dB?: number }).bw3dB!;
      // 4x capacitance + 4x gm -> clearly lower bandwidth than 1x
      expect(dBw).toBeLessThan(unitBw * 0.5);

      // Forward-bias transient (Vgs crosses fc*pb = 0.4 V up to ~0.65 V) in both dense adaptive and sparse-fast adaptive (jfetSlots + KLU reuse)
      const denseTr = runNativeAnalysis(net, '.tran 0.5n 180n');
      const sparseTr = runNativeAnalysis(net, '.tran 0.5n 180n', { denseFastThreshold: 0 });
      const dVd = denseTr.metrics.plots[0]!.variables['v(d)'] as { final: number; min: number; max: number };
      const sVd = sparseTr.metrics.plots[0]!.variables['v(d)'] as { final: number; min: number; max: number };
      expect(Math.abs(dVd.final - sVd.final)).toBeLessThan(1e-8);
      expect(Math.abs(dVd.min - sVd.min)).toBeLessThan(1e-8);
      expect(Math.abs(dVd.max - sVd.max)).toBeLessThan(1e-8);
    });

    it('reuses sparse AC fast pattern (KLU symbolic reuse) for nonlinear D/Q/M/J AC sweeps', () => {
      const net = [
        '* Nonlinear AC sweep with D + Q + M + J small-signal caps',
        '.model DM D(IS=1e-14 N=1 CJO=10p VJ=0.7 M=0.5 TT=5n)',
        '.model QM NPN(IS=1e-15 BF=100 CJE=5p CJC=2p TF=0.5n)',
        '.model MM NMOS(LEVEL=1 VTO=1 KP=2m LAMBDA=0.01 CBD=1p CBS=1p CGSO=1p CGDO=1p)',
        '.model JM NJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=4p CGD=2p PB=0.8 FC=0.5)',
        'Vdd vdd 0 10',
        'Vin in 0 DC 1.5 AC 1',
        'R1 in b 10k',
        'Rc vdd c 2k',
        'Re e 0 500',
        'Q1 c b e QM',
        'D1 c dnode DM',
        'Rd1 dnode 0 10k',
        'R2 c g 10k',
        'Rdm vdd dm 1k',
        'M1 dm g 0 0 MM W=10u L=1u',
        'R3 dm jg 10k',
        'Rdj vdd jd 1k',
        'J1 jd jg 0 JM',
        '.end',
      ].join('\n');
      const dense = runNativeAnalysis(net, '.ac dec 10 100 100Meg');
      const sparse = runNativeAnalysis(net, '.ac dec 10 100 100Meg', { denseFastThreshold: 0 });
      for (const node of ['v(c)', 'v(dm)', 'v(jd)']) {
        const dM = dense.metrics.plots[0]!.variables[node] as { gainLowDb?: number; bw3dB?: number };
        const sM = sparse.metrics.plots[0]!.variables[node] as { gainLowDb?: number; bw3dB?: number };
        expect(Math.abs((dM.gainLowDb ?? 0) - (sM.gainLowDb ?? 0))).toBeLessThan(1e-9);
        if (dM.bw3dB && sM.bw3dB) {
          expect(Math.abs(dM.bw3dB - sM.bw3dB) / dM.bw3dB).toBeLessThan(1e-9);
        }
      }
    });

    it('resolves deferred .temp {expr} with .param and nested diamond .lib dependencies', () => {
      // 1. Deferred .temp {t_amb} referencing a later .param and feeding into downstream .param & resistor TC1
      const net = [
        '* Deferred .temp {expr}',
        '.temp {t_base + 50}',
        '.param t_base = 27',
        '.param t_copy = {TEMP}',
        'V1 in 0 10',
        'R1 in out 1k TC1=0.002',
        'R2 out 0 1k',
        'B1 tmon 0 V={t_copy}',
        '.end',
      ].join('\n');
      const op = runNativeAnalysis(net, '.op');
      const vTmon = (op.metrics.plots[0]!.variables['v(tmon)'] as { final: number }).final;
      const vOut = (op.metrics.plots[0]!.variables['v(out)'] as { final: number }).final;
      expect(vTmon).toBeCloseTo(77, 6);
      // At 77 C (dT = +50 C), R1 = 1k * (1 + 0.002*50) = 1.1k -> v(out) = 10 * 1 / 2.1
      expect(vOut).toBeCloseTo(10 / 2.1, 5);

      // 2. Diamond nested .lib: libA and libB both .lib common.lib with disjoint models
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'spicehappy-diamond-lib-'));
      try {
        writeFileSync(
          path.join(tmp, 'common.lib'),
          [
            '.model D_ONLY_A D(IS=1e-14 N=1)',
            '.model D_ONLY_B D(IS=2e-14 N=1.1)',
          ].join('\n'),
        );
        writeFileSync(
          path.join(tmp, 'libA.lib'),
          [
            '.subckt STAGE_A in out',
            '.lib common.lib',
            'D1 in out D_ONLY_A',
            '.ends STAGE_A',
          ].join('\n'),
        );
        writeFileSync(
          path.join(tmp, 'libB.lib'),
          [
            '.subckt STAGE_B in out',
            '.lib common.lib',
            'D2 in out D_ONLY_B',
            '.ends STAGE_B',
          ].join('\n'),
        );
        const top = [
          '* Diamond nested .lib test',
          '.lib libA.lib',
          '.lib libB.lib',
          'V1 in 0 5',
          'R1 in a 1k',
          'XA a 0 STAGE_A',
          'R2 in b 1k',
          'XB b 0 STAGE_B',
          '.end',
        ].join('\n');
        const opLib = runNativeAnalysis(top, '.op', { baseDir: tmp });
        const va = (opLib.metrics.plots[0]!.variables['v(a)'] as { final: number }).final;
        const vb = (opLib.metrics.plots[0]!.variables['v(b)'] as { final: number }).final;
        expect(va).toBeGreaterThan(0.5);
        expect(vb).toBeGreaterThan(va);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('converges cleanly on hard JFET gate forward-bias overdrive via pnjlim (DC & TRAN)', () => {
      const net = [
        '* Hard forward-bias JFET gate overdrive (20 V through 100 Ohm)',
        '.model JOVR NJF(VTO=-2 BETA=1m LAMBDA=0.01 IS=1e-14 CGS=5p CGD=3p PB=0.8 FC=0.5)',
        'Vdd vdd 0 10',
        'Vin in 0 DC 20 PULSE(-5 20 10n 5n 5n 40n 100n)',
        'Rg in g 100',
        'Rd vdd d 1k',
        'J1 d g 0 JOVR',
        '.end',
      ].join('\n');
      const op = runNativeAnalysis(net, '.op');
      const vg = (op.metrics.plots[0]!.variables['v(g)'] as { final: number }).final;
      const irg = (op.metrics.plots[0]!.variables['i(rg)'] as { final: number }).final;
      const ig = (op.metrics.plots[0]!.variables['ig(j1)'] as { final: number }).final;
      expect(vg).toBeGreaterThan(0.6);
      expect(vg).toBeLessThan(1.0);
      expect(Math.abs(irg - ig)).toBeLessThan(1e-9);

      const tr = runNativeAnalysis(net, '.tran 2n 80n');
      const vgMax = (tr.metrics.plots[0]!.variables['v(g)'] as { max: number }).max;
      expect(vgMax).toBeGreaterThan(0.6);
      expect(vgMax).toBeLessThan(1.1);
    });

    it('fixes P1/P2 audit findings: subckt-scoped diamond .lib, multi/unbraced .temp, and J/Z non-positive AREA/M', () => {
      // P1 #1a & #1b: Sibling .subckt blocks sharing the SAME .lib model (both >20 models and 1 model with identical instance name D1)
      for (const bigLib of [false, true]) {
        const tmp = mkdtempSync(path.join(os.tmpdir(), 'spicehappy-subckt-lib-'));
        try {
          const models = ['.model D_SHARED D(IS=1e-14 N=1)'];
          if (bigLib) {
            for (let k = 0; k < 25; k++) models.push(`.model D_PAD_${k} D(IS=1e-15 N=1.2)`);
          }
          writeFileSync(path.join(tmp, 'common.lib'), models.join('\n'));
          writeFileSync(
            path.join(tmp, 'libA.lib'),
            ['.subckt STAGE_A in out', '.lib common.lib', 'D1 in out D_SHARED', '.ends STAGE_A'].join('\n'),
          );
          writeFileSync(
            path.join(tmp, 'libB.lib'),
            ['.subckt STAGE_B in out', '.lib common.lib', 'D1 in out D_SHARED', '.ends STAGE_B'].join('\n'),
          );
          const top = [
            '* Subckt-scoped diamond .lib',
            '.lib libA.lib $ inline comment',
            '.lib libB.lib',
            'V1 in 0 5',
            'R1 in a 1k',
            'XA a 0 STAGE_A',
            'R2 in b 1k',
            'XB b 0 STAGE_B',
            '.end',
          ].join('\n');
          const op = runNativeAnalysis(top, '.op', { baseDir: tmp });
          const va = (op.metrics.plots[0]!.variables['v(a)'] as { final: number }).final;
          const vb = (op.metrics.plots[0]!.variables['v(b)'] as { final: number }).final;
          expect(va).toBeGreaterThan(0.5);
          expect(Math.abs(va - vb)).toBeLessThan(1e-9);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }

      // P1 #2: Multiple .temp directives (.temp 25 then .temp {t_base + 50}) -> latest wins for both TEMP param and physical temp
      const multiTempNet = [
        '* Multiple .temp directives',
        '.temp 25',
        '.temp {t_base + 50}',
        '.param t_base = 27',
        '.param t_copy = {TEMP}',
        'V1 in 0 10',
        'R1 in out 1k TC1=0.002',
        'R2 out 0 1k',
        'B1 tmon 0 V={t_copy}',
        '.end',
      ].join('\n');
      const opMulti = runNativeAnalysis(multiTempNet, '.op');
      expect((opMulti.metrics.plots[0]!.variables['v(tmon)'] as { final: number }).final).toBeCloseTo(77, 6);
      expect((opMulti.metrics.plots[0]!.variables['v(out)'] as { final: number }).final).toBeCloseTo(10 / 2.1, 5);

      // P1 #2b: Circular .temp {t_base + 50} <-> .param t_base = {TEMP} fails closed
      const circTempNet = [
        '* Circular .temp',
        '.temp {t_base + 50}',
        '.param t_base = {TEMP}',
        'V1 in 0 1',
        'R1 in 0 1k',
        '.end',
      ].join('\n');
      expect(() => runNativeAnalysis(circTempNet, '.op')).toThrow(/circular/i);

      // P1 #3: Unbraced .temp t_base and .options temp=t_base
      for (const tempLine of ['.temp t_base', '.options gmin=1e-12 temp=t_base']) {
        const unbracedNet = [
          '* Unbraced temp param',
          tempLine,
          '.param t_base = 77',
          '.param t_copy = {TEMP}',
          'V1 in 0 10',
          'R1 in out 1k TC1=0.002',
          'R2 out 0 1k',
          'B1 tmon 0 V={t_copy}',
          '.end',
        ].join('\n');
        const opU = runNativeAnalysis(unbracedNet, '.op');
        expect((opU.metrics.plots[0]!.variables['v(tmon)'] as { final: number }).final).toBeCloseTo(77, 6);
        expect((opU.metrics.plots[0]!.variables['v(out)'] as { final: number }).final).toBeCloseTo(10 / 2.1, 5);
      }

      // P2 #2: J/Z non-positive AREA/M or ambiguous positional+named AREA fails closed
      const baseJ = '.model JM NJF(VTO=-2 BETA=1m)\nVdd d 0 5\n';
      expect(() => runNativeAnalysis(`${baseJ}J1 d 0 0 JM AREA=-2\n.end`, '.op')).toThrow(/AREA must be > 0/i);
      expect(() => runNativeAnalysis(`${baseJ}J1 d 0 0 JM M=0\n.end`, '.op')).toThrow(/M must be > 0/i);
      expect(() => runNativeAnalysis(`${baseJ}J1 d 0 0 JM -1\n.end`, '.op')).toThrow(/positional area must be > 0/i);
      expect(() => runNativeAnalysis(`${baseJ}J1 d 0 0 JM 2 AREA=3\n.end`, '.op')).toThrow(/cannot specify both/i);
    });

    it('supports JFET/MESFET RD/RS parasitic resistance (1/AREA*M scaled) and SPICE3f5 CGS/CGD/PB temp scaling', () => {
      // 1. RD/RS parasitic resistance matches explicit external series resistors (scaled by 1/(AREA*M))
      const internalNet = [
        '* JFET with internal RD/RS and AREA=2 M=2 (effective RD=25, RS=12.5)',
        '.model JPAR NJF(VTO=-2 BETA=1m LAMBDA=0.01 RD=100 RS=50 CGS=5p CGD=3p PB=0.8 FC=0.5)',
        'Vdd vdd 0 10',
        'Vin in 0 DC -0.3 AC 1',
        'Rg in g 1k',
        'Rd vdd d 500',
        'J1 d g 0 JPAR AREA=2 M=2',
        '.end',
      ].join('\n');
      const explicitNet = [
        '* Equivalent JFET with explicit external RD=25, RS=12.5',
        '.model JIDEAL NJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=5p CGD=3p PB=0.8 FC=0.5)',
        'Vdd vdd 0 10',
        'Vin in 0 DC -0.3 AC 1',
        'Rg in g 1k',
        'Rd vdd d 500',
        'Rdp d di 25',
        'Rsp si 0 12.5',
        'J1 di g si JIDEAL AREA=2 M=2',
        '.end',
      ].join('\n');
      const opInt = runNativeAnalysis(internalNet, '.op');
      const opExp = runNativeAnalysis(explicitNet, '.op');
      expect((opInt.metrics.plots[0]!.variables['v(d)'] as { final: number }).final)
        .toBeCloseTo((opExp.metrics.plots[0]!.variables['v(d)'] as { final: number }).final, 9);
      expect((opInt.metrics.plots[0]!.variables['id(j1)'] as { final: number }).final)
        .toBeCloseTo((opExp.metrics.plots[0]!.variables['id(j1)'] as { final: number }).final, 9);
      const acInt = runNativeAnalysis(internalNet, '.ac dec 10 1k 100Meg');
      const acExp = runNativeAnalysis(explicitNet, '.ac dec 10 1k 100Meg');
      const bwInt = (acInt.metrics.plots[0]!.variables['v(d)'] as { bw3dB?: number }).bw3dB!;
      const bwExp = (acExp.metrics.plots[0]!.variables['v(d)'] as { bw3dB?: number }).bw3dB!;
      expect(Math.abs(bwInt - bwExp) / bwExp).toBeLessThan(1e-6);

      // 2. SPICE3f5 CGS/CGD/PB temperature scaling at 77 C vs 27 C (Cgs/Cgd increase & PB decreases -> lower f_3dB)
      const capTempBase = [
        '.model JCAP NJF(VTO=-2 BETA=1m LAMBDA=0.01 CGS=10p CGD=5p PB=1.0 FC=0.5)',
        'Vdd vdd 0 10',
        'Vin in 0 DC -0.5 AC 1',
        'Rg in g 10k',
        'Rd vdd d 1k',
        'J1 d g 0 JCAP',
        '.end',
      ].join('\n');
      const ac27 = runNativeAnalysis(`.temp 27\n${capTempBase}`, '.ac dec 20 1k 100Meg');
      const ac77 = runNativeAnalysis(`.temp 77\n${capTempBase}`, '.ac dec 20 1k 100Meg');
      const bw27 = (ac27.metrics.plots[0]!.variables['v(d)'] as { bw3dB?: number }).bw3dB!;
      const bw77 = (ac77.metrics.plots[0]!.variables['v(d)'] as { bw3dB?: number }).bw3dB!;
      // At 77 C, PB drops (~0.953 V) and CGS/CGD increase (~3.4%), reducing 3 dB bandwidth by ~1.8% under reverse bias
      expect(bw77).toBeLessThan(bw27 * 0.99);
      expect(bw77).toBeGreaterThan(bw27 * 0.95);
    });

    it('fixes P1/P2 audit findings: high-temp JFET vcrit, multi-hop .temp cycle, nested big .lib, multi-temp .options, RD/RS TRAN KCL, TNOM/AREA guards', () => {
      // P1 #1: High-temp + large IS JFET (IS=1e-8 at 200 C -> isat*sqrt(2) > vt) converges without NaN via diodeVcrit
      const hotJfetNet = [
        '* High-temp large-IS JFET gate forward-bias',
        '.temp 200',
        '.model JHOT NJF(VTO=-2 BETA=1m LAMBDA=0.01 IS=1e-8)',
        'Vdd vdd 0 10',
        'Vin in 0 5',
        'Rg in g 100',
        'Rd vdd d 1k',
        'J1 d g 0 JHOT',
        '.end',
      ].join('\n');
      const hotOp = runNativeAnalysis(hotJfetNet, '.op');
      const hotVg = (hotOp.metrics.plots[0]!.variables['v(g)'] as { final: number }).final;
      expect(Number.isFinite(hotVg)).toBe(true);
      expect(hotVg).toBeGreaterThan(0);
      expect(hotVg).toBeLessThan(2);

      // P1 #2: 2-hop transitive circular .temp {a + 1} -> .param a={b + 1} -> .param b={TEMP} fails closed
      const multiHopCircNet = [
        '* 2-hop circular .temp',
        '.temp {a + 1}',
        '.param a = {b + 1}',
        '.param b = {TEMP}',
        'V1 in 0 1',
        'R1 in 0 1k',
        '.end',
      ].join('\n');
      expect(() => runNativeAnalysis(multiHopCircNet, '.op')).toThrow(/circular/i);

      // P1 #3: Large >20-model .lib containing nested .lib sub.lib visited twice by libA and libB emits M_B
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'spicehappy-nested-big-lib-'));
      try {
        writeFileSync(
          path.join(tmp, 'sub.lib'),
          [
            '.model D_SUB_A D(IS=1e-14 N=1)',
            '.model D_SUB_B D(IS=3e-14 N=1.15)',
          ].join('\n'),
        );
        const bigLines = ['.lib sub.lib'];
        for (let k = 0; k < 25; k++) bigLines.push(`.model D_BIG_${k} D(IS=1e-15 N=1.2)`);
        writeFileSync(path.join(tmp, 'big.lib'), bigLines.join('\n'));
        writeFileSync(
          path.join(tmp, 'libA.lib'),
          ['.subckt STAGE_A in out', '.lib big.lib', 'D1 in out D_SUB_A', '.ends STAGE_A'].join('\n'),
        );
        writeFileSync(
          path.join(tmp, 'libB.lib'),
          ['.subckt STAGE_B in out', '.lib big.lib', 'D2 in out D_SUB_B', '.ends STAGE_B'].join('\n'),
        );
        const top = [
          '* Nested big .lib diamond test',
          '.lib libA.lib',
          '.lib libB.lib',
          'V1 in 0 5',
          'R1 in a 1k',
          'XA a 0 STAGE_A',
          'R2 in b 1k',
          'XB b 0 STAGE_B',
          '.end',
        ].join('\n');
        const opNested = runNativeAnalysis(top, '.op', { baseDir: tmp });
        const va = (opNested.metrics.plots[0]!.variables['v(a)'] as { final: number }).final;
        const vb = (opNested.metrics.plots[0]!.variables['v(b)'] as { final: number }).final;
        expect(va).toBeGreaterThan(0.5);
        expect(vb).toBeGreaterThan(va);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }

      // P1 #4: Single-line .options temp=25 temp=85 uses last value (85) for both TEMP param and physical temp
      const multiOptTemp = [
        '* Multiple temp= on one .options line',
        '.options temp=25 temp=85',
        '.param t_copy = {TEMP}',
        'V1 in 0 10',
        'R1 in out 1k TC1=0.002',
        'R2 out 0 1k',
        'B1 tmon 0 V={t_copy}',
        '.end',
      ].join('\n');
      const opOpt = runNativeAnalysis(multiOptTemp, '.op');
      expect((opOpt.metrics.plots[0]!.variables['v(tmon)'] as { final: number }).final).toBeCloseTo(85, 6);
      // At 85 C (dT = +58 C from 27 C), R1 = 1k * (1 + 0.002 * 58) = 1.116k
      expect((opOpt.metrics.plots[0]!.variables['v(out)'] as { final: number }).final).toBeCloseTo(10 / 2.116, 5);

      // P1 #5: JFET with internal RD/RS + CGS/CGD in TRAN & AC preserves exact KCL id(j1) == i(rd)
      const rdRsTranNet = [
        '* JFET with internal RD/RS + CGS/CGD transient & AC KCL',
        '.model JPAR2 NJF(VTO=-2 BETA=1m LAMBDA=0.01 RD=50 RS=25 CGS=10p CGD=5p PB=0.8 FC=0.5)',
        'Vdd vdd 0 10',
        'Vin in 0 DC -0.4 AC 1 PULSE(-1.2 -0.2 20n 10n 10n 60n 150n)',
        'Rg in g 2k',
        'Rd vdd d 1k',
        'J1 d g 0 JPAR2',
        '.end',
      ].join('\n');
      const trPar = runNativeAnalysis(rdRsTranNet, '.tran 2n 120n');
      const trPlot = trPar.raw.plots[0]!;
      const getR = (name: string) =>
        (trPlot.series[trPlot.variables.findIndex((v) => v.name.toLowerCase() === name)] as { kind: 'real'; data: Float64Array }).data;
      const idTr = getR('id(j1)');
      const irdTr = getR('i(rd)');
      const isTr = getR('is(j1)');
      const igTr = getR('ig(j1)');
      let maxTrKclErr = 0;
      let maxTrSumErr = 0;
      for (let k = 0; k < idTr.length; k++) {
        maxTrKclErr = Math.max(maxTrKclErr, Math.abs(idTr[k]! - irdTr[k]!));
        maxTrSumErr = Math.max(maxTrSumErr, Math.abs(idTr[k]! + igTr[k]! + isTr[k]!));
      }
      expect(maxTrKclErr).toBeLessThan(1e-11);
      expect(maxTrSumErr).toBeLessThan(1e-9);

      const acPar = runNativeAnalysis(rdRsTranNet, '.ac dec 10 1k 100Meg');
      const acPlot = acPar.raw.plots[0]!;
      const getC = (name: string) =>
        acPlot.series[acPlot.variables.findIndex((v) => v.name.toLowerCase() === name)] as {
          kind: 'complex';
          re: Float64Array;
          im: Float64Array;
        };
      const idAc = getC('id(j1)');
      const irdAc = getC('i(rd)');
      for (let f = 0; f < idAc.re.length; f++) {
        expect(Math.hypot(idAc.re[f]! - irdAc.re[f]!, idAc.im[f]! - irdAc.im[f]!)).toBeLessThan(1e-11);
      }

      // P2 #3: .model TNOM <= -273.15 fails closed; underflowing AREA*M fails closed
      expect(() =>
        runNativeAnalysis('.model JBAD NJF(VTO=-2 BETA=1m TNOM=-300)\nVdd d 0 5\nJ1 d 0 0 JBAD\n.end', '.op'),
      ).toThrow(/invalid TNOM.*-273\.15/i);
      expect(() =>
        runNativeAnalysis('.model JOK NJF(VTO=-2 BETA=1m RD=10)\nVdd d 0 5\nJ1 d 0 0 JOK AREA=1e-200 M=1e-200\n.end', '.op'),
      ).toThrow(/area\*M/i);
    });

    it('fixes GPT audit P0/P1/P2: vcrit=0 JFET KCL, .temp self-ref, nested-only .lib diamond, RD/RS collision, implicit PJF/PMF, negative RD/RS', () => {
      // GPT P0 #1: High-temp large-IS JFET (vcrit === 0) must NOT falsely converge with KCL violation
      const p0Net = [
        '* JFET vcrit=0 exact KCL verification',
        '.temp 200',
        '.model NJ NJF(IS=1e-8)',
        'Vg g 0 0.1',
        'J1 0 g 0 NJ',
        '.end',
      ].join('\n');
      for (const threshold of [64, 0]) {
        const op = runNativeAnalysis(p0Net, '.op', { denseFastThreshold: threshold });
        const iVg = (op.metrics.plots[0]!.variables['i(vg)'] as { final: number }).final;
        const ig = (op.metrics.plots[0]!.variables['ig(j1)'] as { final: number }).final;
        expect(Math.abs(iVg + ig)).toBeLessThan(1e-9);
        expect(ig).toBeGreaterThan(5.0);

        const dc = runNativeAnalysis(p0Net, '.dc Vg 50m 100m 50m', { denseFastThreshold: threshold });
        const dcPlot = dc.raw.plots[0]!;
        const dcIvg = (dcPlot.series[dcPlot.variables.findIndex((v) => v.name === 'i(vg)')] as { kind: 'real'; data: Float64Array }).data;
        const dcIg = (dcPlot.series[dcPlot.variables.findIndex((v) => v.name === 'ig(j1)')] as { kind: 'real'; data: Float64Array }).data;
        expect(Math.abs(dcIvg[0]! + dcIg[0]!)).toBeLessThan(1e-9);
        expect(Math.abs(dcIvg[1]! + dcIg[1]!)).toBeLessThan(1e-9);
        expect(Math.abs(dcIg[1]! - ig)).toBeLessThan(1e-9);
      }

      // GPT P1 #2: Direct .temp {TEMP+10} and .options temp={TEMP+10} self-reference fails closed
      expect(() => runNativeAnalysis('.temp {TEMP+10}\nV1 a 0 1\nR1 a 0 1k\n.end', '.op')).toThrow(/circular/i);
      expect(() => runNativeAnalysis('.options temp={TEMP+10}\nV1 a 0 1\nR1 a 0 1k\n.end', '.op')).toThrow(/circular/i);

      // GPT P2 #2: .step param TEMP list 25 75 with .temp {base+10} and .param base={TEMP} succeeds (override wins)
      const stepTempNet = [
        '* .step param TEMP overrides .temp',
        '.step param TEMP list 25 75',
        '.temp {base + 10}',
        '.param base = {TEMP}',
        'V1 in 0 10',
        'R1 in out 1k TC1=0.002',
        'R2 out 0 1k',
        '.end',
      ].join('\n');
      const stepRes = runNativeAnalysis(stepTempNet, '.op');
      expect(stepRes.raw.plots.length).toBe(2);

      // GPT P1 #3: Wrapper common.lib containing ONLY .lib models.lib (>20 models) visited twice in same scope
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'spicehappy-wrapper-lib-'));
      try {
        const leafModels = [
          '.model D_LEAF_A D(IS=1e-14 N=1)',
          '.model D_LEAF_B D(IS=4e-14 N=1.2)',
        ];
        for (let k = 0; k < 25; k++) leafModels.push(`.model D_PAD_${k} D(IS=1e-15 N=1.1)`);
        writeFileSync(path.join(tmp, 'models.lib'), leafModels.join('\n'));
        writeFileSync(path.join(tmp, 'common.lib'), '.lib models.lib\n');
        writeFileSync(path.join(tmp, 'a.lib'), '.lib common.lib\nD1 a 0 D_LEAF_A\n');
        writeFileSync(path.join(tmp, 'b.lib'), '.lib common.lib\nD2 b 0 D_LEAF_B\n');
        const top = [
          '* Wrapper-only diamond .lib',
          '.lib a.lib',
          '.lib b.lib',
          'V1 in 0 5',
          'R1 in a 1k',
          'R2 in b 1k',
          '.end',
        ].join('\n');
        const opWrap = runNativeAnalysis(top, '.op', { baseDir: tmp });
        const va = (opWrap.metrics.plots[0]!.variables['v(a)'] as { final: number }).final;
        const vb = (opWrap.metrics.plots[0]!.variables['v(b)'] as { final: number }).final;
        expect(va).toBeGreaterThan(0.5);
        expect(vb).toBeGreaterThan(va);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }

      // GPT P1 #4: User node __j_j1_di and user resistor R__J_RD_J1 do NOT collide with J1's RD parasitic
      const collideNet = [
        '* User node & resistor name collision with JFET RD',
        '.model JM NJF(VTO=-2 BETA=1m RD=50)',
        'Vdd vdd 0 10',
        'R__J_RD_J1 vdd __j_j1_di 1k',
        'Rload __j_j1_di 0 1k',
        'Rd vdd d 1k',
        'J1 d 0 0 JM',
        '.end',
      ].join('\n');
      const opCol = runNativeAnalysis(collideNet, '.op');
      // User divider vdd -> R__J_RD_J1 (1k) -> __j_j1_di -> Rload (1k) -> 0 must remain exactly 5.0 V
      expect((opCol.metrics.plots[0]!.variables['v(__j_j1_di)'] as { final: number }).final).toBeCloseTo(5.0, 9);
      const idCol = (opCol.metrics.plots[0]!.variables['id(j1)'] as { final: number }).final;
      const irdCol = (opCol.metrics.plots[0]!.variables['i(rd)'] as { final: number }).final;
      expect(Math.abs(idCol - irdCol)).toBeLessThan(1e-11);

      // GPT P1 #5: Implicit PJF / PMF model names use P-channel polarity
      const pjfImpNet = [
        '* Implicit PJF polarity',
        'Vss vss 0 -10',
        'Rd vss d 1k',
        'J1 d 0 0 PJF',
        '.end',
      ].join('\n');
      const opPjf = runNativeAnalysis(pjfImpNet, '.op');
      // P-channel JFET conducts current out of drain into negative Vss -> v(d) > -10 V (around -9.6 V)
      const vdPjf = (opPjf.metrics.plots[0]!.variables['v(d)'] as { final: number }).final;
      expect(vdPjf).toBeGreaterThan(-9.9);
      expect(vdPjf).toBeLessThan(-5.0);

      // GPT P2 #3: Negative RD/RS and resistor instance TNOM <= -273.15 fail closed
      expect(() =>
        runNativeAnalysis('.model JNEG NJF(VTO=-2 BETA=1m RD=-10)\nVdd d 0 5\nJ1 d 0 0 JNEG\n.end', '.op'),
      ).toThrow(/RD must be >= 0/i);
      expect(() =>
        runNativeAnalysis('V1 a 0 5\nR1 a 0 1k TC1=0.001 TNOM=-300\n.end', '.op'),
      ).toThrow(/invalid TNOM/i);
    });

    it('supports 1D .dc TEMP and 2D nested .dc sweeps (source×source, source×TEMP, TEMP×source)', () => {
      // 1. 1D .dc TEMP matches individual .temp .op runs for resistor TC1, diode, JFET, and behavioral TEMP
      const tempNet = [
        '* 1D .dc TEMP test',
        '.model DM D(IS=1e-14 N=1 EG=1.11 XTI=3)',
        '.model JM NJF(VTO=-2 BETA=1m LAMBDA=0.01 VTOTC=-2m BETATCE=-0.5)',
        'Vdd vdd 0 10',
        'Vgs g 0 -0.5',
        'Rd vdd d 1k TC1=0.002',
        'J1 d g 0 JM',
        'R1 vdd a 2k TC1=0.003',
        'D1 a 0 DM',
        'Bt tmon 0 V={TEMP}',
        '.end',
      ].join('\n');
      const dcTemp = runNativeAnalysis(tempNet, '.dc TEMP -25 125 50');
      const plotT = dcTemp.raw.plots[0]!;
      expect(plotT.variables[0]!.name).toBe('temp-sweep');
      expect(plotT.nPoints).toBe(4); // -25, 25, 75, 125
      const getSeries = (plot: typeof plotT, name: string) =>
        (plot.series[plot.variables.findIndex((v) => v.name === name)] as { kind: 'real'; data: Float64Array }).data;
      const vdArr = getSeries(plotT, 'v(d)');
      const vaArr = getSeries(plotT, 'v(a)');
      const tmonArr = getSeries(plotT, 'v(tmon)');
      const idArr = getSeries(plotT, 'id(j1)');
      const irdArr = getSeries(plotT, 'i(rd)');
      for (const [idx, T] of ([-25, 25, 75, 125] as const).entries()) {
        const opT = runNativeAnalysis(`.temp ${T}\n${tempNet}`, '.op');
        expect(tmonArr[idx]!).toBeCloseTo(T, 9);
        expect(vdArr[idx]!).toBeCloseTo((opT.metrics.plots[0]!.variables['v(d)'] as { final: number }).final, 9);
        expect(vaArr[idx]!).toBeCloseTo((opT.metrics.plots[0]!.variables['v(a)'] as { final: number }).final, 9);
        expect(idArr[idx]!).toBeCloseTo(irdArr[idx]!, 9);
      }

      // 2. 2D nested .dc Vdd 2 6 2 Vgs -1 0 0.5 (inner=Vdd 3 pts, outer=Vgs 3 pts -> 9 pts)
      const dc2d = runNativeAnalysis(tempNet, '.dc Vdd 2 6 2 Vgs -1 0 0.5');
      const plot2d = dc2d.raw.plots[0]!;
      expect(plot2d.nPoints).toBe(9);
      const ax2d = (plot2d.series[0] as { kind: 'real'; data: Float64Array }).data;
      expect(Array.from(ax2d)).toEqual([2, 4, 6, 2, 4, 6, 2, 4, 6]);
      const vd2d = getSeries(plot2d, 'v(d)');
      // Spot-check outer j=2 (Vgs=0), inner i=2 (Vdd=6) -> index 2*3+2 = 8
      const opSpot = runNativeAnalysis(
        tempNet.replace('Vdd vdd 0 10', 'Vdd vdd 0 6').replace('Vgs g 0 -0.5', 'Vgs g 0 0'),
        '.op',
      );
      expect(vd2d[8]!).toBeCloseTo((opSpot.metrics.plots[0]!.variables['v(d)'] as { final: number }).final, 9);

      // 3. 2D mixed sweeps: source × TEMP and TEMP × source
      const dcSrcTemp = runNativeAnalysis(tempNet, '.dc Vdd 4 8 4 TEMP 25 75 50');
      const dcTempSrc = runNativeAnalysis(tempNet, '.dc TEMP 25 75 50 Vdd 4 8 4');
      expect(dcSrcTemp.raw.plots[0]!.nPoints).toBe(4);
      expect(dcTempSrc.raw.plots[0]!.nPoints).toBe(4);
      const vdST = getSeries(dcSrcTemp.raw.plots[0]!, 'v(d)'); // (Vdd=4,T=25), (8,25), (4,75), (8,75)
      const vdTS = getSeries(dcTempSrc.raw.plots[0]!, 'v(d)'); // (T=25,Vdd=4), (75,4), (25,8), (75,8)
      expect(vdST[0]!).toBeCloseTo(vdTS[0]!, 9); // (4, 25)
      expect(vdST[1]!).toBeCloseTo(vdTS[2]!, 9); // (8, 25)
      expect(vdST[2]!).toBeCloseTo(vdTS[1]!, 9); // (4, 75)
      expect(vdST[3]!).toBeCloseTo(vdTS[3]!, 9); // (8, 75)
    });

    it('preserves exact JFET terminal KCL for forward-biased RD+RS JFET in adaptive TRAN (GPT P1 #1)', () => {
      const net = [
        '* Forward-biased JFET with RD+RS in adaptive TRAN (>=400 steps)',
        '.model JM NJF(VTO=-2 BETA=1m LAMBDA=0.01 RD=50 RS=50 IS=1e-14 CGS=2p CGD=1p)',
        'Vdd vdd 0 5',
        'Rd vdd d 500',
        'Vg in 0 PULSE(-1 3.5 100n 200n 200n 300n 1u)',
        'Rg in g 200',
        'J1 d g s JM',
        'Rs s 0 200',
        '.end',
      ].join('\n');
      const tr = runNativeAnalysis(net, '.tran 2n 1u');
      const plot = tr.raw.plots[0]!;
      const getR = (name: string) =>
        (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === name)] as { kind: 'real'; data: Float64Array }).data;
      const id = getR('id(j1)');
      const ig = getR('ig(j1)');
      const is = getR('is(j1)');
      const irg = getR('i(rg)');
      let maxIg = 0;
      let maxKcl = 0;
      let maxGateErr = 0;
      for (let k = 0; k < id.length; k++) {
        maxIg = Math.max(maxIg, Math.abs(ig[k]!));
        maxKcl = Math.max(maxKcl, Math.abs(id[k]! + ig[k]! + is[k]!));
        maxGateErr = Math.max(maxGateErr, Math.abs(ig[k]! - irg[k]!));
      }
      expect(maxIg).toBeGreaterThan(1e-3); // Gate junction is strongly forward-biased (> 1 mA)
      expect(maxKcl).toBeLessThan(1e-12); // Exact KCL at every interpolated output point
      expect(maxGateErr).toBeLessThan(1e-6); // Matches series gate resistor current without chord error
    });

    it('honors .nodeset on the first point of dense .dc sweeps (GPT P2 #1)', () => {
      const baseLatch = [
        '* Cross-coupled BJT latch with two stable states',
        '.model QN NPN(IS=1e-14 BF=100)',
        'Vcc vcc 0 5',
        'Rc1 vcc c1 1k',
        'Rc2 vcc c2 1k',
        'Rb1 c1 b2 10k',
        'Rb2 c2 b1 10k',
        'Q1 c1 b1 0 QN',
        'Q2 c2 b2 0 QN',
        '.end',
      ].join('\n');
      const netA = `.nodeset v(c1)=5 v(c2)=0.2 v(b1)=0 v(b2)=0.8\n${baseLatch}`;
      const netB = `.nodeset v(c1)=0.2 v(c2)=5 v(b1)=0.8 v(b2)=0\n${baseLatch}`;
      const dcA = runNativeAnalysis(netA, '.dc Vcc 5 5.5 0.5').raw.plots[0]!;
      const dcB = runNativeAnalysis(netB, '.dc Vcc 5 5.5 0.5').raw.plots[0]!;
      const c1A = (dcA.series[dcA.variables.findIndex((v) => v.name === 'v(c1)')] as { kind: 'real'; data: Float64Array }).data[0]!;
      const c2A = (dcA.series[dcA.variables.findIndex((v) => v.name === 'v(c2)')] as { kind: 'real'; data: Float64Array }).data[0]!;
      const c1B = (dcB.series[dcB.variables.findIndex((v) => v.name === 'v(c1)')] as { kind: 'real'; data: Float64Array }).data[0]!;
      const c2B = (dcB.series[dcB.variables.findIndex((v) => v.name === 'v(c2)')] as { kind: 'real'; data: Float64Array }).data[0]!;
      expect(c1A).toBeGreaterThan(4.0);
      expect(c2A).toBeLessThan(0.5);
      expect(c1B).toBeLessThan(0.5);
      expect(c2B).toBeGreaterThan(4.0);
    });

    it('matches analytical & finite-difference derivatives in zero-alloc evalBehavioralDual (Phase 4)', async () => {
      const { compileBehavioralExpr, compileBehavioralTable, evalBehavioralDual } = await import('../src/core/native/behavioral.js');
      const expr = compileBehavioralExpr('IF(V(a) > 0, LIMIT(PWR(V(a), 2) + TANH(V(b) * 0.5) - MIN(V(a), V(b)) / (1 + ABS(V(b))), -10, 10), 0)');
      const vals = new Float64Array([1.7, 0.8]);
      const grad = new Float64Array(2);
      const y0 = evalBehavioralDual(expr, vals, grad);
      const eps = 1e-6;
      for (let i = 0; i < 2; i++) {
        const vp = new Float64Array(vals);
        const vm = new Float64Array(vals);
        vp[i]! += eps;
        vm[i]! -= eps;
        const gTmp = new Float64Array(2);
        const fd = (evalBehavioralDual(expr, vp, gTmp) - evalBehavioralDual(expr, vm, gTmp)) / (2 * eps);
        expect(grad[i]).toBeCloseTo(fd, 5);
      }
      expect(Number.isFinite(y0)).toBe(true);

      const tbl = compileBehavioralTable('V(a) * 2 - V(b)', '(-2,-4) (0,0) (2,6) (5,9)', 'B1 o 0 V=TABLE ...');
      const tGrad = new Float64Array(2);
      const ty = evalBehavioralDual(tbl, new Float64Array([1.2, 1.4]), tGrad); // x = 1.0 in [0,2], slope = 3
      expect(ty).toBeCloseTo(3.0, 9);
      expect(tGrad[0]).toBeCloseTo(6.0, 9);
      expect(tGrad[1]).toBeCloseTo(-3.0, 9);
    });

    it('matches dense vs sparse adaptive TRAN across the N=64/65 threshold boundary (GPT P1 #3)', async () => {
      const { loadNativeBackend } = await import('../src/core/native/backend.js');
      const backend = await loadNativeBackend();
      // Build a 62-stage RC ladder + nonlinear diode clamp (N=63 dense vs forced sparse)
      const lines = [
        '* 64/65 boundary dense vs sparse parity test',
        '.model D1 D(IS=1e-14 N=1 CJO=2p)',
        'Vin n0 0 PULSE(0 3 50n 20n 20n 200n 500n)',
      ];
      for (let i = 0; i < 62; i++) {
        lines.push(`R${i} n${i} n${i + 1} 100`);
        lines.push(`C${i} n${i + 1} 0 10p`);
      }
      lines.push('Dclamp n62 0 D1');
      lines.push('.end');
      const net = lines.join('\n');
      const resDense = runNativeAnalysis(net, '.tran 10n 600n', { denseFastThreshold: 128 });
      const resSparse = runNativeAnalysis(net, '.tran 10n 600n', { ...backend.options, denseFastThreshold: 0 });
      const pD = resDense.raw.plots[0]!;
      const pS = resSparse.raw.plots[0]!;
      const vD = (pD.series[pD.variables.findIndex((v) => v.name === 'v(n62)')] as { kind: 'real'; data: Float64Array }).data;
      const vS = (pS.series[pS.variables.findIndex((v) => v.name === 'v(n62)')] as { kind: 'real'; data: Float64Array }).data;
      expect(vD.length).toBe(vS.length);
      let maxDiff = 0;
      for (let k = 0; k < vD.length; k++) {
        maxDiff = Math.max(maxDiff, Math.abs(vD[k]! - vS[k]!));
      }
      expect(maxDiff).toBeLessThan(1e-4);
    });
  });

  describe('Batch 5: native .tf & .noise (adjoint + thermal/shot/flicker + ngspice parity)', () => {
    it('computes exact .tf transfer_function, input_impedance, and output_impedance for V/I sources and nonlinear BJT', () => {
      // 1) Voltage divider: Vout/Vin = 2/3, Zin = 3k, Zout = 2k || 1k = 666.6667 Ohm
      const divNet = [
        '* Divider TF',
        'Vin in 0 DC 5',
        'R1 in out 1k',
        'R2 out 0 2k',
        '.tf v(out) Vin',
        '.end',
      ].join('\n');
      const divRes = runNativeAnalysis(divNet, '.tf v(out) Vin');
      const divPlot = divRes.raw.plots[0]!;
      expect(divPlot.plotname).toBe('Transfer Function');
      expect(getOpVal(divPlot, 'transfer_function')).toBeCloseTo(2 / 3, 12);
      expect(getOpVal(divPlot, 'input_impedance_at_vin')).toBeCloseTo(3000, 9);
      expect(getOpVal(divPlot, 'output_impedance_at_v(out)')).toBeCloseTo(2000 / 3, 9);

      // 2) Current source input & current output (Norton divider: Iin=1m -> R1=2k || R2=1k -> Vout=0)
      const curNet = [
        '* Current TF',
        'Iin 0 n1 DC 1m',
        'R1 n1 0 2k',
        'R2 n1 n2 1k',
        'Vout n2 0 DC 0',
        '.tf i(Vout) Iin',
        '.end',
      ].join('\n');
      const curRes = runNativeAnalysis(curNet, '.tf i(Vout) Iin');
      const curPlot = curRes.raw.plots[0]!;
      // Current into Vout: I(R2) = Iin * 2k/(2k+1k) = 2/3; MNA branch i(Vout) enters Vout+ so +2/3
      expect(Math.abs(getOpVal(curPlot, 'transfer_function'))).toBeCloseTo(2 / 3, 12);
      expect(getOpVal(curPlot, 'input_impedance_at_iin')).toBeCloseTo(2000 / 3, 9);
      expect(getOpVal(curPlot, 'output_impedance_at_i(vout)')).toBeCloseTo(3000, 9);

      // 3) Nonlinear BJT common-emitter amplifier: verify .tf gain matches finite-difference dV(c)/dVin
      const bjtNet = [
        '* BJT CE TF',
        'Vcc cc 0 DC 12',
        'Rc cc out 2k',
        'Vin in 0 DC 0.72',
        'Rb in b 10k',
        'Q1 out b 0 QN',
        '.model QN NPN(IS=1e-14 BF=100 VAF=80)',
        '.end',
      ].join('\n');
      const tfRes = runNativeAnalysis(bjtNet, '.tf v(out) Vin');
      const tfPlot = tfRes.raw.plots[0]!;
      const gain = getOpVal(tfPlot, 'transfer_function');
      const zin = getOpVal(tfPlot, 'input_impedance_at_vin');
      const zout = getOpVal(tfPlot, 'output_impedance_at_v(out)');
      const opHi = runNativeAnalysis(bjtNet.replace('DC 0.72', 'DC 0.72001'), '.op').raw.plots[0]!;
      const opLo = runNativeAnalysis(bjtNet.replace('DC 0.72', 'DC 0.71999'), '.op').raw.plots[0]!;
      const fdGain = (getOpVal(opHi, 'v(out)') - getOpVal(opLo, 'v(out)')) / 2e-5;
      const fdZin = 2e-5 / (-(getOpVal(opHi, 'i(vin)') - getOpVal(opLo, 'i(vin)')));
      expect(gain).toBeLessThan(-10);
      expect(Math.abs(gain - fdGain) / Math.abs(fdGain)).toBeLessThan(1e-4);
      expect(Math.abs(zin - fdZin) / Math.abs(fdZin)).toBeLessThan(1e-4);
      expect(zout).toBeGreaterThan(1500);
      expect(zout).toBeLessThan(2000);
    });

    it('computes exact RC thermal .noise PSD, kT/C integrated RMS, noiseless exclusion, and dense==sparse parity', async () => {
      const { loadNativeBackend } = await import('../src/core/native/backend.js');
      const backend = await loadNativeBackend();
      const rcNet = [
        '* RC low-pass thermal noise',
        'V1 in 0 DC 0',
        'R1 in out 1k',
        'C1 out 0 1u',
        '.noise v(out) V1 dec 20 1 1meg',
        '.end',
      ].join('\n');
      const denseRes = runNativeAnalysis(rcNet, '.noise v(out) V1 dec 20 1 1meg', { ...backend.options, denseFastThreshold: 128 });
      const sparseRes = runNativeAnalysis(rcNet, '.noise v(out) V1 dec 20 1 1meg', { ...backend.options, denseFastThreshold: 0 });
      expect(denseRes.raw.plots.length).toBe(2);
      expect(denseRes.raw.plots[0]!.plotname).toBe('Noise Spectral Density Curves');
      expect(denseRes.raw.plots[1]!.plotname).toBe('Integrated Noise');

      const freqs = (denseRes.raw.plots[0]!.series[0] as { kind: 'real'; data: Float64Array }).data;
      const onoiseD = (denseRes.raw.plots[0]!.series[1] as { kind: 'real'; data: Float64Array }).data;
      const inoiseD = (denseRes.raw.plots[0]!.series[2] as { kind: 'real'; data: Float64Array }).data;
      const onoiseS = (sparseRes.raw.plots[0]!.series[1] as { kind: 'real'; data: Float64Array }).data;
      const inoiseS = (sparseRes.raw.plots[0]!.series[2] as { kind: 'real'; data: Float64Array }).data;

      const kT = 1.380649e-23 * 300.15;
      const white = Math.sqrt(4 * kT * 1000);
      for (let i = 0; i < freqs.length; i++) {
        const w = 2 * Math.PI * freqs[i]!;
        const expectedOut = white / Math.hypot(1, w * 1000 * 1e-6);
        expect(Math.abs(onoiseD[i]! - expectedOut) / expectedOut).toBeLessThan(1e-12);
        expect(Math.abs(inoiseD[i]! - white) / white).toBeLessThan(1e-12);
        expect(Math.abs(onoiseD[i]! - onoiseS[i]!) / expectedOut).toBeLessThan(1e-12);
        expect(Math.abs(inoiseD[i]! - inoiseS[i]!) / white).toBeLessThan(1e-12);
      }

      // Integrated RMS matches theoretical sqrt(kT/C) within ~0.5% (finite [1 Hz, 1 MHz] band + log trap)
      const ktcRms = Math.sqrt(kT / 1e-6);
      const onoiseTotal = (denseRes.raw.plots[1]!.series[0] as { kind: 'real'; data: Float64Array }).data[0]!;
      expect(Math.abs(onoiseTotal - ktcRms) / ktcRms).toBeLessThan(0.01);

      // Noiseless resistor (bare flag, noiseless=1, and noiseless=0)
      const bareQuietNet = rcNet.replace('R1 in out 1k', 'R1 in out 1k noiseless');
      const bareQuietRes = runNativeAnalysis(bareQuietNet, '.noise v(out) V1 dec 5 10 10k');
      const bqOut = (bareQuietRes.raw.plots[0]!.series[1] as { kind: 'real'; data: Float64Array }).data;
      for (let i = 0; i < bqOut.length; i++) expect(bqOut[i]).toBe(0);

      const quietNet = rcNet.replace('R1 in out 1k', 'R1 in out 1k noiseless=1');
      const quietRes = runNativeAnalysis(quietNet, '.noise v(out) V1 dec 5 10 10k');
      const qOut = (quietRes.raw.plots[0]!.series[1] as { kind: 'real'; data: Float64Array }).data;
      for (let i = 0; i < qOut.length; i++) expect(qOut[i]).toBe(0);

      const noisyZeroNet = rcNet.replace('R1 in out 1k', 'R1 in out 1k noiseless=0');
      const noisyZeroRes = runNativeAnalysis(noisyZeroNet, '.noise v(out) V1 dec 5 10 10k');
      const nzOut = (noisyZeroRes.raw.plots[0]!.series[1] as { kind: 'real'; data: Float64Array }).data;
      expect(nzOut[0]!).toBeGreaterThan(3e-9);
    });

    it('handles .tf/.noise audit edge cases: same-node ports, zero-gain inoise, lin 1, strict parser, .meas warning', () => {
      // Same-node port in .noise V(out,out) must produce 0 noise
      const sameNodeNet = [
        '* same-node port',
        'V1 in 0 DC 0 AC 1',
        'R1 in out 1k',
        '.end',
      ].join('\n');
      const sameNoise = runNativeAnalysis(sameNodeNet, '.noise v(out,out) V1 dec 2 1k 10k');
      const snOut = (sameNoise.raw.plots[0]!.series[1] as { kind: 'real'; data: Float64Array }).data;
      for (let i = 0; i < snOut.length; i++) expect(snOut[i]).toBe(0);

      // Same-node current source in .tf must produce 0 input impedance & 0 transfer function
      const sameCurrNet = [
        '* same-node current source',
        'I1 out out DC 0',
        'R1 out 0 1k',
        '.end',
      ].join('\n');
      const sameTf = runNativeAnalysis(sameCurrNet, '.tf v(out) I1');
      expect((sameTf.raw.plots[0]!.series[0] as { kind: 'real'; data: Float64Array }).data[0]).toBe(0);
      expect((sameTf.raw.plots[0]!.series[2] as { kind: 'real'; data: Float64Array }).data[0]).toBe(0);

      // Isolated noisy output (gain=0, onoise>0) must report Infinity for inoise, not 0
      const isoNet = [
        '* isolated noisy output',
        'V1 in 0 DC 0 AC 1',
        'R1 in 0 1k',
        'R2 out 0 1k',
        '.end',
      ].join('\n');
      const isoNoise = runNativeAnalysis(isoNet, '.noise v(out) V1 lin 1 1k 10k');
      const isoFreqs = (isoNoise.raw.plots[0]!.series[0] as { kind: 'real'; data: Float64Array }).data;
      const isoInoise = (isoNoise.raw.plots[0]!.series[2] as { kind: 'real'; data: Float64Array }).data;
      expect(isoFreqs.length).toBe(1);
      expect(isoFreqs[0]).toBe(1000);
      expect(isoInoise[0]).toBe(Infinity);

      // Strict .noise parser: reject non-integer points and trailing garbage
      expect(() => runNativeAnalysis(sameNodeNet, '.noise v(out) V1 dec 2.9 1k 10k')).toThrow(/positive integer/i);
      expect(() => runNativeAnalysis(sameNodeNet, '.noise v(out) V1 dec 2 1k 10k extra')).toThrow(/\.noise needs/i);

      // .meas on .tf/.noise emits a visible warning instead of silently dropping
      const measNet = [
        '* meas warning on noise',
        'V1 in 0 DC 0 AC 1',
        'R1 in out 1k',
        '.meas ac dummy MAX V(out)',
        '.end',
      ].join('\n');
      const measNoise = runNativeAnalysis(measNet, '.noise v(out) V1 dec 2 1k 10k');
      expect(measNoise.warnings.some((w) => /\.meas ignored/i.test(w))).toBe(true);
    });

    it.skipIf(!ngspiceAvailable)('matches ngspice on RC thermal, BJT shot+flicker, and MOSFET thermal+flicker .noise analyses', async () => {
      const { simulate } = await import('../src/core/sim/execute.js');
      const cases = [
        {
          name: 'RC thermal',
          netlist: [
            '* RC noise parity',
            'V1 in 0 DC 0 AC 1',
            'R1 in out 10k',
            'C1 out 0 10n',
            '.noise v(out) V1 dec 20 10 1meg',
            '.end',
          ].join('\n'),
        },
        {
          name: 'BJT CE shot+flicker',
          netlist: [
            '* BJT CE noise parity',
            'Vcc cc 0 DC 12',
            'Rc cc out 2k',
            'Vin in 0 DC 0.72 AC 1',
            'Rb in b 10k',
            'Q1 out b 0 QN',
            '.model QN NPN(IS=1e-14 BF=100 VAF=80 RB=50 KF=1e-12 AF=1)',
            '.noise v(out) Vin dec 20 10 1meg',
            '.end',
          ].join('\n'),
        },
        {
          name: 'MOSFET CS thermal+flicker',
          netlist: [
            '* MOSFET CS noise parity',
            'Vdd dd 0 DC 5',
            'Rd dd out 2k',
            'Vg g 0 DC 1.8 AC 1',
            'M1 out g 0 0 MN W=20u L=1u',
            '.model MN NMOS(LEVEL=1 VTO=0.7 KP=2e-4 LAMBDA=0.02 TOX=50n KF=1e-24 AF=1)',
            '.noise v(out) Vg dec 20 10 1meg',
            '.end',
          ].join('\n'),
        },
      ];

      for (const tc of cases) {
        const res = await simulate({
          circuit: { kind: 'netlist-text', text: tc.netlist },
          solvers: ['ngspice', 'native'],
        });
        const ngRun = res.runs.find((r) => r.solver === 'ngspice');
        expect(ngRun?.ok, `${tc.name} ngspice run failed: ${ngRun?.error ?? 'missing'}`).toBe(true);
        const natRun = res.runs.find((r) => r.solver === 'native');
        expect(natRun?.ok, `${tc.name} native run failed: ${natRun?.error ?? 'missing'}`).toBe(true);
        const cmp = compareSolverMetrics('ngspice', 'native', ngRun!.metrics!, natRun!.metrics!, DEFAULT_TOLERANCES);
        expect(cmp.metrics.length, `${tc.name} compared noise metrics`).toBeGreaterThan(0);
        for (const item of cmp.metrics) {
          expect(item.verdict, `${tc.name} ${item.variable}.${item.metric} (ref=${item.ref}, nat=${item.other}, diff=${item.diff}%)`).toBe('pass');
          if (item.diff !== null) {
            expect(item.diff, `${tc.name} ${item.variable}.${item.metric} relDiff% (ref=${item.ref}, nat=${item.other})`).toBeLessThan(1.0);
          }
        }
        expect(cmp.verdict, `${tc.name} comparison verdict`).toBe('pass');
      }
    });
  });

  describe('Phase 1: Gear2 (BDF2) and Modified Trap (.options method=...)', () => {
    it('parses .options method=trap|modtrap|gear|be aliases and fails closed on unknown method', () => {
      for (const [opt, expected] of [
        ['trap', 'trap'],
        ['trapezoidal', 'trap'],
        ['modtrap', 'modtrap'],
        ['modifiedtrap', 'modtrap'],
        ['modified-trap', 'modtrap'],
        ['gear', 'gear'],
        ['gear2', 'gear'],
        ['bdf2', 'gear'],
        ['be', 'be'],
        ['euler', 'be'],
        ['backward-euler', 'be'],
      ] as const) {
        const parsed = parseNativeNetlist(`* method parse\n.options method=${opt}\nV1 in 0 1\nR1 in 0 1k\n.end`);
        expect(parsed.tranMethod).toBe(expected);
      }
      expect(() =>
        parseNativeNetlist(`* invalid method\n.options method=rk4\nV1 in 0 1\nR1 in 0 1k\n.end`),
      ).toThrow(/invalid \.options method/i);
    });

    it('achieves 2nd-order O(h^2) convergence with Gear2 on RC exponential decay', () => {
      const rcNet = [
        '* RC decay Gear2 convergence',
        '.options method=gear',
        'R1 out 0 1k',
        'C1 out 0 1u IC=1',
        '.end',
      ].join('\n');
      const runAtDt = (dtStr: string): number => {
        const res = runNativeAnalysis(rcNet, `.tran ${dtStr} 2m uic`);
        const plot = res.raw.plots[0]!;
        const vSeries = plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)')] as { kind: 'real'; data: Float64Array };
        const tSeries = plot.series[0] as { kind: 'real'; data: Float64Array };
        let maxErr = 0;
        for (let k = 0; k < tSeries.data.length; k++) {
          const exact = Math.exp(-tSeries.data[k]! / 1e-3);
          const err = Math.abs(vSeries.data[k]! - exact);
          if (err > maxErr) maxErr = err;
        }
        return maxErr;
      };
      const errCoarse = runAtDt('50u');
      const errFine = runAtDt('25u');
      // 2nd-order BDF2 (with BE startup step of O(h^2) local error): halving dt reduces error by ~4x
      expect(errFine).toBeLessThan(5e-4);
      expect(errCoarse / errFine).toBeGreaterThan(3.5);
    });

    it('suppresses trapezoidal numerical ringing with gear and modtrap on stiff LC step while preserving steady state', () => {
      // Stiff step into lightly damped RL/RC network: pure trap rings at +/-dt on coarse grid;
      // modtrap smooths alternating trap oscillations and gear strongly damps them.
      const baseNet = (method: string) => [
        `* Stiff step ${method}`,
        `.options method=${method}`,
        'V1 in 0 1',
        'R1 in out 10',
        'C1 out 0 1u IC=0',
        '.end',
      ].join('\n');
      // tau = 10u, dt = 50u (h/tau = 5 >> 2 -> pure trap oscillates around 1V!)
      const getOut = (method: string) => {
        const res = runNativeAnalysis(baseNet(method), '.tran 50u 1m uic');
        const plot = res.raw.plots[0]!;
        return (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)')] as { kind: 'real'; data: Float64Array }).data;
      };
      const vTrap = getOut('trap');
      const vMod = getOut('modtrap');
      const vGear = getOut('gear');
      const tailOsc = (arr: Float64Array): number => {
        let sum = 0;
        for (let k = 4; k < arr.length - 1; k++) sum += Math.abs(arr[k]! - 1.0);
        return sum / (arr.length - 5);
      };
      const oscTrap = tailOsc(vTrap);
      const oscMod = tailOsc(vMod);
      const oscGear = tailOsc(vGear);
      expect(oscTrap).toBeGreaterThan(1e-3);
      expect(oscMod).toBeLessThan(oscTrap * 0.25);
      expect(oscGear).toBeLessThan(oscTrap * 0.25);
      // Endpoints of modtrap match trap exactly (never alters t=0 or t=tstop)
      expect(vMod[0]).toBeCloseTo(vTrap[0]!, 12);
      expect(vMod[vMod.length - 1]).toBeCloseTo(vTrap[vTrap.length - 1]!, 12);
      // Steady state converges to 1.0V
      expect(vGear[vGear.length - 1]).toBeCloseTo(1.0, 4);
    });

    it('handles coupled inductors (K) and preserves KCL under method=gear', () => {
      const kNet = (method: string) => [
        `* Coupled inductor ${method}`,
        `.options method=${method}`,
        'V1 in 0 SIN(0 5 10k)',
        'R1 in p1 10',
        'L1 p1 0 1m',
        'L2 s1 0 1m',
        'K1 L1 L2 0.95',
        'R2 s1 0 100',
        '.end',
      ].join('\n');
      const rTrap = runNativeAnalysis(kNet('trap'), '.tran 1u 200u').raw.plots[0]!;
      const rGear = runNativeAnalysis(kNet('gear'), '.tran 1u 200u').raw.plots[0]!;
      const vTrap = (rTrap.series[rTrap.variables.findIndex((v) => v.name.toLowerCase() === 'v(s1)')] as { kind: 'real'; data: Float64Array }).data;
      const vGear = (rGear.series[rGear.variables.findIndex((v) => v.name.toLowerCase() === 'v(s1)')] as { kind: 'real'; data: Float64Array }).data;
      let maxDiff = 0;
      let peak = 0;
      for (let k = 0; k < vTrap.length; k++) {
        peak = Math.max(peak, Math.abs(vTrap[k]!));
        maxDiff = Math.max(maxDiff, Math.abs(vTrap[k]! - vGear[k]!));
      }
      expect(peak).toBeGreaterThan(0.5);
      expect(maxDiff / peak).toBeLessThan(0.02);
    });

    it.skipIf(!ngspiceAvailable)('matches ngspice method=gear on nonlinear Diode, BJT, and MOSFET capacitive transients', async () => {
      const { simulate } = await import('../src/core/sim/execute.js');
      const cases = [
        {
          name: 'Diode CJO+TT rectifier',
          netlist: [
            '* Diode cap gear parity',
            '.options method=gear',
            'V1 in 0 SIN(0 5 100k)',
            'R1 in d 100',
            'D1 d out DM',
            'C1 out 0 10n',
            'R2 out 0 1k',
            '.model DM D(IS=1e-14 N=1 CJO=20p TT=5n)',
            '.tran 0.2u 40u',
            '.end',
          ].join('\n'),
        },
        {
          name: 'BJT CE switching with CJE/CJC/TF',
          netlist: [
            '* BJT switching gear parity',
            '.options method=gear',
            'Vcc cc 0 5',
            'Rc cc out 1k',
            'Vin in 0 PULSE(0 3 5u 0.5u 0.5u 10u 20u)',
            'Rb in b 10k',
            'Q1 out b 0 QN',
            '.model QN NPN(IS=1e-14 BF=100 CJE=20p CJC=10p TF=2n)',
            '.tran 0.2u 40u',
            '.end',
          ].join('\n'),
        },
        {
          name: 'MOSFET inverter with CGSO/CGDO/CBD/CBS',
          netlist: [
            '* MOS inverter gear parity',
            '.options method=gear',
            'Vdd dd 0 5',
            'Rd dd out 2k',
            'Vin in 0 PULSE(0 5 5u 0.5u 0.5u 10u 20u)',
            'Rg in g 500',
            'M1 out g 0 0 MN W=20u L=1u',
            '.model MN NMOS(LEVEL=1 VTO=0.8 KP=2e-4 CGSO=1n CGDO=0.5n CBD=5p CBS=5p)',
            '.tran 0.2u 40u',
            '.end',
          ].join('\n'),
        },
      ];

      for (const tc of cases) {
        const res = await simulate({
          circuit: { kind: 'netlist-text', text: tc.netlist },
          solvers: ['ngspice', 'native'],
        });
        const ngRun = res.runs.find((r) => r.solver === 'ngspice');
        expect(ngRun?.ok, `${tc.name} ngspice failed: ${ngRun?.error ?? 'missing'}`).toBe(true);
        const natRun = res.runs.find((r) => r.solver === 'native');
        expect(natRun?.ok, `${tc.name} native failed: ${natRun?.error ?? 'missing'}`).toBe(true);
        const cmp = compareSolverMetrics('ngspice', 'native', ngRun!.metrics!, natRun!.metrics!, DEFAULT_TOLERANCES);
        expect(cmp.verdict, `${tc.name} verdict (metrics: ${JSON.stringify(cmp.metrics.filter((m) => m.verdict !== 'pass'))})`).toBe('pass');
      }
    });

    it('runs sparse adaptive transient (forced denseFastThreshold=0) matching dense for gear and modtrap', () => {
      const lines = [
        '* 70-node sparse diode-RC ladder',
        'V1 n0 0 PULSE(0 5 1u 0.2u 0.2u 10u 20u)',
      ];
      for (let i = 0; i < 70; i++) {
        lines.push(`R${i} n${i} n${i + 1} 100`);
        lines.push(`C${i} n${i + 1} 0 100p`);
      }
      lines.push('D1 n70 0 DM');
      lines.push('.model DM D(IS=1e-14 N=1 CJO=10p TT=1n)');
      lines.push('.end');
      const net = lines.join('\n');
      const getN70 = (p: RawPlot) =>
        (p.series[p.variables.findIndex((v) => v.name.toLowerCase() === 'v(n70)')] as { kind: 'real'; data: Float64Array }).data;
      for (const m of ['gear', 'modtrap'] as const) {
        const densePlot = runNativeAnalysis(`.options method=${m}\n${net}`, '.tran 0.2u 20u').raw.plots[0]!;
        const sparsePlot = runNativeAnalysis(`.options method=${m}\n${net}`, '.tran 0.2u 20u', { denseFastThreshold: 0 }).raw.plots[0]!;
        const vDense = getN70(densePlot);
        const vSparse = getN70(sparsePlot);
        let maxDiff = 0;
        for (let k = 0; k < vDense.length; k++) {
          maxDiff = Math.max(maxDiff, Math.abs(vDense[k]! - vSparse[k]!));
        }
        expect(Math.max(...Array.from(vDense))).toBeGreaterThan(0.4);
        expect(maxDiff).toBeLessThan(1e-11);
      }
    });

    it('preserves PMOS polarity under Gear2 in general assembleReal path (with K coupling)', () => {
      const net = [
        '* PMOS constant gate voltage + K coupling forces assembleReal',
        '.options method=gear',
        'Vg g 0 -1',
        'M1 0 g 0 0 MP W=1m L=1u',
        '.model MP PMOS(LEVEL=1 VTO=-2 CGSO=1n)',
        'L1 a 0 1m',
        'L2 b 0 1m',
        'K1 L1 L2 0.5',
        '.tran 1u 4u',
        '.end',
      ].join('\n');
      const plot = runNativeAnalysis(net, '.tran 1u 4u').raw.plots[0]!;
      const iVg = (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'i(vg)')] as { kind: 'real'; data: Float64Array }).data;
      for (let k = 0; k < iVg.length; k++) {
        expect(Math.abs(iVg[k]!)).toBeLessThan(1e-12);
      }
    });

    it('preserves 2nd-order Gear2 accuracy on voltage-dependent Meyer gate capacitance', () => {
      const parsed = parseNativeNetlist([
        '* Meyer gate cap Gear2 ramp',
        'M1 d g 0 0 MN W=100u L=10u',
        '.model MN NMOS(LEVEL=1 VTO=1 PHI=0.6 TOX=10n)',
        '.end',
      ].join('\n'));
      const c = new NativeCircuit(parsed);
      const dev = (c as unknown as { compiledMos: CompiledMos[] }).compiledMos[0]!;
      // 1) Affine Meyer transition region (vgs < VTO): quadratic Q(t) => Gear2 exact to ~1e-14
      const vmAffine = (v: number) => Float64Array.of(v, 2, 0, -2, 0);
      {
        const h = 0.01;
        const vEnd = 0.9;
        const st = c.initNonlinearCapState(new Float64Array(), new Float64Array(), vmAffine(vEnd - 2 * h), new Float64Array())!;
        for (const z of [vEnd - h, vEnd]) {
          c.commitNonlinearCapState(st, 'gear', h, new Float64Array(), new Float64Array(), vmAffine(z), vmAffine(z - h), new Float64Array(), h);
        }
        const cap = evalMosCaps(dev, vEnd, 2, 0, -2, 0);
        expect(Math.abs(st.mIgsPrev[0]! / cap.cgs - 1)).toBeLessThan(1e-13);
      }
      // 2) Nonlinear triode Meyer region (vgs > VTO, 0 < vds < vdsat): genuine O(h^2) 4x error reduction per halving
      const vmTriode = (v: number) => Float64Array.of(v, 0.05, 0, 0, 0);
      const relErrs: number[] = [];
      for (const h of [0.004, 0.002, 0.001]) {
        const vEnd = 1.1;
        const st = c.initNonlinearCapState(new Float64Array(), new Float64Array(), vmTriode(vEnd - 2 * h), new Float64Array())!;
        for (const z of [vEnd - h, vEnd]) {
          c.commitNonlinearCapState(st, 'gear', h, new Float64Array(), new Float64Array(), vmTriode(z), vmTriode(z - h), new Float64Array(), h);
        }
        const cap = evalMosCaps(dev, vEnd, 0.05, 0, 0, 0);
        relErrs.push(Math.abs(st.mIgsPrev[0]! / cap.cgs - 1));
      }
      expect(relErrs[2]!).toBeLessThan(1e-3);
      expect(relErrs[0]! / relErrs[1]!).toBeGreaterThan(3.5);
      expect(relErrs[1]! / relErrs[2]!).toBeGreaterThan(3.5);
    });

    it('preserves nonlinear diode KCL under method=modtrap', () => {
      const net = [
        '* Diode modtrap KCL',
        '.options method=modtrap',
        'V1 d 0 PWL(0 0 1u 0.6 2u 0)',
        'D1 d 0 DM',
        '.model DM D(IS=1e-14 N=1)',
        '.tran 1u 2u',
        '.end',
      ].join('\n');
      const plot = runNativeAnalysis(net, '.tran 1u 2u').raw.plots[0]!;
      const iV1 = (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'i(v1)')] as { kind: 'real'; data: Float64Array }).data;
      const iD1 = (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'i(d1)')] as { kind: 'real'; data: Float64Array }).data;
      for (let k = 0; k < iV1.length; k++) {
        expect(Math.abs(iV1[k]! + iD1[k]!)).toBeLessThan(1e-12);
      }
    });

    it('propagates .options method through Monte Carlo cloneNetlist', () => {
      const baseNet = [
        '* RC decay MC method propagation',
        'R1 out 0 1k',
        'C1 out 0 1u IC=1',
        '.tran 1m 2m uic',
        '.end',
      ].join('\n');
      for (const m of ['gear', 'be', 'trap'] as const) {
        const net = `.options method=${m}\n${baseNet}`;
        const directPlot = runNativeAnalysis(net, '.tran 1m 2m uic').raw.plots[0]!;
        const directV = (directPlot.series[directPlot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)')] as { kind: 'real'; data: Float64Array }).data;
        const directFinal = directV[directV.length - 1]!;
        const mc = runMonteCarloPreSampled({
          netlist: net,
          analysis: '.tran 1m 2m uic',
          measure: { node: 'v(out)', mode: 'final' },
          variations: [{ element: 'R1', tolerance: 0.05 }],
          devs: [[0]],
        });
        expect(mc.failed).toBe(0);
        expect(Math.abs(mc.samples[0]! - directFinal)).toBeLessThan(1e-12);
      }
    });

    it('fails closed on empty .options method= and avoids overflow in stepIntegratorCoeffs', () => {
      expect(() => parseNativeNetlist('* empty method\n.options method=\nR1 a 0 1k\n.end')).toThrow(/invalid \.options method/i);
      expect(() => parseNativeNetlist('* bare method\n.options method\nR1 a 0 1k\n.end')).toThrow(/invalid \.options method/i);
      expect(parseNativeNetlist('* m3avg alias\n.options method=m3avg\nR1 a 0 1k\n.end').tranMethod).toBe('modtrap');
      const extreme = stepIntegratorCoeffs('gear', 1, 1e-200);
      expect(Number.isFinite(extreme.a0)).toBe(true);
      expect(Number.isFinite(extreme.a1)).toBe(true);
      expect(Number.isFinite(extreme.a2)).toBe(true);
    });
  });

  describe('Phase 2: behavioral time, ddt(), idt(), sdt()', () => {
    it('evaluates time-dependent behavioral sources accurately in adaptive and fixed sparse paths', () => {
      const net = [
        '* Behavioral time sine & ramp',
        'B1 ramp 0 V=1000*time',
        'B2 wave 0 V=sin(2*pi*1k*time)',
        'R1 ramp 0 1k',
        'R2 wave 0 1k',
        '.tran 10u 1m 0 10u',
        '.end',
      ].join('\n');
      const plot = runNativeAnalysis(net, '.tran 10u 1m 0 10u').raw.plots[0]!;
      const t = (plot.series[plot.variables.findIndex((v) => v.name === 'time')] as { kind: 'real'; data: Float64Array }).data;
      const ramp = (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(ramp)')] as { kind: 'real'; data: Float64Array }).data;
      const wave = (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(wave)')] as { kind: 'real'; data: Float64Array }).data;
      for (let k = 0; k < t.length; k++) {
        expect(Math.abs(ramp[k]! - 1000 * t[k]!)).toBeLessThan(1e-9);
        expect(Math.abs(wave[k]! - Math.sin(2 * Math.PI * 1000 * t[k]!))).toBeLessThan(1e-3);
      }
      // Also verify fixed-step sparse assembleReal path (denseFastThreshold: 0)
      const cSparse = new NativeCircuit(parseNativeNetlist(net), { denseFastThreshold: 0 });
      const trSparse = cSparse.solveTran(1e-3, 10e-6);
      expect(trSparse.times.length).toBe(101);
      const waveSparse = trSparse.voltages['wave']!;
      let peakSparse = 0;
      for (let k = 0; k < trSparse.times.length; k++) {
        const expected = Math.sin(2 * Math.PI * 1000 * trSparse.times[k]!);
        expect(Math.abs(waveSparse[k]! - expected)).toBeLessThan(1e-12);
        if (Math.abs(waveSparse[k]!) > peakSparse) peakSparse = Math.abs(waveSparse[k]!);
      }
      expect(peakSparse).toBeGreaterThan(0.99);
    });

    it('matches physical capacitor RC response when modeled as I=C*ddt(V(out)) across be/trap/gear/modtrap', () => {
      for (const method of ['be', 'trap', 'gear', 'modtrap'] as const) {
        const netPhys = [
          `* Physical RC (${method})`,
          `.options method=${method}`,
          'V1 in 0 PULSE(0 1 0 1n 1n 10m 20m)',
          'R1 in out 1k',
          'C1 out 0 1u',
          '.tran 20u 3m',
          '.end',
        ].join('\n');
        const netBeh = [
          `* Behavioral ddt RC (${method})`,
          `.options method=${method}`,
          'V1 in 0 PULSE(0 1 0 1n 1n 10m 20m)',
          'R1 in out 1k',
          'B1 out 0 I=1u*ddt(V(out))',
          '.tran 20u 3m',
          '.end',
        ].join('\n');
        const pPhys = runNativeAnalysis(netPhys, '.tran 20u 3m').raw.plots[0]!;
        const pBeh = runNativeAnalysis(netBeh, '.tran 20u 3m').raw.plots[0]!;
        const vPhys = (pPhys.series[pPhys.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)')] as { kind: 'real'; data: Float64Array }).data;
        const vBeh = (pBeh.series[pBeh.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)')] as { kind: 'real'; data: Float64Array }).data;
        let maxDiff = 0;
        for (let k = 0; k < vPhys.length; k++) {
          const d = Math.abs(vPhys[k]! - vBeh[k]!);
          if (d > maxDiff) maxDiff = d;
        }
        expect(maxDiff).toBeLessThan(5e-3);
      }
    });

    it('integrates idt()/sdt() with analytical accuracy, initial condition, reset, and coupled feedback oscillator', () => {
      // 1) Coupled harmonic oscillator via idt(): x'' = -w^2 * x, x(0)=1, v(0)=0 => x(t)=cos(w*t)
      const w = 2 * Math.PI * 1000;
      const netOsc = [
        '* Harmonic oscillator via coupled idt()/sdt()',
        '.options method=trap',
        `B1 v 0 V=idt(-${w * w}*V(x), 0)`,
        'B2 x 0 V=sdt(V(v), 1)',
        'R1 v 0 1k',
        'R2 x 0 1k',
        '.tran 5u 1m 0 5u',
        '.end',
      ].join('\n');
      const pOsc = runNativeAnalysis(netOsc, '.tran 5u 1m 0 5u').raw.plots[0]!;
      const tOsc = (pOsc.series[pOsc.variables.findIndex((v) => v.name === 'time')] as { kind: 'real'; data: Float64Array }).data;
      const xOsc = (pOsc.series[pOsc.variables.findIndex((v) => v.name.toLowerCase() === 'v(x)')] as { kind: 'real'; data: Float64Array }).data;
      expect(xOsc[0]).toBeCloseTo(1.0, 6);
      let maxOscErr = 0;
      for (let k = 0; k < tOsc.length; k++) {
        const err = Math.abs(xOsc[k]! - Math.cos(w * tOsc[k]!));
        if (err > maxOscErr) maxOscErr = err;
      }
      expect(maxOscErr).toBeLessThan(5e-3);

      // 2) idt() with reset pulse: integrates 1000 V/s from ic=0.5, resets back to 0.5 at t=0.5ms..0.6ms
      const netRst = [
        '* idt reset test',
        'V1 in 0 1000',
        'Vrst rst 0 PULSE(0 1 0.5m 1u 1u 0.1m 2m)',
        'B1 q 0 V=idt(V(in), 0.5, V(rst))',
        'R1 q 0 1k',
        '.tran 10u 1m',
        '.end',
      ].join('\n');
      const pRst = runNativeAnalysis(netRst, '.tran 10u 1m').raw.plots[0]!;
      const tRst = (pRst.series[pRst.variables.findIndex((v) => v.name === 'time')] as { kind: 'real'; data: Float64Array }).data;
      const qRst = (pRst.series[pRst.variables.findIndex((v) => v.name.toLowerCase() === 'v(q)')] as { kind: 'real'; data: Float64Array }).data;
      expect(qRst[0]).toBeCloseTo(0.5, 6);
      // At t=0.4ms (before reset): 0.5 + 1000 * 0.4m = 0.9
      const idx04 = tRst.findIndex((tv) => tv >= 0.4e-3 - 1e-9);
      expect(qRst[idx04]!).toBeCloseTo(0.9, 2);
      // At t=0.55ms (during reset): held at ic = 0.5
      const idx055 = tRst.findIndex((tv) => tv >= 0.55e-3 - 1e-9);
      expect(qRst[idx055]!).toBeCloseTo(0.5, 3);
      // At t=1.0ms (0.4ms after reset ends at ~0.601ms): ~0.5 + 0.4 = 0.9
      expect(qRst[qRst.length - 1]!).toBeCloseTo(0.9, 2);
    });

    it('handles nested ddt(idt(x)), IF-branch idt, and fails closed on invalid ddt/idt arity', () => {
      const netNested = [
        '* Nested ddt(idt(x)) recovers x',
        'V1 in 0 SIN(0 1 1k)',
        'B1 out 0 V=ddt(idt(V(in)))',
        'R1 out 0 1k',
        '.tran 10u 1m',
        '.end',
      ].join('\n');
      const pNested = runNativeAnalysis(netNested, '.tran 10u 1m').raw.plots[0]!;
      const tN = (pNested.series[pNested.variables.findIndex((v) => v.name === 'time')] as { kind: 'real'; data: Float64Array }).data;
      const outN = (pNested.series[pNested.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)')] as { kind: 'real'; data: Float64Array }).data;
      // After initial step, ddt(idt(sin(wt))) == sin(wt)
      for (let k = 2; k < tN.length; k++) {
        expect(Math.abs(outN[k]! - Math.sin(2 * Math.PI * 1000 * tN[k]!))).toBeLessThan(2e-2);
      }

      // Zero-var ddt(sin(2*pi*1k*time)) & idt(1000) + IF-branch idt synchronization
      const netIfZero = [
        '* Zero-var ddt/idt + IF branch idt',
        'B1 q0 0 V=idt(1000)',
        'B2 d0 0 V=ddt(sin(2*pi*1k*time))',
        'Vsel sel 0 PULSE(0 1 0.5m 1u 1u 1m 2m)',
        'B3 sw 0 V=if(V(sel)>0.5, idt(2000), idt(1000))',
        'R1 q0 0 1k',
        'R2 d0 0 1k',
        'R3 sw 0 1k',
        '.tran 10u 1m 0 10u',
        '.end',
      ].join('\n');
      const pIZ = runNativeAnalysis(netIfZero, '.tran 10u 1m 0 10u').raw.plots[0]!;
      const q0 = (pIZ.series[pIZ.variables.findIndex((v) => v.name.toLowerCase() === 'v(q0)')] as { kind: 'real'; data: Float64Array }).data;
      const d0 = (pIZ.series[pIZ.variables.findIndex((v) => v.name.toLowerCase() === 'v(d0)')] as { kind: 'real'; data: Float64Array }).data;
      const sw = (pIZ.series[pIZ.variables.findIndex((v) => v.name.toLowerCase() === 'v(sw)')] as { kind: 'real'; data: Float64Array }).data;
      // q0(1ms) = 1.0, d0(1ms) = 2*pi*1000*cos(2*pi) = 2000*pi, sw(1ms) = idt(2000) at 1ms = 2.0 (inactive branch kept in sync)
      expect(q0[q0.length - 1]!).toBeCloseTo(1.0, 4);
      expect(Math.abs(d0[d0.length - 1]! - 2 * Math.PI * 1000) / (2 * Math.PI * 1000)).toBeLessThan(2e-2);
      expect(sw[sw.length - 1]!).toBeCloseTo(2.0, 2);

      // Arity validation
      expect(() => parseNativeNetlist('* bad ddt\nB1 a 0 V=ddt()\n.end')).not.toThrow(); // netlist parses, compileBehavioralExpr throws
      expect(() => runNativeAnalysis('* bad ddt\nB1 a 0 V=ddt()\nR1 a 0 1k\n.end', '.op')).toThrow(/ddt\(\) requires exactly 1 argument/i);
      expect(() => runNativeAnalysis('* bad idt\nB1 a 0 V=idt(1,2,3,4)\nR1 a 0 1k\n.end', '.op')).toThrow(/idt\(\) requires 1 to 3 arguments/i);
    });

    it('enforces Phase 2 audit hardening: ddt cancellation, Gear2 reset restart, time breakpoints, UIC I(L), and AC/NOISE rejection', () => {
      // 1) P1-4: ddt(1) and ddt(ddt(1)) at h=1ns must be exact zero (no catastrophic cancellation or step-limit blowup)
      for (const expr of ['ddt(1)', 'ddt(ddt(1))']) {
        const c = new NativeCircuit(parseNativeNetlist(`* ${expr}\nB1 q 0 V=${expr}\nR1 q 0 1k\n.end`));
        const tr = c.solveTran(1e-6, 1e-9, 'trap');
        const q = tr.voltages['q']!;
        let maxAbs = 0;
        for (let k = 0; k < q.length; k++) {
          if (Math.abs(q[k]!) > maxAbs) maxAbs = Math.abs(q[k]!);
        }
        expect(maxAbs).toBe(0);
      }

      // 2) P1-2: Gear2 idt() reset release restarts cleanly with BE (exact ramp 0.001, 0.002, 0.003, 0.004)
      const cGearRst = new NativeCircuit(
        parseNativeNetlist('* Gear2 idt reset\nB1 q 0 V=idt(1,0,time<=0.002)\nR1 q 0 1k\n.end'),
        { denseFastThreshold: 0 },
      );
      const trGearRst = cGearRst.solveTran(0.006, 0.001, 'gear');
      const qGear = trGearRst.voltages['q']!;
      expect(qGear[2]!).toBeCloseTo(0, 12);
      expect(qGear[3]!).toBeCloseTo(0.001, 12);
      expect(qGear[4]!).toBeCloseTo(0.002, 12);
      expect(qGear[5]!).toBeCloseTo(0.003, 12);
      expect(qGear[6]!).toBeCloseTo(0.004, 12);

      // 3) P1-3: Adaptive solver does not skip narrow time-comparison reset window (direct & affine)
      const cTimeBp = new NativeCircuit(
        parseNativeNetlist('* time breakpoint reset\nB1 q 0 V=idt(1,0,(time-0.050>=0)*(time<=0.052))\nR1 q 0 1k\n.end'),
      );
      const trTimeBp = cTimeBp.solveTran(1.0, 1e-3, 'trap');
      const qBp = trTimeBp.voltages['q']!;
      expect(qBp[51]!).toBeCloseTo(0, 6);
      expect(qBp[qBp.length - 1]!).toBeCloseTo(0.948, 3);

      // 3b) Behavioral sin(2*pi*f*time) feeds maxSinFreq so adaptive hMax resolves high-frequency sine
      const cBehSin = new NativeCircuit(
        parseNativeNetlist('* beh sin freq bound\nB1 in 0 V=sin(2*pi*1.3e6*time)\nR1 in out 1k\nC1 out 0 100p\n.end'),
      );
      const cPhysSin = new NativeCircuit(
        parseNativeNetlist('* phys sin freq bound\nV1 in 0 SIN(0 1 1.3e6)\nR1 in out 1k\nC1 out 0 100p\n.end'),
      );
      const trBehSin = cBehSin.solveTran(1e-3, 10e-6, 'trap');
      const trPhysSin = cPhysSin.solveTran(1e-3, 10e-6, 'trap');
      let maxSinDiff = 0;
      for (let k = 0; k < trBehSin.times.length; k++) {
        const d = Math.abs(trBehSin.voltages['out']![k]! - trPhysSin.voltages['out']![k]!);
        if (d > maxSinDiff) maxSinDiff = d;
      }
      expect(maxSinDiff).toBeLessThan(1e-2);

      // 4) P1-5: UIC initial state supplies inductor IC to behavioral I(L1) so t=0 has no artificial jump
      const cUicL = new NativeCircuit(
        parseNativeNetlist('* UIC I(L1)\nL1 a 0 1m IC=2\nR1 a 0 1\nB1 q 0 V=idt(0,I(L1))\nR2 q 0 1k\n.end'),
      );
      const trUicL = cUicL.solveTran(0.006, 0.001, 'be', { uic: true });
      const qUic = trUicL.voltages['q']!;
      for (let k = 0; k < qUic.length; k++) {
        expect(qUic[k]!).toBeCloseTo(2.0, 9);
      }

      // 5) P1-1: .ac and .noise fail closed when circuit contains behavioral ddt()/idt()/sdt()
      const netAcDdt = '* AC ddt\nV1 in 0 AC 1\nB1 out 0 V=ddt(V(in))\nR1 out 0 1k\n.ac dec 5 100 10k\n.end';
      expect(() => runNativeAnalysis(netAcDdt, '.ac dec 5 100 10k')).toThrow(/not supported in \.ac\/\.noise/i);
      const netNoiseIdt = '* Noise idt\nV1 in 0 AC 1\nR1 in mid 1k\nB1 out 0 V=idt(V(mid))\nR2 out 0 1k\n.noise V(out) V1 dec 5 100 10k\n.end';
      expect(() => runNativeAnalysis(netNoiseIdt, '.noise V(out) V1 dec 5 100 10k')).toThrow(/not supported in \.ac\/\.noise/i);
    });

    it('Phase 3 FRA: matches LTspice 24 loop-gain (@1 + &p1) and output-impedance (@z1 zm) ground truth', () => {
      // 1) Exact LTspice 24.1.3 loop-gain benchmark (verified against loop.fra_1.raw)
      const loopNet = [
        '* LTspice 24 loop-gain FRA benchmark',
        'E1 amp 0 0 fb 1000',
        'R1 amp out 1k',
        'C1 out 0 159.155n',
        '@1 out fb fstart=100 fend=1600 oct=1 pp0=10m nmax=4',
        '&p1 out 0 fb 0',
        '.fra',
        '.end',
      ].join('\n');
      const loopRes = runNativeAnalysis(loopNet, '.fra');
      expect(loopRes.raw.plots.length).toBe(1);
      const plot = loopRes.raw.plots[0]!;
      expect(plot.plotname).toBe('Frequency Response Analysis');
      expect(plot.flags).toContain('complex');

      const freqs = (plot.series[0] as { kind: 'real'; data: Float64Array }).data;
      expect(Array.from(freqs)).toEqual([100, 200, 400, 800, 1600]);

      const gainIdx = plot.variables.findIndex((v) => v.name === 'gain_1');
      const stimIdx = plot.variables.findIndex((v) => v.name === 'V(stimulus_1)');
      const probeIdx = plot.variables.findIndex((v) => v.name === 'probe_p1');
      expect(gainIdx).toBeGreaterThan(0);
      expect(stimIdx).toBeGreaterThan(0);
      expect(probeIdx).toBeGreaterThan(0);

      const gain = plot.series[gainIdx] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const stim = plot.series[stimIdx] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      const probe = plot.series[probeIdx] as { kind: 'complex'; re: Float64Array; im: Float64Array };

      // LTspice 24.1.3 ground truth:
      // f=100 Hz: gain_1 = -990.0879 + j 98.8794, V(stimulus_1) = 0.01 + j 0
      // f=1600 Hz: gain_1 = -280.9266 + j 449.4625
      expect(stim.re[0]!).toBeCloseTo(0.01, 12);
      expect(stim.im[0]!).toBeCloseTo(0, 12);
      expect(Math.abs(gain.re[0]! - -990.099) / 990.099).toBeLessThan(0.005);
      expect(Math.abs(gain.im[0]! - 99.01) / 99.01).toBeLessThan(0.01);
      expect(Math.abs(gain.re[4]! - -280.899) / 280.899).toBeLessThan(0.005);
      expect(Math.abs(gain.im[4]! - 449.438) / 449.438).toBeLessThan(0.005);
      // probe_p1 (out,0 / fb,0) must equal gain_1 identically
      for (let k = 0; k < freqs.length; k++) {
        expect(probe.re[k]!).toBeCloseTo(gain.re[k]!, 9);
        expect(probe.im[k]!).toBeCloseTo(gain.im[k]!, 9);
      }

      // 2) Exact LTspice 24.1.3 output-impedance benchmark (verified against zout.fra_z1.raw)
      const zoutNet = [
        '* LTspice 24 output-impedance FRA benchmark',
        'R1 out mid 10',
        'L1 mid 0 159.155u',
        '@z1 out 0 zm fstart=1k fend=8k oct=1 pp0=10m nmax=4',
        '.fra',
        '.end',
      ].join('\n');
      const zRes = runNativeAnalysis(zoutNet, '.fra');
      const zPlot = zRes.raw.plots[0]!;
      const zFreqs = (zPlot.series[0] as { kind: 'real'; data: Float64Array }).data;
      expect(Array.from(zFreqs)).toEqual([1000, 2000, 4000, 8000]);
      const zVar = zPlot.series[zPlot.variables.findIndex((v) => v.name === 'impedance_z1')] as {
        kind: 'complex';
        re: Float64Array;
        im: Float64Array;
      };
      const iStim = zPlot.series[zPlot.variables.findIndex((v) => v.name === 'I(stimulus_z1)')] as {
        kind: 'complex';
        re: Float64Array;
        im: Float64Array;
      };
      expect(iStim.re[0]!).toBeCloseTo(0.01, 12);
      // Z(f) = 10 + j*(f / 1000) ohm: at 1 kHz -> 10 + j1, at 8 kHz -> 10 + j8
      expect(Math.abs(zVar.re[0]! - 10) / 10).toBeLessThan(0.005);
      expect(Math.abs(zVar.im[0]! - 1) / 1).toBeLessThan(0.01);
      expect(Math.abs(zVar.re[3]! - 10) / 10).toBeLessThan(0.005);
      expect(Math.abs(zVar.im[3]! - 8) / 8).toBeLessThan(0.01);
    });

    it('Phase 3 FRA: supports stability margins, enabled=0 selection, dec/lin/flist/fcoarse, piecewise nmax, pp ramp, .fra startup, and .ac passthrough', () => {
      // 1) Two-pole loop with 0 dB crossover & phase margin extraction + enabled=0 analyzer ignored
      // L(jw) = 100 / ((1 + j*f/1k) * (1 + j*f/100k)):
      // |L| = 1 around f_c ≈ 78.6 kHz, phase(L) ≈ -90 - atan(0.786) ≈ -128.2 deg => PM ≈ 51.8 deg
      const marginNet = [
        '* Two-pole loop with stability margins & disabled second analyzer',
        'E1 n1 0 0 fb 100',
        'R1 n1 n2 1k',
        'C1 n2 0 159.155n',
        'E2 n3 0 n2 0 1',
        'R2 n3 out 1k',
        'C2 out 0 1.59155n',
        '@loop out fb fstart=1k fend=1meg dec=6 pp0=10m pp1=50m f0=10k f1=100k nmax=10k 3 100k 4 acmag=1 enabled=1',
        '@disabled out 0 zm fstart=1k fend=10k oct=1 enabled=0',
        '.fra',
        '.end',
      ].join('\n');
      const mRes = runNativeAnalysis(marginNet, '.fra');
      expect(mRes.raw.plots.length).toBe(1);
      expect(mRes.raw.plots[0]!.variables.some((v) => v.name === 'gain_loop')).toBe(true);
      const fcMeas = mRes.measurements.find((m) => m.name === 'fra_fc_loop');
      const pmMeas = mRes.measurements.find((m) => m.name === 'fra_pm_loop');
      expect(fcMeas).toBeDefined();
      expect(pmMeas).toBeDefined();
      expect(Math.abs(fcMeas!.value - 78.6e3) / 78.6e3).toBeLessThan(0.05);
      expect(Math.abs(pmMeas!.value - 51.8)).toBeLessThan(2.5);

      // Verify pp ramp was applied to V(stimulus_loop): 10m at 1kHz, 50m at 1MHz
      const stim = mRes.raw.plots[0]!.series[
        mRes.raw.plots[0]!.variables.findIndex((v) => v.name === 'V(stimulus_loop)')
      ] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      expect(stim.re[0]!).toBeCloseTo(0.01, 6);
      expect(stim.re[stim.re.length - 1]!).toBeCloseTo(0.05, 6);

      // Same LTspice FRA netlist must also work directly under .ac using acmag=1 with nonzero complex response
      const acRes = runNativeAnalysis(marginNet, '.ac dec 4 1k 1meg');
      const acPlot = acRes.raw.plots[0]!;
      expect(acPlot.plotname).toBe('AC Analysis');
      expect(acPlot.nPoints).toBeGreaterThan(5);
      const vOutAc = acPlot.series[acPlot.variables.findIndex((v) => v.name === 'v(out)')] as {
        kind: 'complex';
        re: Float64Array;
        im: Float64Array;
      };
      expect(Math.hypot(vOutAc.re[0]!, vOutAc.im[0]!)).toBeGreaterThan(0.5);

      // 2) flist + .fra startup on RC-biased feedback circuit
      const startupNet = [
        '* .fra startup with flist',
        'Vdd vcc 0 5',
        'Rbias vcc ref 10k',
        'Cbias ref 0 1u',
        'E1 amp 0 ref fb 50',
        'R1 amp out 1k',
        'C1 out 0 15.9155n',
        '@1 out fb delay=50m flist=1k,10k,100k pp0=10m nmax=3',
        '.fra startup',
        '.end',
      ].join('\n');
      const stRes = runNativeAnalysis(startupNet, '.fra startup');
      const stPlot = stRes.raw.plots[0]!;
      const stFreqs = (stPlot.series[0] as { kind: 'real'; data: Float64Array }).data;
      expect(Array.from(stFreqs)).toEqual([1000, 10000, 100000]);
      const stGain = stPlot.series[1] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      // At f=10 kHz (exact pole frequency of 1k * 15.9155n): -50 / (1 + j) = -25 + j25
      expect(Math.abs(stGain.re[1]! - -25) / 25).toBeLessThan(0.02);
      expect(Math.abs(stGain.im[1]! - 25) / 25).toBeLessThan(0.02);

      // 3) lin and fcoarse frequency grid tests
      const linRes = runNativeAnalysis(
        '* lin grid\nR1 a 0 1k\n@z a 0 zm fstart=1k fend=5k lin=5 pp0=1m nmax=2\n.fra\n.end',
        '.fra',
      );
      expect(Array.from((linRes.raw.plots[0]!.series[0] as { kind: 'real'; data: Float64Array }).data)).toEqual([
        1000, 2000, 3000, 4000, 5000,
      ]);
      const coarseRes = runNativeAnalysis(
        '* fcoarse grid\nR1 a 0 1k\n@z a 0 zm fstart=1k fend=16k oct=4 fcoarse=4k pp0=1m nmax=2\n.fra\n.end',
        '.fra',
      );
      const coarseFreqs = Array.from(
        (coarseRes.raw.plots[0]!.series[0] as { kind: 'real'; data: Float64Array }).data,
      );
      expect(coarseFreqs[0]).toBeCloseTo(1000, 6);
      expect(coarseFreqs[coarseFreqs.length - 1]).toBeCloseTo(16000, 6);
      expect(coarseFreqs.some((f) => Math.abs(f - 4000) < 1e-6)).toBe(true);

      // 4) Error cases: .fra without @ analyzer, or all @ disabled
      expect(() => runNativeAnalysis('* no fra\nV1 a 0 1\nR1 a 0 1k\n.fra\n.end', '.fra')).toThrow(
        /requires at least one @/i,
      );
      expect(() =>
        runNativeAnalysis('* all disabled\nV1 a 0 1\nR1 a 0 1k\n@1 a 0 zm enabled=0\n.fra\n.end', '.fra'),
      ).toThrow(/no enabled @/i);
    });

    it('Phase 3 FRA audit regressions: ripple-safe OLS, subckt remapping, name collisions, .meas fra, switching budget, fail-closed', () => {
      // P0-2: Asynchronous high-frequency switching ripple must NOT corrupt impedance via endpoint drift
      const rippleNet = [
        '* Asynchronous switching ripple alongside 1 kHz FRA',
        'R1 a 0 1k',
        '@z a 0 zm flist=1k pp0=1m nmax=4',
        'I1 0 a SIN(0 500u 100125)',
        '.fra',
        '.end',
      ].join('\n');
      const ripRes = runNativeAnalysis(rippleNet, '.fra');
      const ripZ = ripRes.raw.plots[0]!.series[1] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      expect(Math.abs(ripZ.re[0]! - 1000) / 1000).toBeLessThan(0.01);
      expect(Math.abs(ripZ.im[0]!)).toBeLessThan(10);

      // P0-3: Duplicate @ or & names (case-insensitive) rejected; user source named I__FRA_Z must not double-inject
      expect(() =>
        runNativeAnalysis('* dup @\nR1 a 0 1k\n@z a 0 zm flist=1k\n@Z a 0 zm enabled=0\n.fra\n.end', '.fra'),
      ).toThrow(/duplicate @ FRA analyzer/i);
      expect(() =>
        runNativeAnalysis('* dup &\nR1 a 0 1k\n@z a 0 zm flist=1k\n&p a 0 a 0\n&P a 0 a 0\n.fra\n.end', '.fra'),
      ).toThrow(/duplicate & FRA probe/i);
      const collisionNet = [
        '* User source colliding with generated I__FRA_Z name',
        'R1 a 0 1k',
        '@z a 0 zm flist=1k pp0=1m',
        'I__FRA_Z 0 a 0',
        '.fra',
        '.end',
      ].join('\n');
      const colRes = runNativeAnalysis(collisionNet, '.fra');
      const colZ = colRes.raw.plots[0]!.series[1] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      expect(Math.abs(colZ.re[0]! - 1000) / 1000).toBeLessThan(0.005);

      // P0-4: @ and & inside .subckt remap port nodes properly (measure 1k on subckt port `out`, not 2k on top-level `p`)
      const subcktNet = [
        '* FRA analyzer inside subckt',
        '.subckt sub p',
        'R1 p 0 1k',
        '@z p 0 zm flist=1k pp0=1m',
        '.ends',
        'X1 out sub',
        'R2 p 0 2k',
        '.fra',
        '.end',
      ].join('\n');
      const subRes = runNativeAnalysis(subcktNet, '.fra');
      const subZ = subRes.raw.plots[0]!.series[1] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      expect(Math.abs(subZ.re[0]! - 1000) / 1000).toBeLessThan(0.005);

      // P1-1: `.meas fra` and bare FRA variable names (`impedance_z`, `gain_1`) work natively
      const measNet = [
        '* .meas fra on impedance_z',
        'R1 a 0 1k',
        '@z a 0 zm flist=(100, 1k) pp0=1m',
        '.meas fra zpeak MAX mag(impedance_z)',
        '.meas zmin MIN mag(impedance_z)',
        '.fra',
        '.end',
      ].join('\n');
      const measRes = runNativeAnalysis(measNet, '.fra');
      expect(Math.abs(measRes.measurements.find((m) => m.name === 'zpeak')!.value - 1000)).toBeLessThan(5);
      expect(Math.abs(measRes.measurements.find((m) => m.name === 'zmin')!.value - 1000)).toBeLessThan(5);

      // P1-3: High-frequency switching PULSE clock alongside 1 kHz FRA completes without hitting step cap
      const pulseNet = [
        '* 1 MHz PULSE alongside 1 kHz FRA',
        'R1 a 0 1k',
        '@z a 0 zm flist=1k pp0=1m nmax=2',
        'V1 b 0 PULSE(0 1 0 10n 10n 490n 1u)',
        'R2 b 0 1k',
        '.fra',
        '.end',
      ].join('\n');
      const pulseRes = runNativeAnalysis(pulseNet, '.fra');
      const pulseZ = pulseRes.raw.plots[0]!.series[1] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      expect(Math.abs(pulseZ.re[0]! - 1000) / 1000).toBeLessThan(0.01);

      // P1-4: Zero-denominator probe returns NaN + warning rather than silent 0
      const zeroDenNet = [
        '* Zero-denominator probe',
        'R1 a 0 1k',
        '@z a 0 zm flist=1k pp0=1m',
        '&p a 0 0 gnd',
        '.fra',
        '.end',
      ].join('\n');
      const zdRes = runNativeAnalysis(zeroDenNet, '.fra');
      const zdProbe = zdRes.raw.plots[0]!.series[3] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      expect(Number.isNaN(zdProbe.re[0]!)).toBe(true);
      expect(zdRes.warnings.some((w) => /near-zero denominator/i.test(w))).toBe(true);

      // P1-5: Strict parameter validation (negative flist, lin=0, nmax=0, enabled=2)
      expect(() =>
        runNativeAnalysis('* bad flist\nR1 a 0 1k\n@z a 0 zm flist=-100,1k\n.fra\n.end', '.fra'),
      ).toThrow(/positive/i);
      expect(() =>
        runNativeAnalysis('* bad lin\nR1 a 0 1k\n@z a 0 zm fstart=1k fend=10k lin=0\n.fra\n.end', '.fra'),
      ).toThrow(/lin/i);
      expect(() =>
        runNativeAnalysis('* bad nmax\nR1 a 0 1k\n@z a 0 zm flist=1k nmax=0\n.fra\n.end', '.fra'),
      ).toThrow(/nmax/i);
      expect(() =>
        runNativeAnalysis('* bad enabled\nR1 a 0 1k\n@z a 0 zm flist=1k enabled=2\n.fra\n.end', '.fra'),
      ).toThrow(/enabled/i);

      // P0-1 (upgraded in Phase 5A): Large behavioral circuit exceeding denseFastThreshold now runs on sparse adaptive transient cleanly
      const bigBehNet = [
        '* Large behavioral circuit',
        'R1 a 0 1k',
        '@z a 0 zm flist=100,100k pp0=1m',
        'B1 b 0 V=V(a)',
        ...Array.from({ length: 130 }, (_, i) => `Rx${i} n${i} 0 1k`),
        '.fra',
        '.end',
      ].join('\n');
      const bigBehRes = runNativeAnalysis(bigBehNet, '.fra');
      const bigBehZ = bigBehRes.raw.plots[0]!.series[1] as { kind: 'complex'; re: Float64Array; im: Float64Array };
      expect(Math.abs(bigBehZ.re[0]! - 1000) / 1000).toBeLessThan(0.01);
      expect(Math.abs(bigBehZ.re[1]! - 1000) / 1000).toBeLessThan(0.01);
    });
  });

  describe('Phase 4: WASM fused factor+solve & zero-copy NR MOSFET kernel', () => {
    it('exports slu_factor_solve_r and slu_nr_mos_* on both SIMD and scalar WASM artifacts and matches reference solve', async () => {
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, forceScalar);
        try {
          expect(solver.supportsRealSymbolicReuse).toBe(true);
          expect(solver.supportsFusedRealSolve).toBe(true);
          expect(solver.supportsNrMosKernel).toBe(true);

          // 3x3 diagonally dominant sparse CSC matrix
          const indptr = new Int32Array([0, 2, 5, 7]);
          const indices = new Int32Array([0, 1, 0, 1, 2, 1, 2]);
          const data1 = new Float64Array([4, -1, -1, 4, -1, -1, 4]);
          const b1 = new Float64Array([3, 2, 3]);
          solver.analyzePattern(3, indptr, indices, data1);

          const outX = new Float64Array(3);
          const ok1 = solver.factorizeAndSolveNumeric(data1, b1, outX, 1e-8);
          expect(ok1).toBe(true);
          expect(outX[0]!).toBeCloseTo(1, 10);
          expect(outX[1]!).toBeCloseTo(1, 10);
          expect(outX[2]!).toBeCloseTo(1, 10);

          // Updated numeric values with same pattern
          const data2 = new Float64Array([10, -2, -2, 10, -2, -2, 10]);
          const b2 = new Float64Array([6, 12, 18]);
          const ok2 = solver.factorizeAndSolveNumeric(data2, b2, outX, 1e-8);
          expect(ok2).toBe(true);
          // Verify A * outX == b2
          expect(10 * outX[0]! - 2 * outX[1]!).toBeCloseTo(6, 9);
          expect(-2 * outX[0]! + 10 * outX[1]! - 2 * outX[2]!).toBeCloseTo(12, 9);
          expect(-2 * outX[1]! + 10 * outX[2]!).toBeCloseTo(18, 9);
        } finally {
          solver.dispose();
        }
      }
    });

    it('matches dense reference on a 72-stage CMOS inverter chain (WASM NR kernel) and isolates pooled solver epochs', async () => {
      const buildChain = (stages: number, vdd: number) => {
        const lines = [
          `* ${stages}-stage CMOS chain`,
          `Vdd vdd 0 ${vdd}`,
          `Vin n0 0 PULSE(0 ${vdd} 5n 2n 2n 25n 60n)`,
          '.model NMOS1 NMOS (VTO=0.7 KP=200u LAMBDA=0.02)',
          '.model PMOS1 PMOS (VTO=-0.7 KP=100u LAMBDA=0.02)',
        ];
        for (let i = 0; i < stages; i++) {
          lines.push(`Mn${i} n${i + 1} n${i} 0 0 NMOS1 W=10u L=1u`);
          lines.push(`Mp${i} n${i + 1} n${i} vdd vdd PMOS1 W=20u L=1u`);
          lines.push(`C${i} n${i + 1} 0 50f`);
        }
        lines.push('.end');
        return lines.join('\n');
      };

      const netA = buildChain(72, 3.3);
      const netB = buildChain(80, 2.5);

      const wasmSolver = await createWasmSolver();
      let nrMosCalls = 0;
      const origSolveNrMos = wasmSolver.solveNrMos.bind(wasmSolver);
      wasmSolver.solveNrMos = (...args) => {
        nrMosCalls++;
        return origSolveNrMos(...args);
      };
      const origSolveNrMosStep = wasmSolver.solveNrMosStep.bind(wasmSolver);
      wasmSolver.solveNrMosStep = (...args) => {
        nrMosCalls++;
        return origSolveNrMosStep(...args);
      };
      try {
        // Run with shared pooled WASM solver (forces sparse WASM NR kernel since N=74 > 64)
        const cktWasmA1 = new NativeCircuit(parseNativeNetlist(netA), {
          createRealSolver: () => wasmSolver,
          ownsSolvers: false,
          denseFastThreshold: 64,
        });
        const trWasmA1 = cktWasmA1.solveTran(100e-9, 0.5e-9, 'trap');
        expect(nrMosCalls).toBeGreaterThan(0);

        // Interleave a DIFFERENT topology (N=82) on the EXACT SAME pooled WASM solver to verify epoch isolation
        const cktWasmB = new NativeCircuit(parseNativeNetlist(netB), {
          createRealSolver: () => wasmSolver,
          ownsSolvers: false,
          denseFastThreshold: 64,
        });
        const trWasmB = cktWasmB.solveTran(100e-9, 0.5e-9, 'trap');
        expect(trWasmB.voltages['n80']!.length).toBeGreaterThan(100);

        // Re-run the ORIGINAL Circuit A1 instance after B interleaved on the SAME pooled WASM solver
        const trWasmA1Again = cktWasmA1.solveTran(100e-9, 0.5e-9, 'trap');

        // Re-run a fresh Circuit A2 on the SAME pooled WASM solver — must match A1 bit-for-bit
        const cktWasmA2 = new NativeCircuit(parseNativeNetlist(netA), {
          createRealSolver: () => wasmSolver,
          ownsSolvers: false,
          denseFastThreshold: 64,
        });
        const trWasmA2 = cktWasmA2.solveTran(100e-9, 0.5e-9, 'trap');

        // Run Circuit A with dense JS reference (denseFastThreshold=256)
        const cktDenseA = new NativeCircuit(parseNativeNetlist(netA), {
          createRealSolver: () => new DenseSolver(),
          denseFastThreshold: 256,
        });
        const trDenseA = cktDenseA.solveTran(100e-9, 0.5e-9, 'trap');

        const vW1 = trWasmA1.voltages['n72']!;
        const vW1Again = trWasmA1Again.voltages['n72']!;
        const vW2 = trWasmA2.voltages['n72']!;
        const vD = trDenseA.voltages['n72']!;
        let maxDiffEpoch = 0;
        let maxDiffReusedInst = 0;
        let maxDiffDense = 0;
        for (let i = 0; i < vW1.length; i++) {
          maxDiffEpoch = Math.max(maxDiffEpoch, Math.abs(vW1[i]! - vW2[i]!));
          maxDiffReusedInst = Math.max(maxDiffReusedInst, Math.abs(vW1[i]! - vW1Again[i]!));
          maxDiffDense = Math.max(maxDiffDense, Math.abs(vW1[i]! - vD[i]!));
        }
        expect(maxDiffEpoch).toBeLessThan(1e-12);
        expect(maxDiffReusedInst).toBeLessThan(1e-12);
        expect(maxDiffDense).toBeLessThan(1e-3);
      } finally {
        wasmSolver.dispose();
      }
    });

    it('enforces klu_rcond guard, safe threshold bypass, non-finite rejection, and bounds validation in WASM kernels (SIMD & scalar)', async () => {
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, forceScalar);
        try {
          // 1. Ill-conditioned pivot-growth matrix after refactor: must trigger full-pivot klu_factor via klu_rcond
          const ap2 = new Int32Array([0, 2, 4]);
          const ai2 = new Int32Array([0, 1, 0, 1]);
          solver.analyzePattern(2, ap2, ai2, new Float64Array([2, 1, 1, 2]));
          const illX = new Float64Array(2);
          const okIll = solver.factorizeAndSolveNumeric(
            new Float64Array([1e-20, 1e-9, 1, 1e-9]),
            new Float64Array([1, 2e-9]),
            illX,
            1e-8,
          );
          expect(okIll).toBe(true);
          expect(illX[0]!).toBeCloseTo(1, 6);
          expect(illX[1]!).toBeCloseTo(1, 6);

          // 2. Direct WASM NR MOSFET kernel: bounds validation, failed-iter cache invalidation,
          //    threshold-crossing bypass safety, and NaN initPrevX non-convergence.
          const apM = new Int32Array([0, 1, 3]);
          const aiM = new Int32Array([0, 0, 1]);
          const stepData = new Float64Array([1e-9, 0, 1]);
          solver.analyzePattern(2, apM, aiM, stepData);

          const baseParams = {
            nNodes: 2,
            nSize: 2,
            count: 1,
            d: new Int32Array([0]),
            g: new Int32Array([1]),
            s: new Int32Array([-1]),
            b: new Int32Array([-1]),
            pol: new Float64Array([1]),
            vto0: new Float64Array([1]),
            beta: new Float64Array([1]),
            lam: new Float64Array([0]),
            gamma: new Float64Array([0]),
            phi: new Float64Array([0.6]),
            isat: new Float64Array([0]),
            vt: new Float64Array([0.026]),
            vcrit: new Float64Array([0.7]),
            mosSlots16: new Int32Array([0, 1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]),
            diagSlots: new Int32Array([0, 2]),
          };

          // Reject mismatched array lengths, branch-row node indices, NaN params, & out-of-range indices safely
          expect(solver.setupNrMos({ ...baseParams, count: 2 })).toBe(false);
          expect(solver.setupNrMos({ ...baseParams, nNodes: 3 })).toBe(false);
          expect(solver.setupNrMos({ ...baseParams, nNodes: 1 })).toBe(false);
          expect(solver.setupNrMos({ ...baseParams, vto0: new Float64Array([Number.NaN]) })).toBe(false);
          expect(solver.setupNrMos({ ...baseParams, d: new Int32Array([2]) })).toBe(false);
          expect(solver.setupNrMos({ ...baseParams, d: new Int32Array([-2]) })).toBe(false);

          // Valid setup
          expect(solver.setupNrMos(baseParams)).toBe(true);
          const outX = new Float64Array(2);

          // Force a failed attempt right at VGS = VTO = 1.0 V (cutoff boundary), then step to VGS = 1.000009 V
          const vmFail = new Float64Array([1, 1, 0, 0, 0]);
          const rFail = solver.solveNrMos(
            stepData,
            new Float64Array([1e-9, 1]),
            new Float64Array([1, 0]),
            vmFail,
            0,
            1,
            false,
            outX,
            1e-8,
          );
          expect(rFail).not.toBeNull();
          expect(rFail!.converged).toBe(false);

          const vmRetry = new Float64Array([1, 1, 0, 0, 0]);
          const rRetry = solver.solveNrMos(
            stepData,
            new Float64Array([1e-9, 1.000009]),
            new Float64Array([1, 1]),
            vmRetry,
            0,
            20,
            false,
            outX,
            1e-8,
          );
          expect(rRetry).not.toBeNull();
          expect(rRetry!.converged).toBe(true);
          expect(rRetry!.iters).toBeGreaterThanOrEqual(2);
          // Must turn on and pull drain down to ~0.9595 V (NOT stay stuck at 1.0 V from stale cutoff cache)
          expect(outX[0]!).toBeCloseTo(0.9595, 3);

          // Sub-microvolt threshold crossing (delta = 9e-7 V < 1e-6 V) with high beta=100 on 1G load:
          // region-crossing guard must prevent premature iter=1 convergence and reach exact 0.9595 V
          expect(solver.setupNrMos({ ...baseParams, beta: new Float64Array([100]) })).toBe(true);
          const vmSubUv = new Float64Array([1, 1, 0, 0, 0]);
          const rSubUv = solver.solveNrMos(
            stepData,
            new Float64Array([1e-9, 1.0000009]),
            new Float64Array([1, 1]),
            vmSubUv,
            0,
            20,
            false,
            outX,
            1e-8,
          );
          expect(rSubUv).not.toBeNull();
          expect(rSubUv!.converged).toBe(true);
          expect(rSubUv!.iters).toBeGreaterThanOrEqual(2);
          expect(outX[0]!).toBeCloseTo(0.9595, 3);

          // NaN in initPrevX must NEVER be reported as converged on iter 1
          expect(solver.setupNrMos(baseParams)).toBe(true);
          const vmNan = new Float64Array([1, 1, 0, 0, 0]);
          const rNan = solver.solveNrMos(
            stepData,
            new Float64Array([1e-9, 1]),
            new Float64Array([1, Number.NaN]),
            vmNan,
            0,
            1,
            false,
            outX,
            1e-8,
          );
          expect(rNan).not.toBeNull();
          expect(rNan!.converged).toBe(false);
        } finally {
          solver.dispose();
        }
      }

      // Full-netlist parity on sub-microvolt threshold crossing (WASM NR kernel & dense path),
      // plus .tf metrics extraction and non-integer tstop timestamp clamping.
      const subUvNet = [
        '* sub-microvolt threshold crossing',
        'Vg g 0 PWL(0 1 1.9u 1 2u 1.0000009)',
        'I1 0 d 1n',
        'R1 d 0 1G',
        'M1 d g 0 0 NM',
        '.model NM NMOS(Vto=1 Kp=100 Is=0)',
        '.tran 1u 2u',
        '.end',
      ].join('\n');
      const wasmSubUv = await createWasmSolver();
      try {
        const resWasm = runNativeAnalysis(subUvNet, '.tran 1u 2u', {
          createRealSolver: () => wasmSubUv,
          ownsSolvers: false,
          denseFastThreshold: 0,
        });
        const resDense = runNativeAnalysis(subUvNet, '.tran 1u 2u');
        const getLast = (res: ReturnType<typeof runNativeAnalysis>, name: string) => {
          const p = res.raw.plots[0]!;
          const idx = p.variables.findIndex((v) => v.name === name);
          const s = p.series[idx]!;
          return s.kind === 'real' ? s.data[s.data.length - 1]! : Number.NaN;
        };
        expect(getLast(resWasm, 'v(d)')).toBeCloseTo(0.9595, 3);
        expect(getLast(resDense, 'v(d)')).toBeCloseTo(0.9595, 3);
      } finally {
        wasmSubUv.dispose();
      }

      const tfRes = runNativeAnalysis(
        '* tf metrics\nV1 in 0 DC 0\nR1 in out 1k\nR2 out 0 1k\n.tf v(out) V1\n.end',
        '.tf v(out) V1',
      );
      const tfPlotMetrics = tfRes.metrics.plots[0]!;
      expect(tfPlotMetrics.kind).toBe('op');
      expect(tfPlotMetrics.variables['transfer_function']?.kind).toBe('op');
      if (tfPlotMetrics.variables['transfer_function']?.kind === 'op') {
        expect(tfPlotMetrics.variables['transfer_function'].final).toBeCloseTo(0.5, 9);
      }

      const clampRes = runNativeAnalysis(
        '* non-integer tstop\nB1 q 0 V=time\nR1 q 0 1k\n.tran 1 4.6\n.end',
        '.tran 1 4.6',
      );
      const tSeries = clampRes.raw.plots[0]!.series[0]!;
      expect(tSeries.kind).toBe('real');
      if (tSeries.kind === 'real') {
        expect(tSeries.data[tSeries.data.length - 1]!).toBeCloseTo(4.6, 12);
      }
    });

    it('matches dense reference on sparse MOSFET circuit with body effect (gamma > 0), independent bulk, and reverse Vds', async () => {
      const stages = 68;
      const lines = [
        '* Sparse MOSFET pass-transistor + inverter chain with body effect & bidirectional Vds',
        'Vdd vdd 0 3.3',
        'Vbulk vsub 0 -0.5',
        'Vgate vg 0 3.3',
        'Vin n0 0 PULSE(0 3.3 5n 2n 2n 25n 60n)',
        '.model NMOSB NMOS (VTO=0.6 KP=200u LAMBDA=0.02 GAMMA=0.4 PHI=0.65 IS=1e-14)',
        '.model PMOSB PMOS (VTO=-0.6 KP=100u LAMBDA=0.02 GAMMA=0.35 PHI=0.65 IS=1e-14)',
      ];
      for (let i = 0; i < stages; i++) {
        if (i % 2 === 0) {
          // Pass transistor exercises bidirectional Vds (< 0 on falling edge) + body effect (Vs > Vsub)
          lines.push(`Mpass${i} n${i + 1} vg n${i} vsub NMOSB W=15u L=1u`);
          lines.push(`C${i} n${i + 1} 0 40f`);
        } else {
          lines.push(`Mn${i} n${i + 1} n${i} 0 vsub NMOSB W=10u L=1u`);
          lines.push(`Mp${i} n${i + 1} n${i} vdd vdd PMOSB W=20u L=1u`);
          lines.push(`C${i} n${i + 1} 0 40f`);
        }
      }
      lines.push('.end');
      const net = lines.join('\n');

      const wasmSolver = await createWasmSolver();
      let nrMosCalls = 0;
      const origSolveNrMos = wasmSolver.solveNrMos.bind(wasmSolver);
      wasmSolver.solveNrMos = (...args) => {
        nrMosCalls++;
        return origSolveNrMos(...args);
      };
      const origSolveNrMosStep = wasmSolver.solveNrMosStep.bind(wasmSolver);
      wasmSolver.solveNrMosStep = (...args) => {
        nrMosCalls++;
        return origSolveNrMosStep(...args);
      };
      try {
        const cktWasm = new NativeCircuit(parseNativeNetlist(net), {
          createRealSolver: () => wasmSolver,
          ownsSolvers: false,
          denseFastThreshold: 64,
        });
        const trWasm = cktWasm.solveTran(80e-9, 0.5e-9, 'trap');
        expect(nrMosCalls).toBeGreaterThan(0);

        const cktDense = new NativeCircuit(parseNativeNetlist(net), {
          createRealSolver: () => new DenseSolver(),
          denseFastThreshold: 256,
        });
        const trDense = cktDense.solveTran(80e-9, 0.5e-9, 'trap');

        const vW = trWasm.voltages[`n${stages}`]!;
        const vD = trDense.voltages[`n${stages}`]!;
        expect(vW.length).toBe(vD.length);
        let maxDiff = 0;
        for (let i = 0; i < vW.length; i++) {
          maxDiff = Math.max(maxDiff, Math.abs(vW[i]! - vD[i]!));
        }
        expect(maxDiff).toBeLessThan(1e-3);
      } finally {
        wasmSolver.dispose();
      }
    });

    it('Phase 5A: runs sparse adaptive transient for B-source idt() + narrow PWL with K-coupling and N > 128', async () => {
      // 1. Coupled inductors + narrow 200ns PWL + B1 idt() (previously fell back to fixed-step and returned 0)
      const coupledNet = [
        '* Sparse adaptive B1 idt() + K1 coupled inductors',
        'V1 p 0 PWL(0 0 50.2u 0 50.3u 1 50.4u 0 100u 0)',
        'R1 p 0 1k',
        'B1 q 0 V=idt(V(p)*1e7,0)',
        'R2 q 0 1k',
        'V2 s 0 PULSE(0 5 10u 1u 1u 20u 50u)',
        'Rs s a 10',
        'L1 a 0 1m',
        'L2 b 0 1m',
        'K1 L1 L2 0.5',
        'Rl b 0 100',
        '.tran 1u 100u',
        '.end',
      ].join('\n');
      const wasm1 = await createWasmSolver();
      try {
        const res = runNativeAnalysis(coupledNet, '.tran 1u 100u', {
          createRealSolver: () => wasm1,
          ownsSolvers: false,
          denseFastThreshold: 0,
        });
        const plot = res.raw.plots[0]!;
        const qIdx = plot.variables.findIndex((v) => v.name === 'v(q)');
        const bIdx = plot.variables.findIndex((v) => v.name === 'v(b)');
        const qS = plot.series[qIdx]!;
        const bS = plot.series[bIdx]!;
        expect(qS.kind).toBe('real');
        expect(bS.kind).toBe('real');
        if (qS.kind === 'real' && bS.kind === 'real') {
          // Integral of triangular 200ns pulse of height 1 * 1e7 = 0.5 * 0.2e-6 * 1e7 = 1.0
          expect(qS.data[qS.data.length - 1]!).toBeCloseTo(1.0, 2);
          // Coupled secondary must show non-trivial induced pulse
          let maxB = 0;
          for (let i = 0; i < bS.data.length; i++) maxB = Math.max(maxB, Math.abs(bS.data[i]!));
          expect(maxB).toBeGreaterThan(0.5);
        }
      } finally {
        wasm1.dispose();
      }

      // 2. N > 128 circuit with narrow PWL + B1 idt()
      const bigLines = [
        '* Sparse adaptive N>128 B1 idt() + narrow PWL',
        'V1 p 0 PWL(0 0 50.2u 0 50.3u 1 50.4u 0 100u 0)',
        'R1 p 0 1k',
        'B1 q 0 V=idt(V(p)*1e7,0)',
        'R2 q 0 1k',
        'Vdd d0 0 1',
      ];
      for (let i = 0; i < 130; i++) {
        bigLines.push(`Rpad${i} d${i} d${i + 1} 1k`);
      }
      bigLines.push('RpadEnd d130 0 1k', '.tran 1u 100u', '.end');
      const wasm2 = await createWasmSolver();
      try {
        const res = runNativeAnalysis(bigLines.join('\n'), '.tran 1u 100u', {
          createRealSolver: () => wasm2,
          ownsSolvers: false,
        });
        const plot = res.raw.plots[0]!;
        const qIdx = plot.variables.findIndex((v) => v.name === 'v(q)');
        const qS = plot.series[qIdx]!;
        expect(qS.kind).toBe('real');
        if (qS.kind === 'real') {
          expect(qS.data[qS.data.length - 1]!).toBeCloseTo(1.0, 2);
        }
      } finally {
        wasm2.dispose();
      }
    });

    it('Phase 5A: matches dense reference on sparse adaptive S-switch and lossless T-line circuits', async () => {
      // 1. Voltage-controlled switch S1 + RC filter
      const swNet = [
        '* Sparse adaptive S-switch',
        'Vctrl c 0 PULSE(0 5 10u 100n 100n 20u 50u)',
        'Vin in 0 10',
        'S1 in out c 0 SWMOD',
        'Rload out 0 1k',
        'Cload out 0 1n',
        '.model SWMOD SW(Vt=2.5 Vh=0.2 Ron=1 Roff=1e6)',
        '.tran 0.5u 60u',
        '.end',
      ].join('\n');
      const wasmSw = await createWasmSolver();
      try {
        const resSparse = runNativeAnalysis(swNet, '.tran 0.5u 60u', {
          createRealSolver: () => wasmSw,
          ownsSolvers: false,
          denseFastThreshold: 0,
        });
        const resDense = runNativeAnalysis(swNet, '.tran 0.5u 60u');
        const sP = resSparse.raw.plots[0]!;
        const dP = resDense.raw.plots[0]!;
        const sV = sP.series[sP.variables.findIndex((v) => v.name === 'v(out)')]!;
        const dV = dP.series[dP.variables.findIndex((v) => v.name === 'v(out)')]!;
        expect(sV.kind).toBe('real');
        expect(dV.kind).toBe('real');
        if (sV.kind === 'real' && dV.kind === 'real') {
          let maxDiff = 0;
          for (let i = 0; i < sV.data.length; i++) {
            maxDiff = Math.max(maxDiff, Math.abs(sV.data[i]! - dV.data[i]!));
          }
          expect(maxDiff).toBeLessThan(5e-3);
        }
      } finally {
        wasmSw.dispose();
      }

      // 2. Lossless transmission line T1 with matched termination + PULSE
      const tlineNet = [
        '* Sparse adaptive lossless T-line',
        'V1 in 0 PULSE(0 2 1n 0.2n 0.2n 5n 20n)',
        'Rs in p1 50',
        'T1 p1 0 p2 0 Z0=50 TD=2n',
        'Rl p2 0 50',
        '.tran 0.1n 10n',
        '.end',
      ].join('\n');
      const wasmTl = await createWasmSolver();
      try {
        const resTl = runNativeAnalysis(tlineNet, '.tran 0.1n 10n', {
          createRealSolver: () => wasmTl,
          ownsSolvers: false,
          denseFastThreshold: 0,
        });
        const p = resTl.raw.plots[0]!;
        const tS = p.series[0]!;
        const v2S = p.series[p.variables.findIndex((v) => v.name === 'v(p2)')]!;
        expect(tS.kind).toBe('real');
        expect(v2S.kind).toBe('real');
        if (tS.kind === 'real' && v2S.kind === 'real') {
          // Matched 50-ohm line: before t=3ns (1ns delay + 2ns TD), v(p2) ~ 0; at t=5ns, v(p2) ~ 1.0V
          const idxEarly = tS.data.findIndex((tv) => tv >= 2.5e-9);
          const idxMid = tS.data.findIndex((tv) => tv >= 5.0e-9);
          expect(Math.abs(v2S.data[idxEarly]!)).toBeLessThan(0.05);
          expect(v2S.data[idxMid]!).toBeCloseTo(1.0, 2);
        }
      } finally {
        wasmTl.dispose();
      }
    });

    it('Phase 5A: supports .fra on N > 128 sparse circuit with behavioral source', async () => {
      // RC low-pass (fc = 1/(2*pi*1k*159.155n) = 1 kHz) + B-source buffer padded to N > 128
      const lines = [
        '* Large N>128 FRA test with behavioral source',
        '@1 a 0 flist=1k pp0=0.1',
        'R1 a mid 1k',
        'C1 mid 0 159.15494n',
        'Bbuf out 0 V=V(mid)',
        'Rbuf out 0 1k',
        '&p1 out 0 a 0',
        'Vpad p0 0 1',
      ];
      for (let i = 0; i < 130; i++) {
        lines.push(`Rpad${i} p${i} p${i + 1} 1k`);
      }
      lines.push('RpadEnd p130 0 1k', '.fra', '.end');
      const wasmFra = await createWasmSolver();
      try {
        const res = runNativeAnalysis(lines.join('\n'), '.fra', {
          createRealSolver: () => wasmFra,
          ownsSolvers: false,
        });
        const plot = res.raw.plots[0]!;
        const pIdx = plot.variables.findIndex((v) => v.name.toLowerCase().includes('p1'));
        expect(pIdx).toBeGreaterThanOrEqual(0);
        const s = plot.series[pIdx]!;
        expect(s.kind).toBe('complex');
        if (s.kind === 'complex') {
          // At f = fc = 1 kHz, |H(jw)| = 1/sqrt(2) ~= 0.7071, phase ~= -45 deg
          const mag = Math.hypot(s.re[0]!, s.im[0]!);
          const phaseDeg = (Math.atan2(s.im[0]!, s.re[0]!) * 180) / Math.PI;
          expect(mag).toBeCloseTo(Math.SQRT1_2, 2);
          expect(phaseDeg).toBeCloseTo(-45, 0);
        }
      } finally {
        wasmFra.dispose();
      }
    });

    it('Phase 5A audit fixes: T-line + high-freq SIN preserves hMax cap and prunes history on long runs', async () => {
      // 1. T-line (TD=100n -> td/2=50n) with fast 10MHz SIN (1/(40*f)=2.5n) and coarse dt=20n:
      //    hMax must honor 2.5n instead of being raised to dt=20n or td/2=50n.
      const sinTlNet = [
        '* T-line + fast SIN with coarse dt',
        'V1 in 0 SIN(0 2 10Meg)',
        'Rs in p1 50',
        'T1 p1 0 p2 0 Z0=50 TD=100n',
        'Rl p2 0 50',
        'Dclamp p2 0 DMOD',
        '.model DMOD D(IS=1e-14 N=1)',
        '.tran 20n 300n',
        '.end',
      ].join('\n');
      const wasm1 = await createWasmSolver();
      try {
        const res = runNativeAnalysis(sinTlNet, '.tran 20n 300n', {
          createRealSolver: () => wasm1,
          ownsSolvers: false,
          denseFastThreshold: 0,
        });
        const p = res.raw.plots[0]!;
        const v2 = p.series[p.variables.findIndex((v) => v.name === 'v(p2)')]!;
        expect(v2.kind).toBe('real');
        if (v2.kind === 'real') {
          // Positive half-cycle clamped near ~0.7V by Dclamp, negative half-cycle reaches ~-1.0V
          let minV = Infinity;
          let maxV = -Infinity;
          for (let i = 0; i < v2.data.length; i++) {
            if (v2.data[i]! < minV) minV = v2.data[i]!;
            if (v2.data[i]! > maxV) maxV = v2.data[i]!;
          }
          expect(minV).toBeLessThan(-0.85);
          expect(maxV).toBeGreaterThan(0.5);
          expect(maxV).toBeLessThan(0.85);
        }
      } finally {
        wasm1.dispose();
      }

      // 2. Long T-line transient (>5000 steps) keeps accurate delayed output while pruning history
      const longTlNet = [
        '* Long T-line transient for history pruning',
        'V1 in 0 PULSE(0 2 500n 1n 1n 500n 2u)',
        'Rs in p1 50',
        'T1 p1 0 p2 0 Z0=50 TD=5n',
        'Rl p2 0 50',
        '.tran 1n 6u',
        '.end',
      ].join('\n');
      const wasm2 = await createWasmSolver();
      try {
        const res = runNativeAnalysis(longTlNet, '.tran 1n 6u', {
          createRealSolver: () => wasm2,
          ownsSolvers: false,
          denseFastThreshold: 0,
        });
        const p = res.raw.plots[0]!;
        const tS = p.series[0]!;
        const v2 = p.series[p.variables.findIndex((v) => v.name === 'v(p2)')]!;
        expect(tS.kind).toBe('real');
        expect(v2.kind).toBe('real');
        if (tS.kind === 'real' && v2.kind === 'real') {
          const idxLateHigh = tS.data.findIndex((tv) => tv >= 4.75e-6);
          const idxLateLow = tS.data.findIndex((tv) => tv >= 5.5e-6);
          expect(idxLateHigh).toBeGreaterThan(0);
          expect(idxLateLow).toBeGreaterThan(idxLateHigh);
          expect(Number.isFinite(v2.data[idxLateHigh]!)).toBe(true);
          expect(Number.isFinite(v2.data[idxLateLow]!)).toBe(true);
          expect(v2.data[idxLateHigh]!).toBeCloseTo(1.0, 2);
          expect(Math.abs(v2.data[idxLateLow]!)).toBeLessThan(0.05);
        }
      } finally {
        wasm2.dispose();
      }
    });

    it('Pre-merge audit regressions: B-source threshold residual, T-line delayed pulse breakpoints, high-freq SIN budget, and WASM body-diode + resident trial transaction safety', async () => {
      // P0-1: Behavioral source (B) crossing a sub-microvolt threshold must not falsely converge at 0 V
      const bThreshNet = [
        '* P0-1 B-source threshold residual',
        'V1 in 0 PWL(0 0 1n 0.5u)',
        'B1 out 0 V=if(V(in)>0.25u,1,0)',
        'R1 out 0 1k',
        '.tran 1n 1n',
        '.end',
      ].join('\n');
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          const res = runNativeAnalysis(bThreshNet, '.tran 1n 1n', {
            createRealSolver: () => solver,
            ownsSolvers: false,
            denseFastThreshold: 0,
          });
          const p = res.raw.plots[0]!;
          const vOut = (p.series[p.variables.findIndex((v) => v.name === 'v(out)')] as { kind: 'real'; data: Float64Array }).data;
          expect(Number.isFinite(vOut[vOut.length - 1]!)).toBe(true);
          expect(vOut[vOut.length - 1]!).toBeCloseTo(1.0, 4);
        } finally {
          solver.dispose();
        }
      }

      // P0-2: Narrow pulse delayed through T-line (TD=79n, 89n, 99n) must be captured by propagated breakpoints
      for (const tdNs of [79, 89, 99]) {
        const tlinePulseNet = [
          `* P0-2 T-line delayed pulse TD=${tdNs}n`,
          'V1 in 0 PWL(0 0 0.9n 0 1n 2 1.1n 0 200n 0)',
          'Rs in p1 50',
          `T1 p1 0 p2 0 Z0=50 TD=${tdNs}n`,
          'Rl p2 0 50',
          '.tran 1n 200n',
          '.end',
        ].join('\n');
        const solver = await createWasmSolver();
        try {
          const res = runNativeAnalysis(tlinePulseNet, '.tran 1n 200n', {
            createRealSolver: () => solver,
            ownsSolvers: false,
            denseFastThreshold: 0,
          });
          const p = res.raw.plots[0]!;
          const tData = (p.series[0] as { kind: 'real'; data: Float64Array }).data;
          const v2 = (p.series[p.variables.findIndex((v) => v.name === 'v(p2)')] as { kind: 'real'; data: Float64Array }).data;
          const peakIdx = tData.findIndex((tv) => Math.abs(tv - (tdNs + 1) * 1e-9) < 0.2e-9);
          expect(peakIdx).toBeGreaterThan(0);
          expect(Number.isFinite(v2[peakIdx]!)).toBe(true);
          expect(v2[peakIdx]!).toBeGreaterThan(0.95);
        } finally {
          solver.dispose();
        }
      }

      // P0-2b: Independent long-running clock (>20,000 source breakpoints) must NOT starve early T-line pulse
      // P1-1c: Incommensurate TD (79.123ns vs 10ns clock) must scale adaptive step budget with consumed delayed breakpoints
      for (const tdNs of [79, 79.123]) {
        const tlineClockNet = [
          `* P0-2b/P1-1c T-line delayed pulse TD=${tdNs}n with high-breakpoint auxiliary clock`,
          'V1 in 0 PWL(0 0 0.9n 0 1n 2 1.1n 0 200n 0)',
          'Rs in p1 50',
          `T1 p1 0 p2 0 Z0=50 TD=${tdNs}n`,
          'Rl p2 0 50',
          'V2 aux 0 PULSE(0 1 300n 1n 1n 3n 10n)',
          'R2 aux 0 1k',
          '.tran 1n 51u',
          '.end',
        ].join('\n');
        const tlClockRes = runNativeAnalysis(tlineClockNet, '.tran 1n 51u');
        const tlClockPlot = tlClockRes.raw.plots[0]!;
        const tlClockV2 = (tlClockPlot.series[tlClockPlot.variables.findIndex((v) => v.name === 'v(p2)')] as { kind: 'real'; data: Float64Array }).data;
        expect(tlClockPlot.nPoints).toBe(51_001);
        expect(Number.isFinite(tlClockV2[80]!)).toBe(true);
        if (tdNs === 79) {
          expect(tlClockV2[80]!).toBeGreaterThan(0.95);
        } else {
          // 79.123ns shifts the 0.2ns-wide pulse to (80.023ns, 80.223ns), between 1ns output samples;
          // key assertion is full 51us completion without exhausting maxAdaptiveSteps.
          expect(Number.isFinite(tlClockV2[tlClockV2.length - 1]!)).toBe(true);
        }
      }

      // P0-2c: Unlimited T-line reflection propagation (>64 hops) + invariance under independent auxiliary clock
      const makeReflectNet = (clockDelay: string | null): string =>
        [
          '* P0-2c T-line multi-reflection depth invariance under auxiliary clock',
          'V1 in 0 PWL(0 0 0.9n 0 1n 2 1.1n 0 200n 0)',
          'Rs in p1 1',
          'T1 p1 0 p2 0 Z0=50 TD=79n',
          'Rl p2 0 10k',
          clockDelay ? `V2 aux 0 PULSE(0 1 ${clockDelay} 1n 1n 3n 10n)` : 'V2 aux 0 0',
          'R2 aux 0 1k',
          '.tran 1n 7.1u',
          '.end',
        ].join('\n');
      const refNoClock = runNativeAnalysis(makeReflectNet(null), '.tran 1n 7.1u').raw.plots[0]!;
      const refClock2u = runNativeAnalysis(makeReflectNet('2u'), '.tran 1n 7.1u').raw.plots[0]!;
      const refClock6u = runNativeAnalysis(makeReflectNet('6u'), '.tran 1n 7.1u').raw.plots[0]!;
      const vNoClock = (refNoClock.series[refNoClock.variables.findIndex((v) => v.name === 'v(p2)')] as { kind: 'real'; data: Float64Array }).data;
      const vClock2u = (refClock2u.series[refClock2u.variables.findIndex((v) => v.name === 'v(p2)')] as { kind: 'real'; data: Float64Array }).data;
      const vClock6u = (refClock6u.series[refClock6u.variables.findIndex((v) => v.name === 'v(p2)')] as { kind: 'real'; data: Float64Array }).data;
      for (const k of [1, 3, 15, 17, 19, 61, 63, 65, 67, 73]) {
        const idx = 79 * k + 1;
        const expected = ((200 / 51) * (10000 / 10050)) * (((-49 / 51) * (9950 / 10050)) ** ((k - 1) / 2));
        expect(Math.abs(vNoClock[idx]! - expected)).toBeLessThan(1e-3);
        expect(Math.abs(vClock2u[idx]! - expected)).toBeLessThan(1e-3);
        expect(Math.abs(vClock6u[idx]! - expected)).toBeLessThan(1e-3);
      }

      // P0-2d: Small narrow pulse on large DC bias + adjacent unrelated clock must not be dropped
      for (const [amp, expectedOut] of [
        [0.005, 1.0],
        [0.01, 2.0],
      ] as const) {
        for (const clkDelay of [null, '1.001n', '1.00001n', '80n'] as const) {
          const biasedNet = [
            '* P0-2d Matched T-line DC-biased narrow pulse + close auxiliary clock',
            `V1 in 0 PWL(0 12 0.9n 12 1n ${12 + amp} 1.1n 12 200n 12)`,
            'Rs in p1 50',
            'T1 p1 0 rx 0 Z0=50 TD=79n',
            'Rterm rx 0 50',
            'Vref ref 0 6',
            'Eout p2 0 rx ref 400',
            'Rl p2 0 50',
            clkDelay ? `V2 aux 0 PULSE(0 1 ${clkDelay} 1n 1n 3n 300n)` : 'V2 aux 0 0',
            'R2 aux 0 1k',
            '.tran 1n 200n',
            '.end',
          ].join('\n');
          const bpPlot = runNativeAnalysis(biasedNet, '.tran 1n 200n').raw.plots[0]!;
          const vOut = (bpPlot.series[bpPlot.variables.findIndex((v) => v.name === 'v(p2)')] as { kind: 'real'; data: Float64Array }).data;
          expect(Math.abs(vOut[80]! - expectedOut)).toBeLessThan(1e-3);
        }
      }

      // P0-2e: Arbitrarily small narrow pulse superimposed on a steep background ramp (direct, E-coupled, and mismatched reflection)
      for (const [ampV, expectedOut] of [
        [0.01, 2.0],
        [0.001, 0.2],
        [0.0005, 0.1],
        [0.0001, 0.02],
      ] as const) {
        for (const clkDelay of [null, '1.001n', '1.00001n', '80n'] as const) {
          const rampPulseNet = [
            `* P0-2e Matched T-line ramp with superimposed ${ampV * 1e3}mV narrow pulse`,
            `V1 in 0 PWL(0 0 0.9n 0.9 1n ${1 + ampV} 1.1n 1.1 2n 2 200n 2)`,
            'Rs in p1 50',
            'T1 p1 0 rx 0 Z0=50 TD=79n',
            'Rterm rx 0 50',
            'Vref ref 0 0.5',
            'Eout p2 0 rx ref 400',
            'Rl p2 0 50',
            clkDelay ? `V2 aux 0 PULSE(0 1 ${clkDelay} 1n 1n 3n 300n)` : 'V2 aux 0 0',
            'R2 aux 0 1k',
            '.tran 1n 200n',
            '.end',
          ].join('\n');
          const rpPlot = runNativeAnalysis(rampPulseNet, '.tran 1n 200n').raw.plots[0]!;
          const vRpOut = (rpPlot.series[rpPlot.variables.findIndex((v) => v.name === 'v(p2)')] as { kind: 'real'; data: Float64Array }).data;
          expect(Math.abs(vRpOut[80]! - expectedOut)).toBeLessThan(1e-3);
        }
      }
      // E-source coupled (ctrlNodes union-find) + mismatched 3rd-hop reflection of 10uV ramp pulse
      for (const clkDelay of [null, '1.001n', '80n'] as const) {
        const eCoupledNet = [
          '* P0-2f E-source coupled 1mV ramp pulse',
          'V1 x 0 PWL(0 0 0.9n 0.9 1n 1.001 1.1n 1.1 2n 2 200n 2)',
          'Ebuf in 0 x 0 1',
          'Rs in p1 50',
          'T1 p1 0 rx 0 Z0=50 TD=79n',
          'Rterm rx 0 50',
          clkDelay ? `V2 aux 0 PULSE(0 1 ${clkDelay} 1n 1n 3n 300n)` : 'V2 aux 0 0',
          'R2 aux 0 1k',
          '.tran 1n 200n',
          '.end',
        ].join('\n');
        const epPlot = runNativeAnalysis(eCoupledNet, '.tran 1n 200n').raw.plots[0]!;
        const vRx = (epPlot.series[epPlot.variables.findIndex((v) => v.name === 'v(rx)')] as { kind: 'real'; data: Float64Array }).data;
        expect(Math.abs(vRx[80]! - 0.5005)).toBeLessThan(1e-7);
      }
      const makeMismatchRamp = (ampV: number, clkDelay: string | null): number => {
        const net = [
          '* P0-2g Mismatched T-line 3rd-hop reflection of 10uV ramp pulse',
          `V1 in 0 PWL(0 0 0.9n 0.9 1n ${1 + ampV} 1.1n 1.1 2n 2 200n 2)`,
          'Rs in p1 1',
          'T1 p1 0 rx 0 Z0=50 TD=79n',
          'Rterm rx 0 10k',
          clkDelay ? `V2 aux 0 PULSE(0 1 ${clkDelay} 1n 1n 3n 300n)` : 'V2 aux 0 0',
          'R2 aux 0 1k',
          '.tran 1n 500n',
          '.end',
        ].join('\n');
        const p = runNativeAnalysis(net, '.tran 1n 500n').raw.plots[0]!;
        return (p.series[p.variables.findIndex((v) => v.name === 'v(rx)')] as { kind: 'real'; data: Float64Array }).data[238]!;
      };
      const expected3rdHop = 1e-5 * ((50 / 51) * (20000 / 10050) * ((-49 / 51) * (9950 / 10050)));
      for (const clkDelay of [null, '79.999n', '79.9999n', '158.999n'] as const) {
        expect(Math.abs(makeMismatchRamp(1e-5, clkDelay) - makeMismatchRamp(0, clkDelay) - expected3rdHop)).toBeLessThan(1e-7);
      }

      // P1-1: High-frequency SIN over long tstop must scale maxAdaptiveSteps without regressing steps*12
      const hiFreqSinNet = [
        '* P1-1 High-freq SIN adaptive budget',
        'V1 in 0 SIN(0 1 10meg)',
        'R1 in 0 1k',
        '.tran 1u 1m',
        '.end',
      ].join('\n');
      const sinRes = runNativeAnalysis(hiFreqSinNet, '.tran 1u 1m');
      const sinPlot = sinRes.raw.plots[0]!;
      const sinV = (sinPlot.series[sinPlot.variables.findIndex((v) => v.name === 'v(in)')] as { kind: 'real'; data: Float64Array }).data;
      expect(sinV.length).toBeGreaterThan(100);
      expect(Number.isFinite(sinV[sinV.length - 1]!)).toBe(true);

      const hiFreqSin130Net = [
        '* P1-1b 130MHz SIN over 1ms with 2ns output step (needs >5M internal steps)',
        'V1 in 0 SIN(0 1 130meg)',
        'R1 in 0 1k',
        '.tran 2n 1m',
        '.end',
      ].join('\n');
      const sin130Res = runNativeAnalysis(hiFreqSin130Net, '.tran 2n 1m');
      expect(sin130Res.raw.plots[0]!.nPoints).toBe(500_001);

      // P1-2: Independent-bulk MOSFET body-diode conduction on WASM KLU (SIMD + scalar) matches dense
      const bulkDiodeNet = [
        '* P1-2 Independent-bulk MOSFET body-diode KCL residual',
        'Vdd d 0 0',
        'Vg g 0 0',
        'Vs s 0 0',
        'Vb b_src 0 PWL(0 0 10n 0.9 40n 0.9 50n 0)',
        'Rb b_src b 100',
        'M1 d g s b NMOSBD W=20u L=1u',
        '.model NMOSBD NMOS (VTO=1.2 KP=200u IS=1e-14)',
        '.tran 1n 60n',
        '.end',
      ].join('\n');
      const bdDense = runNativeAnalysis(bulkDiodeNet, '.tran 1n 60n', { denseFastThreshold: 10_000 });
      const bdDensePlot = bdDense.raw.plots[0]!;
      const bdDenseV = (bdDensePlot.series[bdDensePlot.variables.findIndex((v) => v.name === 'v(b)')] as { kind: 'real'; data: Float64Array }).data;
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          const bdSparse = runNativeAnalysis(bulkDiodeNet, '.tran 1n 60n', {
            createRealSolver: () => solver,
            ownsSolvers: false,
            denseFastThreshold: 0,
          });
          const bdSparsePlot = bdSparse.raw.plots[0]!;
          const bdSparseV = (bdSparsePlot.series[bdSparsePlot.variables.findIndex((v) => v.name === 'v(b)')] as { kind: 'real'; data: Float64Array }).data;
          let maxDiff = 0;
          for (let k = 0; k < bdDenseV.length; k++) {
            expect(Number.isFinite(bdSparseV[k]!)).toBe(true);
            const d = Math.abs(bdSparseV[k]! - bdDenseV[k]!);
            if (d > maxDiff) maxDiff = d;
          }
          expect(maxDiff).toBeLessThan(1e-3);
        } finally {
          solver.dispose();
        }
      }

      // P1-3: Resident trial commit transaction safety (bad args / double commit / null-before-upload / legacy mix)
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          // 2x2 diagonal pattern: node 0 (drain), node 1 (gate); source=bulk=gnd
          const indptr = Int32Array.from([0, 2, 3]);
          const indices = Int32Array.from([0, 1, 1]);
          const baseData = Float64Array.from([1e-3, 1e-12, 1.0]);
          solver.analyzePattern(2, indptr, indices, baseData);
          const mosSlots16 = new Int32Array(16).fill(-1);
          mosSlots16[0] = 0; // (d,d)
          mosSlots16[1] = 1; // (d,g)
          const okSetup = solver.setupNrMos({
            nNodes: 2,
            nSize: 2,
            count: 1,
            d: Int32Array.from([0]),
            g: Int32Array.from([1]),
            s: Int32Array.from([-1]),
            b: Int32Array.from([-1]),
            pol: Float64Array.from([1]),
            vto0: Float64Array.from([0.7]),
            beta: Float64Array.from([2e-3]),
            lam: Float64Array.from([0.01]),
            gamma: Float64Array.from([0]),
            phi: Float64Array.from([0.6]),
            isat: Float64Array.from([1e-14]),
            vt: Float64Array.from([0.02585]),
            vcrit: Float64Array.from([0.6]),
            mosSlots16,
            diagSlots: Int32Array.from([0, 2]),
          });
          expect(okSetup).toBe(true);
          expect(solver.commitNrMosVm()).toBe(false);
          expect(solver.setNrMosVm(new Float64Array(5))).toBe(true);
          expect(solver.commitNrMosVm()).toBe(false);

          const stepZ = Float64Array.from([3e-3, 2.0]);
          const prevX = new Float64Array(2);
          const outX = new Float64Array(2);

          // stepData === null before any upload must return null
          expect(solver.solveNrMosStep(null, stepZ, prevX, null, 0, 20, false, outX)).toBeNull();
          expect(solver.commitNrMosVm()).toBe(false);

          // Valid step upload converges and allows exactly one commit
          const r1 = solver.solveNrMosStep(baseData, stepZ, prevX, null, 0, 20, false, outX);
          expect(r1?.converged).toBe(true);
          // Invalid-arg follow-up call must clear pending trial so stale commit is rejected
          expect(solver.solveNrMosStep(new Float64Array(1), stepZ, prevX, null, 0, 20, false, outX)).toBeNull();
          expect(solver.commitNrMosVm()).toBe(false);

          // Converge again, then verify double-commit is rejected
          const r2 = solver.solveNrMosStep(null, stepZ, prevX, null, 0, 20, false, outX);
          expect(r2?.converged).toBe(true);
          expect(solver.commitNrMosVm()).toBe(true);
          expect(solver.commitNrMosVm()).toBe(false);

          // Converge again, then call raw C ABI _slu_nr_mos_set_vm(0): pending trial must be cleared in C too
          const r3b = solver.solveNrMosStep(null, stepZ, prevX, null, 0, 20, false, outX);
          expect(r3b?.converged).toBe(true);
          const rawMod = (solver as unknown as { mod: { _slu_nr_mos_set_vm: (p: number) => number; _slu_nr_mos_commit_vm: () => number } }).mod;
          expect(rawMod._slu_nr_mos_set_vm(0)).toBe(-1);
          expect(rawMod._slu_nr_mos_commit_vm()).toBe(-1);
          expect(solver.commitNrMosVm()).toBe(false);

          // Converge again, then call legacy solveNrMos: pending resident trial must be cleared
          const r3 = solver.solveNrMosStep(null, stepZ, prevX, null, 0, 20, false, outX);
          expect(r3?.converged).toBe(true);
          const vmLegacy = new Float64Array(5);
          const rLeg = solver.solveNrMos(baseData, stepZ, prevX, vmLegacy, 0, 20, false, outX);
          expect(rLeg?.converged).toBe(true);
          expect(solver.commitNrMosVm()).toBe(false);
        } finally {
          solver.dispose();
        }
      }

      // P1-4: WASM MOS incremental stamping must full-restamp before accepting convergence (strong conduction -> cutoff cancellation)
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          const indptr = Int32Array.from([0, 2, 3]);
          const indices = Int32Array.from([0, 1, 1]);
          const baseData = Float64Array.from([1e-12, 0, 1.0]);
          solver.analyzePattern(2, indptr, indices, baseData);
          const mosSlots16 = new Int32Array(16).fill(-1);
          mosSlots16[0] = 0; // (d,d)
          mosSlots16[1] = 1; // (d,g)
          const okSetup = solver.setupNrMos({
            nNodes: 2,
            nSize: 2,
            count: 1,
            d: Int32Array.from([0]),
            g: Int32Array.from([1]),
            s: Int32Array.from([-1]),
            b: Int32Array.from([-1]),
            pol: Float64Array.from([1]),
            vto0: Float64Array.from([0.7]),
            beta: Float64Array.from([1000]),
            lam: Float64Array.from([0.01]),
            gamma: Float64Array.from([0]),
            phi: Float64Array.from([0.6]),
            isat: Float64Array.from([0]),
            vt: Float64Array.from([0.02585]),
            vcrit: Float64Array.from([0.6]),
            mosSlots16,
            diagSlots: Int32Array.from([0, 2]),
          });
          expect(okSetup).toBe(true);
          const stepZ = Float64Array.from([1e-12, 0]);
          const prevX = new Float64Array(2);
          const outX = new Float64Array(2);
          for (const seedVgs of [0, 1.7]) {
            expect(solver.setNrMosVm(Float64Array.from([seedVgs, 0, 0, 0, 0]))).toBe(true);
            prevX.fill(0);
            const r = solver.solveNrMosStep(baseData, stepZ, prevX, null, 0, 20, false, outX);
            expect(r?.converged).toBe(true);
            expect(Math.abs(outX[0]! - 1.0)).toBeLessThan(1e-6);
          }
        } finally {
          solver.dispose();
        }
      }
    }, 30_000);

    it('Phase 5B-2A: resident-state WASM MOSFET step ABI skips unchanged stepData, warm-starts vPred, and matches dense on SIMD + scalar', async () => {
      const stages = 20;
      const lines = [
        `* ${stages}-stage CMOS chain for Phase 5B-2A`,
        'Vdd vdd 0 3.3',
        'Vin n0 0 PULSE(0 3.3 5n 1n 1n 20n 50n)',
        '.model NMOS1 NMOS (VTO=0.7 KP=200u LAMBDA=0.02)',
        '.model PMOS1 PMOS (VTO=-0.7 KP=100u LAMBDA=0.02)',
      ];
      for (let i = 0; i < stages; i++) {
        lines.push(`Mn${i} n${i + 1} n${i} 0 0 NMOS1 W=10u L=1u`);
        lines.push(`Mp${i} n${i + 1} n${i} vdd vdd PMOS1 W=20u L=1u`);
        lines.push(`C${i} n${i + 1} 0 50f`);
      }
      lines.push('.tran 0.5n 80n', '.end');
      const cmosNet = lines.join('\n');

      const denseRes = runNativeAnalysis(cmosNet, '.tran 0.5n 80n', { denseFastThreshold: 10_000 });
      const densePlot = denseRes.raw.plots[0]!;
      const denseOut = (densePlot.series[densePlot.variables.findIndex((v) => v.name === `v(n${stages})`)] as { kind: 'real'; data: Float64Array }).data;

      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          expect(solver.supportsNrMosStepKernel).toBe(true);
          let setVmCalls = 0;
          let stepCalls = 0;
          let nullStepDataCalls = 0;
          let vPredCalls = 0;
          let commitCalls = 0;
          const origSetVm = solver.setNrMosVm.bind(solver);
          const origSolveStep = solver.solveNrMosStep.bind(solver);
          const origCommit = solver.commitNrMosVm.bind(solver);
          solver.setNrMosVm = (vm) => {
            setVmCalls++;
            return origSetVm(vm);
          };
          solver.solveNrMosStep = (stepData, stepZ, initPrevX, vPred, gmin, maxIters, conservative, outX, tolRatio) => {
            stepCalls++;
            if (stepData === null) nullStepDataCalls++;
            if (vPred !== null) vPredCalls++;
            return origSolveStep(stepData, stepZ, initPrevX, vPred, gmin, maxIters, conservative, outX, tolRatio);
          };
          solver.commitNrMosVm = () => {
            commitCalls++;
            return origCommit();
          };

          const sparseRes = runNativeAnalysis(cmosNet, '.tran 0.5n 80n', {
            createRealSolver: () => solver,
            ownsSolvers: false,
            denseFastThreshold: 0,
          });
          const sparsePlot = sparseRes.raw.plots[0]!;
          const sparseOut = (sparsePlot.series[sparsePlot.variables.findIndex((v) => v.name === `v(n${stages})`)] as { kind: 'real'; data: Float64Array }).data;

          expect(setVmCalls).toBe(1);
          expect(stepCalls).toBeGreaterThan(100);
          expect(nullStepDataCalls).toBeGreaterThan(0);
          expect(vPredCalls).toBeGreaterThan(50);
          expect(commitCalls).toBeGreaterThan(100);
          expect(commitCalls).toBeLessThanOrEqual(stepCalls);
          expect(sparseOut.length).toBe(denseOut.length);
          let maxDiff = 0;
          for (let k = 0; k < denseOut.length; k++) {
            const d = Math.abs(sparseOut[k]! - denseOut[k]!);
            if (d > maxDiff) maxDiff = d;
          }
          expect(maxDiff).toBeLessThan(2e-3);
        } finally {
          solver.dispose();
        }
      }
    });

    it('prevents sparse HV Zener diode and BJT bypass corruption from scale-amplified relative tolerance', async () => {
      const zenerNet = [
        '* HV Zener 9mV step at 1000V bias',
        'V1 in 0 PWL(0 1000 1n 1000.009)',
        'D1 0 in DZ',
        'B1 out 0 V=V(in)',
        '.model DZ D(IS=1e-14 N=1 BV=1000 IBV=1m)',
        '.tran 1n 1n',
        '.end',
      ].join('\n');
      const denseRes = runNativeAnalysis(zenerNet, '.tran 1n 1n', { denseFastThreshold: 10_000 });
      const densePlot = denseRes.raw.plots[0]!;
      const denseId = (densePlot.series[densePlot.variables.findIndex((v) => v.name.toLowerCase() === 'i(v1)')] as { kind: 'real'; data: Float64Array }).data;
      const exactFinal = denseId[denseId.length - 1]!;
      expect(Math.abs(exactFinal - (-1.4161788e-3))).toBeLessThan(2e-6);

      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          const sparseRes = runNativeAnalysis(zenerNet, '.tran 1n 1n', {
            createRealSolver: () => solver,
            ownsSolvers: false,
            denseFastThreshold: 0,
          });
          const sparsePlot = sparseRes.raw.plots[0]!;
          const sparseId = (sparsePlot.series[sparsePlot.variables.findIndex((v) => v.name.toLowerCase() === 'i(v1)')] as { kind: 'real'; data: Float64Array }).data;
          expect(Math.abs(sparseId[sparseId.length - 1]! - exactFinal)).toBeLessThan(1e-7);
        } finally {
          solver.dispose();
        }
      }

      // Sibling: BJT with high reverse Vbc bias and small 9mV Vbe step
      const bjtNet = [
        '* HV BJT small Vbe step',
        'Vc c 0 1000',
        'Vb b 0 PWL(0 0.700 1n 0.709)',
        'Q1 c b 0 QN',
        '.model QN NPN(IS=1e-14 BF=100)',
        '.tran 1n 1n',
        '.end',
      ].join('\n');
      const denseBjt = runNativeAnalysis(bjtNet, '.tran 1n 1n', { denseFastThreshold: 10_000 }).raw.plots[0]!;
      const denseIc = (denseBjt.series[denseBjt.variables.findIndex((v) => v.name.toLowerCase() === 'i(vc)')] as { kind: 'real'; data: Float64Array }).data;
      const solver = await createWasmSolver();
      try {
        const sparseBjt = runNativeAnalysis(bjtNet, '.tran 1n 1n', {
          createRealSolver: () => solver,
          ownsSolvers: false,
          denseFastThreshold: 0,
        }).raw.plots[0]!;
        const sparseIc = (sparseBjt.series[sparseBjt.variables.findIndex((v) => v.name.toLowerCase() === 'i(vc)')] as { kind: 'real'; data: Float64Array }).data;
        expect(Math.abs(sparseIc[sparseIc.length - 1]! - denseIc[denseIc.length - 1]!)).toBeLessThan(
          1e-5 * Math.abs(denseIc[denseIc.length - 1]!) + 1e-9,
        );
      } finally {
        solver.dispose();
      }
    });

    it('guards MOSFET body-effect clamp-boundary bypass in both forward and reverse modes (WASM + TS sparse)', async () => {
      const fwdNet = [
        '* MOSFET bulk crossing phi+vsb=0.01 clamp (forward mode)',
        'Vd d 0 1',
        'Vg g 0 0',
        'Vb b 0 PWL(0 0.8000005 1n 0.7999935)',
        'M1 d g 0 b MN W=1 L=1',
        '.model MN NMOS(VTO=0.798 KP=1 GAMMA=1 PHI=0.81 IS=0)',
        '.tran 1n 1n',
        '.end',
      ].join('\n');
      const denseFwd = runNativeAnalysis(fwdNet, '.tran 1n 1n', { denseFastThreshold: 10_000 }).raw.plots[0]!;
      const denseIdFwd = (denseFwd.series[denseFwd.variables.findIndex((v) => v.name.toLowerCase() === 'i(vd)')] as { kind: 'real'; data: Float64Array }).data;
      const exactFwd = denseIdFwd[denseIdFwd.length - 1]!;
      expect(Math.abs(exactFwd - (-1.9355385e-6))).toBeLessThan(1e-9);

      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          const sparseFwd = runNativeAnalysis(fwdNet, '.tran 1n 1n', {
            createRealSolver: () => solver,
            ownsSolvers: false,
            denseFastThreshold: 0,
          }).raw.plots[0]!;
          const sparseIdFwd = (sparseFwd.series[sparseFwd.variables.findIndex((v) => v.name.toLowerCase() === 'i(vd)')] as { kind: 'real'; data: Float64Array }).data;
          expect(Math.abs(sparseIdFwd[sparseIdFwd.length - 1]! - exactFwd)).toBeLessThan(1e-10);
        } finally {
          solver.dispose();
        }
      }

      // Reverse mode (Vds < 0): effective vsbEff = vsb + vds = v(d) - v(b) crosses phi + vsbEff = 0.01
      const revNet = [
        '* MOSFET bulk crossing phi+vsbEff=0.01 clamp (reverse mode)',
        'Vs s 0 1',
        'Vg g 0 0',
        'Vb b 0 PWL(0 0.8000005 1n 0.7999935)',
        'M1 0 g s b MN W=1 L=1',
        '.model MN NMOS(VTO=0.798 KP=1 GAMMA=1 PHI=0.81 IS=0)',
        '.tran 1n 1n',
        '.end',
      ].join('\n');
      const denseRev = runNativeAnalysis(revNet, '.tran 1n 1n', { denseFastThreshold: 10_000 }).raw.plots[0]!;
      const denseIsRev = (denseRev.series[denseRev.variables.findIndex((v) => v.name.toLowerCase() === 'i(vs)')] as { kind: 'real'; data: Float64Array }).data;
      const solverRev = await createWasmSolver();
      try {
        const sparseRev = runNativeAnalysis(revNet, '.tran 1n 1n', {
          createRealSolver: () => solverRev,
          ownsSolvers: false,
          denseFastThreshold: 0,
        }).raw.plots[0]!;
        const sparseIsRev = (sparseRev.series[sparseRev.variables.findIndex((v) => v.name.toLowerCase() === 'i(vs)')] as { kind: 'real'; data: Float64Array }).data;
        expect(Math.abs(sparseIsRev[sparseIsRev.length - 1]! - denseIsRev[denseIsRev.length - 1]!)).toBeLessThan(1e-10);
      } finally {
        solverRev.dispose();
      }
    });

    it('recovers from WASM incremental stamping cancellation via full restamp instead of spurious singularity', async () => {
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          // 2x2 diagonal pattern: node 0 has tiny conductance 2**-42, node 1 is 1.0
          // MOSFET with beta=8192 stamped on iter 0 wipes 2**-42 in float64; turning off on iter 1
          // would leave Ax[0]==0 under incremental subtraction unless full-restamp retry recovers it.
          const indptr = new Int32Array([0, 2, 3]);
          const indices = new Int32Array([0, 1, 1]);
          const baseData = new Float64Array([2 ** -42, 0, 1]);
          solver.analyzePattern(2, indptr, indices, baseData);
          const okSetup = solver.setupNrMos({
            nNodes: 2,
            nSize: 2,
            count: 1,
            d: new Int32Array([0]),
            g: new Int32Array([1]),
            s: new Int32Array([-1]),
            b: new Int32Array([-1]),
            pol: new Float64Array([1]),
            vto0: new Float64Array([0.5]),
            beta: new Float64Array([8192]),
            lam: new Float64Array([0]),
            gamma: new Float64Array([0]),
            phi: new Float64Array([0.6]),
            isat: new Float64Array([0]),
            vt: new Float64Array([0.02585]),
            vcrit: new Float64Array([0.6]),
            mosSlots16: new Int32Array([0, 1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]),
            diagSlots: new Int32Array([0, 2]),
          });
          expect(okSetup).toBe(true);
          expect(solver.setNrMosVm(new Float64Array([1.5, 0.0, 0.0, 0.0, 0.0]))).toBe(true);
          const stepZ = new Float64Array([2 ** -42, 0]);
          const initPrevX = new Float64Array([0, 0]);
          const outX = new Float64Array(2);
          const res = solver.solveNrMosStep(baseData, stepZ, initPrevX, null, 0, 20, false, outX, 1e-8);
          expect(res.converged).toBe(true);
          expect(Math.abs(outX[0]! - 1.0)).toBeLessThan(1e-6);
          expect(Math.abs(outX[1]!)).toBeLessThan(1e-12);
        } finally {
          solver.dispose();
        }
      }
    });

    it('invalidates resident MOSFET trial state on failed factorize/numeric/setup calls', async () => {
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          const indptr = new Int32Array([0, 1, 2]);
          const indices = new Int32Array([0, 1]);
          const baseData = new Float64Array([1, 1]);
          const setupValidTrial = (): void => {
            solver.analyzePattern(2, indptr, indices, baseData);
            expect(
              solver.setupNrMos({
                nNodes: 2,
                nSize: 2,
                count: 1,
                d: new Int32Array([0]),
                g: new Int32Array([1]),
                s: new Int32Array([-1]),
                b: new Int32Array([-1]),
                pol: new Float64Array([1]),
                vto0: new Float64Array([0.7]),
                beta: new Float64Array([1e-3]),
                lam: new Float64Array([0]),
                gamma: new Float64Array([0]),
                phi: new Float64Array([0.6]),
                isat: new Float64Array([0]),
                vt: new Float64Array([0.02585]),
                vcrit: new Float64Array([0.6]),
                mosSlots16: new Int32Array([0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]),
                diagSlots: new Int32Array([0, 1]),
              }),
            ).toBe(true);
            expect(solver.setNrMosVm(new Float64Array([0, 0, 0, 0, 0]))).toBe(true);
            const outX = new Float64Array(2);
            const res = solver.solveNrMosStep(baseData, new Float64Array([0, 0]), new Float64Array([0, 0]), null, 1e-12, 20, false, outX);
            expect(res.converged).toBe(true);
          };

          // 1. factorize() throwing on bad indptr length must clear trial
          setupValidTrial();
          expect(() => solver.factorize(2, new Int32Array([0]), indices, baseData)).toThrow();
          expect(solver.commitNrMosVm()).toBe(false);

          // 2. factorizeNumeric() returning false on bad length must clear trial
          setupValidTrial();
          expect(solver.factorizeNumeric(new Float64Array([1]))).toBe(false);
          expect(solver.commitNrMosVm()).toBe(false);

          // 3. factorizeAndSolveNumeric() returning false on bad length must clear trial
          setupValidTrial();
          expect(solver.factorizeAndSolveNumeric(new Float64Array([1]), new Float64Array([0, 0]), new Float64Array(2))).toBe(false);
          expect(solver.commitNrMosVm()).toBe(false);
        } finally {
          solver.dispose();
        }
      }
    });

    it('propagates T-line breakpoints through T#1/T#2 branch CCVS, catches SIN td>0 corners, resists 1ps unrelated neighbor breakpoints, and resets UIC tline history', () => {
      // 1. H-source sensing T1#1 driving T2 (union-find must register T1#1/T1#2)
      const hTlineNet = [
        '* H-source sensing T1#1 driving T2',
        'V1 src 0 PULSE(0 1 1n 10p 10p 100n 200n)',
        'R1 src p1 50',
        'T1 p1 0 p2 0 Z0=50 TD=20n',
        'R2 p2 0 50',
        'H1 x 0 T1#1 100',
        'R3 x p3 50',
        'T2 p3 0 rx 0 Z0=50 TD=79n',
        'R4 rx 0 50',
        '.tran 1n 100n',
        '.end',
      ].join('\n');
      const hPlot = runNativeAnalysis(hTlineNet, '.tran 1n 100n').raw.plots[0]!;
      const hTime = (hPlot.series[0] as { kind: 'real'; data: Float64Array }).data;
      const hRx = (hPlot.series[hPlot.variables.findIndex((v) => v.name.toLowerCase() === 'v(rx)')] as { kind: 'real'; data: Float64Array }).data;
      // Wave enters T1 at 1n (i(T1#1)=10mA -> H1=1V -> 0.5V into matched T2) and arrives at rx at 80n
      const idx85 = Array.from(hTime).findIndex((t) => t >= 85e-9);
      expect(idx85).toBeGreaterThan(0);
      expect(Math.abs(hRx[idx85]! - 0.5)).toBeLessThan(0.02);

      // 2. High-frequency SIN with td > 0 must hit td breakpoint across be/trap/gear
      const sinTdNet = [
        '* High-freq SIN with td>0 phase=90',
        'V1 in 0 SIN(0 1 137meg 1n 1e11 90)',
        'R1 in out 1k',
        '.tran 0.5n 2n',
        '.end',
      ].join('\n');
      for (const method of ['be', 'trap', 'gear'] as const) {
        const res = runNativeAnalysis(sinTdNet, '.tran 0.5n 2n', { method });
        const plot = res.raw.plots[0]!;
        const tArr = (plot.series[0] as { kind: 'real'; data: Float64Array }).data;
        const vOut = (plot.series[plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(out)')] as { kind: 'real'; data: Float64Array }).data;
        const idx1n = Array.from(tArr).findIndex((t) => Math.abs(t - 1e-9) < 1e-12);
        expect(idx1n).toBeGreaterThanOrEqual(0);
        expect(Math.abs(vOut[idx1n]! - 1.0)).toBeLessThan(1e-3);
      }

      // 3. Cascaded T-line with 100V DC + 10uV pulse and unrelated 1ps-adjacent breakpoint
      const cascNet = [
        '* Cascaded T-line 100V DC + 10uV pulse + unrelated 1ps neighbor',
        'V1 s1 0 PWL(0 200 1n 200 1.0001n 200.00002 10n 200.00002)',
        'R1 s1 a 50',
        'T1 a 0 b 0 Z0=50 TD=79n',
        'T2 b 0 rx 0 Z0=50 TD=53n',
        'R2 rx 0 50',
        'V2 aux 0 PWL(0 0 79.999999n 0 80.000001n 1)',
        'R3 aux 0 1k',
        '.tran 1n 140n',
        '.end',
      ].join('\n');
      const cascPlot = runNativeAnalysis(cascNet, '.tran 1n 140n').raw.plots[0]!;
      const cTime = (cascPlot.series[0] as { kind: 'real'; data: Float64Array }).data;
      const cRx = (cascPlot.series[cascPlot.variables.findIndex((v) => v.name.toLowerCase() === 'v(rx)')] as { kind: 'real'; data: Float64Array }).data;
      const idx135 = Array.from(cTime).findIndex((t) => t >= 135e-9);
      expect(idx135).toBeGreaterThan(0);
      // 100V DC + 10uV step arrives at 1n + 79n + 53n = 133n
      expect(Math.abs((cRx[idx135]! - 100) - 10e-6)).toBeLessThan(1e-6);

      // 4. Repeated solveTran with UIC must not leak stale tline history from prior run
      const uicTlineNet = [
        '* Repeated solveTran UIC tline history reset',
        'V1 s 0 PULSE(0 5 0 1n 1n 50n 100n)',
        'R1 s p1 50',
        'T1 p1 0 p2 0 Z0=50 TD=10n',
        'R2 p2 0 50',
        '.end',
      ].join('\n');
      const parsed = parseNativeNetlist(uicTlineNet);
      const circReuse = new NativeCircuit(parsed);
      circReuse.solveTran(30e-9, 1e-9);
      const uicAfter = circReuse.solveTran(5e-9, 1e-9, 'trap', { uic: true });
      const circFresh = new NativeCircuit(parsed);
      const uicFresh = circFresh.solveTran(5e-9, 1e-9, 'trap', { uic: true });
      const p2After = uicAfter.voltages['p2']!;
      const p2Fresh = uicFresh.voltages['p2']!;
      expect(Math.abs(p2After[0]! - p2Fresh[0]!)).toBeLessThan(1e-12);
      expect(Math.abs(p2After[p2After.length - 1]! - p2Fresh[p2Fresh.length - 1]!)).toBeLessThan(1e-12);
    });

    it('Phase 5B-2B: WASM unified Diode+BJT+MOS resident NR kernel matches dense reference under trap & gear2 with dynamic caps and mixed devices', async () => {
      // 1) Sparse Diode (Shockley + Zener BV + Cjo/Tt) + NPN/PNP Gummel-Poon BJT (Vaf/Var/Ikf/Ikr/Ise/Isc + Cje/Cjc/Tf/Tr/Itf/Vtf/Xtf)
      const lines: string[] = [
        '* Phase 5B-2B Diode+BJT Gummel-Poon + dynamic caps parity',
        'Vcc vcc 0 10',
        'Vin n0 0 PULSE(0 5 100n 10n 10n 400n 1u)',
        '.model DFAST D(IS=1e-14 N=1.05 BV=6.2 IBV=1m CJO=2p VJ=0.7 M=0.35 FC=0.5 TT=5n)',
        '.model DNOCAP D(IS=2e-14 N=1.1)',
        '.model QNPN NPN(IS=1e-14 BF=120 BR=4 VAF=80 VAR=25 IKF=0.05 IKR=0.02 ISE=1e-13 NE=1.5 ISC=1e-13 NC=1.6 CJE=3p VJE=0.75 MJE=0.33 CJC=2p VJC=0.75 MJC=0.33 FC=0.5 TF=0.4n TR=8n ITF=0.04 VTF=5 XTF=2)',
        '.model QPNP PNP(IS=1e-14 BF=90 BR=3 VAF=60 VAR=20 IKF=0.04 IKR=0.015 CJE=3p CJC=2p TF=0.5n TR=10n)',
      ];
      // 20 stages -> >60 nodes so sparse WASM path is guaranteed active
      for (let i = 0; i < 20; i++) {
        const inp = `n${i}`;
        const mid = `m${i}`;
        const out = `n${i + 1}`;
        lines.push(`Rb${i} ${inp} b${i} 2k`);
        lines.push(`Rbg${i} b${i} 0 20k`);
        if (i % 2 === 0) {
          lines.push(`Q${i} c${i} b${i} e${i} QNPN`);
          lines.push(`Rc${i} vcc c${i} 1k`);
          lines.push(`Re${i} e${i} 0 330`);
          lines.push(`D${i} c${i} ${mid} DFAST`);
          lines.push(`DZ${i} 0 ${mid} DFAST`);
        } else {
          lines.push(`Q${i} c${i} b${i} e${i} QPNP`);
          lines.push(`Re${i} vcc e${i} 330`);
          lines.push(`Rc${i} c${i} 0 1k`);
          lines.push(`D${i} ${mid} c${i} DNOCAP`);
        }
        lines.push(`Rmid${i} ${mid} 0 10k`);
        lines.push(`Rload${i} ${mid} ${out} 1k`);
        lines.push(`Cload${i} ${out} 0 5p`);
      }
      lines.push('.end');
      const parsed = parseNativeNetlist(lines.join('\n'));

      for (const method of ['trap', 'gear'] as const) {
        const denseCirc = new NativeCircuit(parsed, { denseFastThreshold: 10000 });
        const denseTr = denseCirc.solveTran(1.2e-6, 10e-9, method);
        let simdWave: Float64Array | null = null;
        for (const forceScalar of [false, true]) {
          const solver = await createWasmSolver(undefined, { forceScalar });
          try {
            expect(solver.supportsNrSemiStepKernel).toBe(true);
            let solveCalls = 0;
            let commitCalls = 0;
            const origSolve = solver.solveNrSemiStep.bind(solver);
            const origCommit = solver.commitNrSemiState.bind(solver);
            solver.solveNrSemiStep = ((...args: Parameters<typeof solver.solveNrSemiStep>) => {
              solveCalls++;
              return origSolve(...args);
            }) as typeof solver.solveNrSemiStep;
            solver.commitNrSemiState = ((...args: Parameters<typeof solver.commitNrSemiState>) => {
              commitCalls++;
              return origCommit(...args);
            }) as typeof solver.commitNrSemiState;

            const sparseCirc = new NativeCircuit(parsed, {
              createRealSolver: () => solver,
              ownsSolvers: false,
              denseFastThreshold: 0,
            });
            const sparseTr = sparseCirc.solveTran(1.2e-6, 10e-9, method);
            expect(solver.nrSemiPatternToken).toBeGreaterThan(0);
            expect(solveCalls).toBeGreaterThan(20);
            expect(commitCalls).toBeGreaterThan(20);
            const vDense = denseTr.voltages['n20']!;
            const vSparse = sparseTr.voltages['n20']!;
            expect(vSparse.length).toBe(vDense.length);
            expect(vDense.length).toBeGreaterThan(10);
            for (let k = 0; k < vDense.length; k++) {
              expect(Number.isFinite(vDense[k]!)).toBe(true);
              expect(Number.isFinite(vSparse[k]!)).toBe(true);
              expect(Math.abs(vDense[k]! - vSparse[k]!)).toBeLessThan(2e-3);
            }
            if (!forceScalar) {
              simdWave = Float64Array.from(vSparse);
            } else if (simdWave) {
              for (let k = 0; k < simdWave.length; k++) {
                expect(Math.abs(simdWave[k]! - vSparse[k]!)).toBeLessThan(1e-11);
              }
            }
          } finally {
            solver.dispose();
          }
        }
      }

      // 2) Mixed Diode + BJT + Level-1 MOSFET sparse circuit parity
      const mixLines: string[] = [
        '* Phase 5B-2B Mixed Diode + BJT + Level-1 MOSFET parity',
        'Vdd vdd 0 5',
        'Vin n0 0 PULSE(0 5 50n 5n 5n 200n 500n)',
        '.model D1 D(IS=1e-14 N=1 CJO=1p TT=2n)',
        '.model Q1 NPN(IS=1e-14 BF=100 VAF=100 CJE=1p CJC=0.5p TF=0.3n)',
        '.model NMOS1 NMOS(LEVEL=1 VTO=0.8 KP=200u LAMBDA=0.02 GAMMA=0.3 PHI=0.6)',
        '.model PMOS1 PMOS(LEVEL=1 VTO=-0.8 KP=100u LAMBDA=0.02)',
      ];
      for (let i = 0; i < 18; i++) {
        const inp = `n${i}`;
        const nxt = `n${i + 1}`;
        if (i % 3 === 0) {
          mixLines.push(`Mn${i} ${nxt} ${inp} 0 0 NMOS1 W=10u L=1u`);
          mixLines.push(`Mp${i} ${nxt} ${inp} vdd vdd PMOS1 W=20u L=1u`);
        } else if (i % 3 === 1) {
          mixLines.push(`Rb${i} ${inp} b${i} 2k`);
          mixLines.push(`Q${i} ${nxt} b${i} 0 Q1`);
          mixLines.push(`Rc${i} vdd ${nxt} 1k`);
        } else {
          mixLines.push(`D${i} ${inp} ${nxt} D1`);
          mixLines.push(`Rd${i} ${nxt} 0 2k`);
        }
        mixLines.push(`C${i} ${nxt} 0 2p`);
      }
      mixLines.push('.end');
      const mixParsed = parseNativeNetlist(mixLines.join('\n'));
      const mixDense = new NativeCircuit(mixParsed, { denseFastThreshold: 10000 }).solveTran(600e-9, 5e-9, 'trap');
      const mixSolver = await createWasmSolver();
      try {
        const mixSparseCirc = new NativeCircuit(mixParsed, {
          createRealSolver: () => mixSolver,
          ownsSolvers: false,
          denseFastThreshold: 0,
        });
        const mixSparse = mixSparseCirc.solveTran(600e-9, 5e-9, 'trap');
        expect(mixSolver.nrSemiPatternToken).toBeGreaterThan(0);
        const vMixDense = mixDense.voltages['n18']!;
        const vMixSparse = mixSparse.voltages['n18']!;
        expect(vMixSparse.length).toBe(vMixDense.length);
        for (let k = 0; k < vMixDense.length; k++) {
          expect(Number.isFinite(vMixDense[k]!)).toBe(true);
          expect(Number.isFinite(vMixSparse[k]!)).toBe(true);
          expect(Math.abs(vMixDense[k]! - vMixSparse[k]!)).toBeLessThan(2e-3);
        }
      } finally {
        mixSolver.dispose();
      }
    });

    it('Phase 5B-2B: audit regressions (Zener BV conduction, high-arg expLin, BJT XTF/VTF cross-cap, cap-state preservation after pattern change, and commit/input guards)', async () => {
      // 1) True Zener reverse breakdown conduction + strong BJT XTF/VTF cross-cap + high-arg expLin parity
      const regNet = [
        '* Phase 5B-2B audit regression circuit',
        'Vsrc in 0 PULSE(-12 12 20n 10n 10n 100n 220n)',
        'Rz in znode 1k',
        'DZ 0 znode DZ6V2',
        'Cz znode 0 2p',
        'Vcc vcc 0 10',
        'Vdrive drv 0 PULSE(0 2.5 20n 10n 10n 100n 220n)',
        'Rb drv base 100',
        'Q1 col base 0 QXTF',
        'Rc vcc col 500',
        'Cc col 0 2p',
        'Vhi hi 0 PULSE(0 3 20n 10n 10n 100n 220n)',
        'Rhi hi dhi 10',
        'Dhi dhi 0 DHIARG',
        '.model DZ6V2 D(IS=1e-14 N=1.05 BV=6.2 IBV=1m CJO=2p VJ=0.7 M=0.35 FC=0.5 TT=5n)',
        '.model QXTF NPN(IS=1e-16 BF=100 VAF=60 CJE=2p CJC=1.5p TF=2n TR=10n ITF=5m VTF=1.5 XTF=10)',
        '.model DHIARG D(IS=1e-22 N=1 CJO=1p TT=2n)',
        '.end',
      ].join('\n');
      const regParsed = parseNativeNetlist(regNet);
      const regDense = new NativeCircuit(regParsed, { denseFastThreshold: 10000 }).solveTran(260e-9, 2e-9, 'trap');
      const regSolver = await createWasmSolver();
      try {
        const regSparse = new NativeCircuit(regParsed, {
          createRealSolver: () => regSolver,
          ownsSolvers: false,
          denseFastThreshold: 0,
        }).solveTran(260e-9, 2e-9, 'trap');
        expect(regSolver.nrSemiPatternToken).toBeGreaterThan(0);

        // Verify Zener actually entered reverse breakdown (~ +6.2V on znode when in=+12V, since DZ is 0 -> znode)
        const vZDense = regDense.voltages['znode']!;
        const vZSparse = regSparse.voltages['znode']!;
        expect(Math.max(...Array.from(vZDense))).toBeGreaterThan(5.8);
        expect(Math.max(...Array.from(vZDense))).toBeLessThan(6.8);

        for (const node of ['znode', 'col', 'dhi'] as const) {
          const vd = regDense.voltages[node]!;
          const vs = regSparse.voltages[node]!;
          expect(vs.length).toBe(vd.length);
          for (let k = 0; k < vd.length; k++) {
            expect(Number.isFinite(vd[k]!)).toBe(true);
            expect(Number.isFinite(vs[k]!)).toBe(true);
            expect(Math.abs(vd[k]! - vs[k]!)).toBeLessThan(2e-3);
          }
        }
      } finally {
        regSolver.dispose();
      }

      // 2) Low-level transaction, finiteness, coeff-match, and post-pattern-change cap-state preservation
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          const indptr = new Int32Array([0, 1, 2]);
          const indices = new Int32Array([0, 1]);
          const baseData = new Float64Array([1e-3, 1e-3]);
          solver.analyzePattern(2, indptr, indices, baseData);

          const dInt = new Int32Array([
            0, -1, 0, -1, -1, -1,
            1, -1, 1, -1, -1, -1,
          ]);
          const dDbl = new Float64Array([
            1e-14, 0.02585, 0.6, 0, 0, 0, 0, 0, 0.7, 0.5, 0.5, 0,
            1e-14, 0.02585, 0.6, 0, 0, 0, 1, 2e-12, 0.7, 0.5, 0.5, 5e-9,
          ]);
          expect(solver.setupNrSemi({
            nNodes: 2, nSize: 2, nDiodes: 2, nBjts: 0, nMos: 0,
            dInt, dDbl,
            bInt: new Int32Array(0), bDbl: new Float64Array(0),
            mInt: new Int32Array(0), mDbl: new Float64Array(0),
            diagSlots: new Int32Array([0, 1]),
          })).toBe(true);

          // Non-finite setNrSemiState must fail cleanly
          expect(solver.setNrSemiState(new Float64Array([Number.NaN, 0]), null, null, new Float64Array(6), null)).toBe(false);

          expect(solver.setNrSemiState(new Float64Array([0, 0]), null, null, new Float64Array(6), null)).toBe(true);
          const outX = new Float64Array(2);
          const res = solver.solveNrSemiStep(
            baseData, new Float64Array([1e-3, 1e-3]), new Float64Array([0, 0]),
            null, 1e-12, 40, false, 1e9, 1e9, 0, 0, outX,
          );
          expect(res?.converged).toBe(true);

          // Mismatched integration coeffs on commit must fail without consuming the trial
          const outDI = new Float64Array([999, 999]);
          expect(solver.commitNrSemiState(2e9, 1e9, 0, 0, outDI, null, null)).toBe(false);
          expect(solver.commitNrSemiState(Number.NaN, 1e9, 0, 0, outDI, null, null)).toBe(false);

          // Exact matching coeffs commit succeeds
          expect(solver.commitNrSemiState(1e9, 1e9, 0, 0, outDI, null, null)).toBe(true);
          expect(outDI[0]).toBe(0);
          expect(Number.isFinite(outDI[1]!)).toBe(true);
          expect(Math.abs(outDI[1]!)).toBeGreaterThan(0);

          // Even after an intervening analyzePattern changes pattern_epoch, getNrSemiCapState MUST still recover committed state
          solver.analyzePattern(2, indptr, indices, new Float64Array([2e-3, 2e-3]));
          const recoveredDCap = new Float64Array(6);
          expect(solver.getNrSemiCapState(recoveredDCap, null)).toBe(true);
          expect(recoveredDCap[5]).toBeCloseTo(outDI[1]!, 12);
        } finally {
          solver.dispose();
        }
      }
    });

    it('Phase 5B-2B: WASM semi kernel enforces transaction safety, trial invalidation, and mixed cap/no-cap zeroing', async () => {
      for (const forceScalar of [false, true]) {
        const solver = await createWasmSolver(undefined, { forceScalar });
        try {
          // 2-node diagonal CSC matrix (nnz = 2): node 0 has diode 0 (no cap), node 1 has diode 1 (with cap)
          const indptr = new Int32Array([0, 1, 2]);
          const indices = new Int32Array([0, 1]);
          const baseData = new Float64Array([1e-3, 1e-3]);
          solver.analyzePattern(2, indptr, indices, baseData);

          const dInt = new Int32Array([
            0, -1, 0, -1, -1, -1,
            1, -1, 1, -1, -1, -1,
          ]);
          const dDbl = new Float64Array([
            1e-14, 0.02585, 0.6, 0, 0, 0, 0, 0, 0.7, 0.5, 0.5, 0, // diode 0: no cap
            1e-14, 0.02585, 0.6, 0, 0, 0, 1, 2e-12, 0.7, 0.5, 0.5, 5e-9, // diode 1: has cap
          ]);
          const okSetup = solver.setupNrSemi({
            nNodes: 2,
            nSize: 2,
            nDiodes: 2,
            nBjts: 0,
            nMos: 0,
            dInt,
            dDbl,
            bInt: new Int32Array(0),
            bDbl: new Float64Array(0),
            mInt: new Int32Array(0),
            mDbl: new Float64Array(0),
            diagSlots: new Int32Array([0, 1]),
          });
          expect(okSetup).toBe(true);

          // Commit before solve must fail
          expect(solver.commitNrSemiState(1e9, 1e9, 0, 0, null, null, null)).toBe(false);

          expect(
            solver.setNrSemiState(
              new Float64Array([0, 0]),
              null,
              null,
              new Float64Array([0, 0, 0, 0, 0, 0]),
              null,
            ),
          ).toBe(true);

          const outX = new Float64Array(2);
          const res = solver.solveNrSemiStep(
            baseData,
            new Float64Array([1e-3, 1e-3]),
            new Float64Array([0, 0]),
            null,
            1e-12,
            40,
            false,
            1e9,
            1e9,
            0,
            0,
            outX,
          );
          expect(res?.converged).toBe(true);

          // Commit writes diode 1 current and zeroes diode 0 (no cap) — no stale garbage leak
          const outDI = new Float64Array([999, 999]);
          expect(solver.commitNrSemiState(1e9, 1e9, 0, 0, outDI, null, null)).toBe(true);
          expect(outDI[0]).toBe(0);
          expect(Number.isFinite(outDI[1]!)).toBe(true);
          expect(Math.abs(outDI[1]!)).toBeGreaterThan(0);

          // Second commit without a new solve must fail
          expect(solver.commitNrSemiState(1e9, 1e9, 0, 0, outDI, null, null)).toBe(false);

          // Any intervening real solver call invalidates pending trial
          const res2 = solver.solveNrSemiStep(
            null,
            new Float64Array([1e-3, 1e-3]),
            outX,
            null,
            1e-12,
            40,
            false,
            1e9,
            1e9,
            0,
            0,
            outX,
          );
          expect(res2?.converged).toBe(true);
          expect(solver.factorizeNumeric(new Float64Array([1]))).toBe(false);
          expect(solver.commitNrSemiState(1e9, 1e9, 0, 0, outDI, null, null)).toBe(false);
        } finally {
          solver.dispose();
        }
      }
    });

    it('Phase 5B-2C: WASM resident nr_semi MOSFET dynamic caps (Meyer + overlap + Cbd/Cbs + reverse Vds + gamma + DC OP) matches dense reference under trap & gear', async () => {
      // Build a 16-stage CMOS chain + bidirectional pass-transistor (reverse Vds) + independent bulk (gamma>0) + Diode
      // with full Meyer (tox), overlap (cgso/cgdo/cgbo), and depletion (cbd/cbs/pb/mj/fc) capacitances.
      const lines = [
        '* Phase 5B-2C MOSFET dynamic cap parity test',
        '.model NMOD NMOS (LEVEL=1 VTO=0.7 KP=120u LAMBDA=0.02 GAMMA=0.4 PHI=0.65 TOX=20n CGSO=2e-10 CGDO=2e-10 CGBO=1e-10 CBD=30f CBS=30f PB=0.8 MJ=0.5 FC=0.5 IS=1e-14)',
        '.model PMOD PMOS (LEVEL=1 VTO=-0.7 KP=60u LAMBDA=0.02 GAMMA=0.4 PHI=0.65 TOX=20n CGSO=2e-10 CGDO=2e-10 CGBO=1e-10 CBD=30f CBS=30f PB=0.8 MJ=0.5 FC=0.5 IS=1e-14)',
        '.model NOCAP NMOS (LEVEL=1 VTO=0.7 KP=100u LAMBDA=0.01)',
        '.model D1 D (IS=1e-14 CJO=20f TT=1n)',
        'Vdd vdd 0 5',
        'Vbulk_n bkn 0 -0.5',
        'Vbulk_p bkp 0 5.5',
        'Vin n0 0 PULSE(0 5 5n 1n 1n 20n 40n)',
      ];
      for (let i = 0; i < 16; i++) {
        lines.push(`Mp${i} n${i + 1} n${i} vdd bkp PMOD W=20u L=1u`);
        lines.push(`Mn${i} n${i + 1} n${i} 0 bkn NMOD W=10u L=1u`);
        lines.push(`Cl${i} n${i + 1} 0 40f`);
      }
      // Bidirectional NMOS pass gate (experiences both forward and reverse Vds) + no-cap MOSFET + clamp diode
      lines.push('Mpass n16 vdd pass_out bkn NMOD W=15u L=1u');
      lines.push('Cpass pass_out 0 80f');
      lines.push('Mnocap n_nc n0 0 0 NOCAP W=10u L=1u');
      lines.push('Rnc vdd n_nc 10k');
      lines.push('Dclamp pass_out vdd D1');

      for (const method of ['trap', 'gear'] as const) {
        const netlist = [...lines, '.end'].join('\n');
        const ast = parseNativeNetlist(netlist);
        const rawDense = new NativeCircuit(ast, { denseFastThreshold: 10000 }).solveTran(55e-9, 0.5e-9, method);

        let simdWave: Float64Array | undefined;
        for (const forceScalar of [false, true]) {
          let semiSolveCalls = 0;
          const solver = await createWasmSolver(undefined, { forceScalar });
          const origSolve = solver.solveNrSemiStep!.bind(solver);
          solver.solveNrSemiStep = (...args) => {
            semiSolveCalls++;
            return origSolve(...args);
          };
          try {
            const rawSparse = new NativeCircuit(ast, {
              denseFastThreshold: 0,
              createRealSolver: () => solver,
              ownsSolvers: false,
            }).solveTran(55e-9, 0.5e-9, method);

            expect(semiSolveCalls).toBeGreaterThan(20);
            for (const node of ['n16', 'pass_out', 'n_nc']) {
              const dArr = rawDense.voltages[node]!;
              const sArr = rawSparse.voltages[node]!;
              expect(sArr.length).toBe(dArr.length);
              let maxDiff = 0;
              for (let k = 0; k < dArr.length; k++) {
                expect(Number.isFinite(sArr[k]!)).toBe(true);
                const diff = Math.abs(dArr[k]! - sArr[k]!);
                if (diff > maxDiff) maxDiff = diff;
              }
              expect(maxDiff).toBeLessThan(2e-3);
            }
            const passWave = rawSparse.voltages['pass_out']!;
            if (!forceScalar) {
              simdWave = Float64Array.from(passWave);
            } else if (simdWave) {
              for (let k = 0; k < simdWave.length; k++) {
                expect(Math.abs(simdWave[k]! - passWave[k]!)).toBeLessThan(1e-11);
              }
            }
          } finally {
            solver.dispose();
          }
        }
      }

      // DC OP parity (alpha = 0) on the same capacitive CMOS circuit
      const opNet = [...lines, '.end'].join('\n');
      const opAst = parseNativeNetlist(opNet);
      const opDense = new NativeCircuit(opAst, { denseFastThreshold: 10000 }).solveDc('dc');
      let dcSemiCalls = 0;
      const dcSolver = await createWasmSolver();
      const origDcSolve = dcSolver.solveNrSemiStep!.bind(dcSolver);
      dcSolver.solveNrSemiStep = (...args) => {
        dcSemiCalls++;
        return origDcSolve(...args);
      };
      try {
        const opSparse = new NativeCircuit(opAst, {
          denseFastThreshold: 0,
          createRealSolver: () => dcSolver,
          ownsSolvers: false,
        }).solveDc('dc');
        expect(dcSemiCalls).toBeGreaterThan(0);
        for (const node of ['n16', 'pass_out', 'n_nc']) {
          expect(Math.abs(opDense.voltages[node]! - opSparse.voltages[node]!)).toBeLessThan(1e-6);
        }
      } finally {
        dcSolver.dispose();
      }
    });

    it('routes WASM-nr_semi-eligible circuits by device-family threshold (MOS N>4, Diode/BJT N>12) and guards on solver capability', async () => {
      const solver = await createWasmSolver();
      const origSolve = solver.solveNrSemiStep!.bind(solver);
      let activeTag = '';
      const convergedCounts: Record<string, number> = {};
      solver.solveNrSemiStep = (...args) => {
        const res = origSolve(...args);
        if (res !== null && res.converged) {
          convergedCounts[activeTag] = (convergedCounts[activeTag] ?? 0) + 1;
        }
        return res;
      };
      try {
        // 1) Exact MOS boundary: size=4 (nodes: in, out, vdd + branch: Vdd) stays on JS dense
        activeTag = 'mos4';
        const mos4Net = [
          '* MOS size=4 (current-driven gate, single Vdd branch)',
          '.model NMOD NMOS(Level=1 Vto=0.7 Kp=120u Cgso=200p Cgdo=200p Cbd=20f Cbs=20f)',
          'Vdd vdd 0 3.3',
          'Iin 0 in PULSE(0 3.3m 10n 2n 2n 40n 100n)',
          'Rin in 0 1k',
          'Rd vdd out 1k',
          'Mn out in 0 0 NMOD W=10u L=1u',
          'Cl out 0 50f',
          '.end',
        ].join('\n');
        const cMos4 = new NativeCircuit(parseNativeNetlist(mos4Net), {
          createRealSolver: () => solver,
          ownsSolvers: false,
          denseFastThreshold: 128,
        });
        cMos4.solveTran(100e-9, 1e-9, 'trap');
        expect(cMos4.nodes.length + cMos4.lastBranches.length).toBe(4);
        expect(convergedCounts['mos4'] ?? 0).toBe(0);

        // 2) Exact MOS boundary: size=5 (nodes: in, out, vdd + branches: Vdd, Vin) hits WASM nr_semi
        activeTag = 'mos5';
        const mos5Net = [
          '* Single CMOS inverter size=5',
          '.model NMOD NMOS(Level=1 Vto=0.7 Kp=120u Cgso=200p Cgdo=200p Cbd=20f Cbs=20f)',
          '.model PMOD PMOS(Level=1 Vto=-0.7 Kp=60u Cgso=200p Cgdo=200p Cbd=20f Cbs=20f)',
          'Vdd vdd 0 3.3',
          'Vin in 0 PULSE(0 3.3 10n 2n 2n 40n 100n)',
          'Mn out in 0 0 NMOD W=10u L=1u',
          'Mp out in vdd vdd PMOD W=20u L=1u',
          'Cl out 0 50f',
          '.end',
        ].join('\n');
        const cMos5 = new NativeCircuit(parseNativeNetlist(mos5Net), {
          createRealSolver: () => solver,
          ownsSolvers: false,
          denseFastThreshold: 128,
        });
        cMos5.solveTran(100e-9, 1e-9, 'trap');
        expect(cMos5.nodes.length + cMos5.lastBranches.length).toBe(5);
        expect(convergedCounts['mos5'] ?? 0).toBeGreaterThan(0);

        // 3) Pure Diode boundary: size=7 (<= 12) stays on JS dense; size=14 (> 12) hits WASM nr_semi
        const makeDiodeChain = (stages: number) => {
          const ls = [
            `* ${stages}-stage diode RC chain`,
            '.model D1 D(Is=1e-14 N=1 Cjo=4p)',
            'Vin n0 0 PULSE(0 5 10n 2n 2n 40n 100n)',
          ];
          for (let i = 0; i < stages; i++) {
            ls.push(`R${i} n${i} n${i + 1} 500`);
            ls.push(`C${i} n${i + 1} 0 10p`);
          }
          ls.push(`Dclamp n${stages} 0 D1`);
          ls.push('.end');
          return ls.join('\n');
        };
        activeTag = 'diode7';
        const cDiode7 = new NativeCircuit(parseNativeNetlist(makeDiodeChain(5)), {
          createRealSolver: () => solver,
          ownsSolvers: false,
          denseFastThreshold: 128,
        });
        cDiode7.solveTran(100e-9, 2e-9, 'trap');
        expect(cDiode7.nodes.length + cDiode7.lastBranches.length).toBe(7);
        expect(convergedCounts['diode7'] ?? 0).toBe(0);

        activeTag = 'diode14';
        const cDiode14 = new NativeCircuit(parseNativeNetlist(makeDiodeChain(12)), {
          createRealSolver: () => solver,
          ownsSolvers: false,
          denseFastThreshold: 128,
        });
        cDiode14.solveTran(100e-9, 2e-9, 'trap');
        expect(cDiode14.nodes.length + cDiode14.lastBranches.length).toBe(14);
        expect(convergedCounts['diode14'] ?? 0).toBeGreaterThan(0);

        // 4) Capability guard: custom JS sparse solver without WASM NR kernel + ownsSolvers=false + threshold=128
        // must NOT be pushed onto JS sparse for N=5..64 (must stay on JS dense)
        const baseJsSolver = new DenseSolver();
        let jsSparseFactorCalls = 0;
        const origFactorize = baseJsSolver.factorize.bind(baseJsSolver);
        baseJsSolver.factorize = (...args) => {
          jsSparseFactorCalls++;
          return origFactorize(...args);
        };
        const cCustom = new NativeCircuit(parseNativeNetlist(mos5Net), {
          createRealSolver: () => baseJsSolver,
          ownsSolvers: false,
          denseFastThreshold: 128,
        });
        cCustom.solveTran(100e-9, 1e-9, 'trap');
        expect(jsSparseFactorCalls).toBe(0);
      } finally {
        solver.dispose();
      }
    });

    it('preserves pre-breakpoint timestep monotonicity and tstop-invariance on propagating CMOS inverter chain', async () => {
      const makeInvChain = (stages: number) => {
        const ls = [
          `* CMOS ${stages}-stage inverter chain`,
          '.model NMOD NMOS(Level=1 Vto=0.7 Kp=120u Gamma=0.4 Phi=0.6 Lambda=0.02 Cgso=200p Cgdo=200p Cbd=20f Cbs=20f)',
          '.model PMOD PMOS(Level=1 Vto=-0.7 Kp=60u Gamma=0.4 Phi=0.6 Lambda=0.02 Cgso=200p Cgdo=200p Cbd=20f Cbs=20f)',
          'Vdd vdd 0 3.3',
          'Vin n0 0 PULSE(0 3.3 10n 2n 2n 80n 200n)',
        ];
        for (let i = 0; i < stages; i++) {
          ls.push(`Mn${i} n${i + 1} n${i} 0 0 NMOD W=10u L=1u`);
          ls.push(`Mp${i} n${i + 1} n${i} vdd vdd PMOD W=20u L=1u`);
          ls.push(`Cl${i} n${i + 1} 0 50f`);
        }
        ls.push('.end');
        return ls.join('\n');
      };
      const firstCross = (times: Float64Array, v: Float64Array, thr = 1.65): number => {
        for (let i = 1; i < times.length; i++) {
          if ((v[i - 1]! < thr && v[i]! >= thr) || (v[i - 1]! > thr && v[i]! <= thr)) {
            const f = (thr - v[i - 1]!) / (v[i]! - v[i - 1]!);
            return times[i - 1]! + f * (times[i]! - times[i - 1]!);
          }
        }
        return Number.NaN;
      };
      const ast = parseNativeNetlist(makeInvChain(100));
      const solver = await createWasmSolver();
      // Directly observe internal accepted step sizes around the rising/falling edge breakpoints
      // (t=10n start-of-rise, t=12n end-of-rise while wave propagates, t=92n start-of-fall, t=94n end-of-fall)
      let lastH = 0;
      let lastIsBe = false;
      const recentTrapHs: number[] = [];
      const beTransitions: Array<{ beH: number; preMaxH: number }> = [];
      const origSolve = solver.solveNrSemiStep!.bind(solver);
      const origCommit = solver.commitNrSemiState!.bind(solver);
      solver.solveNrSemiStep = (...args) => {
        const a0 = args[7];
        const b1 = args[10];
        lastIsBe = b1 === 0;
        lastH = (lastIsBe ? 1 : 2) / a0;
        return origSolve(...args);
      };
      solver.commitNrSemiState = (...args) => {
        if (lastIsBe) {
          const preMaxH = recentTrapHs.length > 0 ? Math.max(...recentTrapHs) : 0;
          beTransitions.push({ beH: lastH, preMaxH });
          recentTrapHs.length = 0;
        } else {
          recentTrapHs.push(lastH);
          if (recentTrapHs.length > 16) recentTrapHs.shift();
        }
        return origCommit(...args);
      };
      try {
        const r210 = new NativeCircuit(ast, {
          createRealSolver: () => solver,
          ownsSolvers: false,
          denseFastThreshold: 128,
        }).solveTran(210e-9, 2e-9, 'trap', { tmax: 2e-9 });
        // Expect 4 post-breakpoint BE transitions (10n, 12n, 92n, 94n); at 12n (#1) and 94n (#3)
        // the switching wave is actively propagating at ~5-12ps, so the post-BP BE step must NOT
        // jump upward above the pre-breakpoint controller step size.
        expect(beTransitions.length).toBeGreaterThanOrEqual(4);
        for (const idx of [1, 3]) {
          const tr = beTransitions[idx]!;
          expect(tr.preMaxH).toBeGreaterThan(0);
          expect(tr.preMaxH).toBeLessThan(50e-12);
          expect(tr.beH).toBeLessThanOrEqual(tr.preMaxH * 1.05);
        }

        const r250 = new NativeCircuit(ast, {
          createRealSolver: () => solver,
          ownsSolvers: false,
          denseFastThreshold: 128,
        }).solveTran(250e-9, 2e-9, 'trap', { tmax: 2e-9 });
        const c210 = firstCross(r210.times, r210.voltages['n100']!);
        const c250 = firstCross(r250.times, r250.voltages['n100']!);
        // Physical crossing is ~18.7ns (ngspice 18.75ns / LTspice 18.70ns; on 2ns grid ~19.0ns),
        // NOT ~13ns from post-breakpoint h upward jump; and strictly invariant to tstop with fixed tmax.
        expect(c210).toBeGreaterThan(17.5e-9);
        expect(c210).toBeLessThan(20.0e-9);
        expect(Math.abs(c210 - c250)).toBeLessThan(1e-11);
      } finally {
        solver.dispose();
      }
    });
  });
});
