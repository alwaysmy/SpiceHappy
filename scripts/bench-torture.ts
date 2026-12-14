/**
 * Adversarial & Torture Testbench (T01-T10) + Apples-to-Apples Speed Fairness Check.
 *
 * Tests SpiceHappy native against real ngspice-46 and LTspice 24.1.3 on 10 adversarial
 * circuits specifically designed to expose SILENT CORRUPTION ("converges without error
 * yet produces wrong physics") vs EXPLICIT FAIL-CLOSED vs PASS.
 *
 * Usage: npx tsx scripts/bench-torture.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config.js';
import { simulate } from '../src/core/sim/execute.js';

interface TortureCase {
  id: string;
  name: string;
  targetNode: string;
  metric: 'final' | 'max' | 'min' | 'mean' | 'rms' | 'dcGainDb' | 'bw3dB';
  expectMode: 'must-match' | 'match-or-fail-closed';
  tolPct: number;
  tolAbs: number;
  netlist: string;
}

const CASES: TortureCase[] = [
  {
    id: 'T01',
    name: 'Stiff Matrix (1mOhm + 100MOhm, k>1e11)',
    targetNode: 'v(hz_node)',
    metric: 'final',
    expectMode: 'must-match',
    tolPct: 1.0,
    tolAbs: 1e-3,
    netlist: `* T01: Stiff Dynamic Range Matrix
V_bus bus 0 DC 10
R_load bus sh_p 0.999
R_shunt sh_p 0 1e-3
V_ref ref 0 DC 10
R_hz1 ref hz_node 100MEG
R_hz2 hz_node sh_p 100MEG
E_amp out_amp 0 sh_p 0 100
R_amp out_amp 0 1k
D_nl bus d_mid D_STIFF
R_d d_mid 0 10
.model D_STIFF D(IS=1e-14 N=1 RS=0.1)
.dc V_bus 0 10 0.5
.end
`,
  },
  {
    id: 'T02',
    name: 'High-Q LC Tank (Trap Ringing vs BE Damping)',
    targetNode: 'v(tank)',
    metric: 'rms',
    expectMode: 'must-match',
    tolPct: 2.0,
    tolAbs: 0.05,
    netlist: `* T02: High-Q LC Tank Inductive Kickback
I_exc 0 tank PULSE(1 0 1u 1n 1n 1m 2m)
L_tank tank l_mid 10u
R_ser l_mid 0 1e-3
C_tank tank 0 100n
.tran 100n 100u
.end
`,
  },
  {
    id: 'T03',
    name: '10ns Glitch Breakpoint Skipping (No Tmax)',
    targetNode: 'v(peak)',
    metric: 'final',
    expectMode: 'must-match',
    tolPct: 5.0,
    tolAbs: 0.1,
    netlist: `* T03: 10ns Glitch Pulse inside 1ms Transient (No Tmax)
V_glitch in 0 PULSE(0 5 500u 1n 1n 10n 2m)
R_src in d_an 10
D_det d_an peak D_FAST_IDEAL
C_hold peak 0 100p
R_bleed peak 0 100MEG
.model D_FAST_IDEAL D(IS=1e-14 N=1 RS=1)
.tran 10u 1m
.end
`,
  },
  {
    id: 'T04',
    name: 'Switched-Cap Voltage Doubler (Charge Conservation)',
    targetNode: 'v(v_out)',
    metric: 'final',
    expectMode: 'must-match',
    tolPct: 1.0,
    tolAbs: 0.05,
    netlist: `* T04: 2-Phase Unloaded Switched-Cap Voltage Doubler
V_in in 0 DC 2.5
V_clk1 clk1 0 PULSE(5 0 4.5u 10n 10n 5.48u 10u)
V_clk2 clk2 0 PULSE(0 5 5.0u 10n 10n 4.48u 10u)
S1 in n_top clk1 0 SW_IDEAL
S2 n_bot 0 clk1 0 SW_IDEAL
S3 in n_bot clk2 0 SW_IDEAL
S4 n_top v_out clk2 0 SW_IDEAL
C_fly n_top n_bot 10p
C_out v_out 0 100p
R_dcpath v_out 0 100G
.model SW_IDEAL SW(VT=2.5 VH=0.1 RON=10 ROFF=1T)
.tran 100n 1m
.end
`,
  },
  {
    id: 'T05',
    name: 'BJT Switching Miller Cap & Storage Time (CJE/CJC/TF/TR)',
    targetNode: 'v(col)',
    metric: 'mean',
    expectMode: 'match-or-fail-closed',
    tolPct: 3.0,
    tolAbs: 0.1,
    netlist: `* T05: BJT Common-Emitter Switching with Miller & Storage Time
V_cc vcc 0 DC 12
V_in in 0 PULSE(0 5 1u 10n 10n 5u 10u)
R_b in base 10k
R_c vcc col 1k
Q1 col base 0 Q_MILLER
.model Q_MILLER NPN(IS=1e-14 BF=100 CJE=25p CJC=15p VJC=0.75 MJC=0.33 TF=5n TR=50n)
.tran 20n 10u
.end
`,
  },
  {
    id: 'T06',
    name: 'BJT Early Effect VAF=50 Current Mirror',
    targetNode: 'i(v_sweep)',
    metric: 'final',
    expectMode: 'match-or-fail-closed',
    tolPct: 1.0,
    tolAbs: 1e-5,
    netlist: `* T06: BJT Current Mirror with Finite Early Voltage (VAF=50)
V_cc vcc 0 DC 10
I_ref vcc b_node DC 1m
Q1 b_node b_node 0 Q_EARLY
Q2 col2 b_node 0 Q_EARLY
V_sweep col2 0 DC 5
.model Q_EARLY NPN(IS=1e-14 BF=100 VAF=50)
.dc V_sweep 0.5 10 0.5
.end
`,
  },
  {
    id: 'T07',
    name: 'Thermal Dependence (.temp 125 Bandgap PTAT/CTAT)',
    targetNode: 'v(b1)',
    metric: 'final',
    expectMode: 'match-or-fail-closed',
    tolPct: 1.0,
    tolAbs: 2e-3,
    netlist: `* T07: Bandgap Core at 125C
.temp 125
I_q1 0 b1 DC 1m
Q1 b1 b1 0 Q_THERM
I_q2 0 b2 DC 100u
Q2 b2 b2 0 Q_THERM
E_ptat d_vbe 0 b1 b2 1
R_ptat d_vbe 0 100k
.model Q_THERM NPN(IS=1e-14 BF=100 EG=1.11 XTI=3)
.op
.end
`,
  },
  {
    id: 'T08',
    name: 'BJT Schmitt Trigger Hysteresis (Snap-Action)',
    targetNode: 'v(out)',
    metric: 'mean',
    expectMode: 'match-or-fail-closed',
    tolPct: 3.0,
    tolAbs: 0.05,
    netlist: `* T08: Emitter-Coupled BJT Schmitt Trigger
V_cc vcc 0 DC 5
V_in in 0 PWL(0 0 500u 5 1m 0)
R_in in b1 10k
Q1 c1 b1 em Q_SW
Q2 out b2 em Q_SW
R_c1 vcc c1 4.7k
R_c2 vcc out 1k
R_e em 0 470
R_f1 c1 b2 4.7k
R_f2 b2 0 10k
.model Q_SW NPN(IS=1e-14 BF=100)
.tran 1u 1m
.end
`,
  },
  {
    id: 'T09',
    name: 'Symmetric Bistable Latch (.ic Asymmetric Startup)',
    targetNode: 'v(qbar)',
    metric: 'final',
    expectMode: 'must-match',
    tolPct: 2.0,
    tolAbs: 0.1,
    netlist: `* T09: Symmetric Cross-Coupled BJT Bistable Latch with .ic
V_cc vcc 0 DC 5
R_c1 vcc q 2k
R_c2 vcc qbar 2k
R_b1 q b2 10k
R_b2 qbar b1 10k
Q1 q b1 0 Q_LATCH
Q2 qbar b2 0 Q_LATCH
C1 q 0 10p
C2 qbar 0 10p
.model Q_LATCH NPN(IS=1e-14 BF=100)
.ic V(q)=0 V(qbar)=5
.tran 10n 5u
.end
`,
  },
  {
    id: 'T10',
    name: 'MOSFET GAMMA/LAMBDA + AC Miller RHP Zero',
    targetNode: 'v(drain)',
    metric: 'dcGainDb',
    expectMode: 'match-or-fail-closed',
    tolPct: 2.0,
    tolAbs: 0.3,
    netlist: `* T10: Common-Source NMOS with Body Effect, LAMBDA, and AC Miller
V_dd vdd 0 DC 10
V_in in 0 DC 2.5 AC 1
R_g in gate 10k
R_d vdd drain 10k
R_s src 0 1k
M1 drain gate src 0 M_N1 L=1u W=20u
C_m gate drain 10p
C_l drain 0 5p
.model M_N1 NMOS(LEVEL=1 VTO=1.0 KP=100u GAMMA=0.6 PHI=0.7 LAMBDA=0.05 CGDO=2p CGSO=2p CBD=3p CBS=3p)
.ac dec 20 10 100MEG
.end
`,
  },
  {
    id: 'T11',
    name: 'MOSFET Body Diode Clamp (Vd=-1.4V, Vb=0V)',
    targetNode: 'v(d)',
    metric: 'final',
    expectMode: 'must-match',
    tolPct: 2.0,
    tolAbs: 0.05,
    netlist: `* T11: NMOS Reverse Drain Bias (Body Diode Forward Clamping)
V_src in 0 DC -1.4
R_s in d 100
M1 d 0 0 0 M_SW
.model M_SW NMOS(LEVEL=1 VTO=1.5 KP=20m LAMBDA=0.01)
.op
.end
`,
  },
];

function extractMetric(plots: Array<{ variables: Record<string, Record<string, unknown>> }> | undefined, node: string, metric: string): number | null {
  if (!plots) return null;
  for (const p of plots) {
    const vars = p.variables;
    const key = Object.keys(vars).find((k) => k.toLowerCase() === node.toLowerCase());
    if (key) {
      const v = vars[key]?.[metric];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
  }
  return null;
}

async function runSolver(
  solver: 'native' | 'ngspice' | 'ltspice',
  filePath: string,
  cfg: Awaited<ReturnType<typeof loadConfig>>,
): Promise<{ ok: boolean; plots?: Array<{ variables: Record<string, Record<string, unknown>> }>; ms: number; err?: string }> {
  const t0 = performance.now();
  try {
    const res = await simulate({
      circuit: { kind: 'netlist-path', path: filePath },
      solvers: [solver],
      config: cfg,
      timeoutSec: 30,
    });
    const ms = performance.now() - t0;
    const first = res.runs[0];
    if (res.status !== 'ok' || !first?.ok) {
      return { ok: false, ms, err: (first?.error ?? res.warnings.join('; ') ?? 'failed').slice(0, 120) };
    }
    return { ok: true, ms, plots: first.metrics?.plots as never };
  } catch (e) {
    return { ok: false, ms: performance.now() - t0, err: (e as Error).message.slice(0, 120) };
  }
}

async function main() {
  const cfg = await loadConfig();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spicehappy-torture-'));
  console.log('=== SpiceHappy Adversarial & Torture Suite (T01-T11) ===');
  console.log('Verdicts: PASS | FAIL-CLOSED (safe refusal) | SILENT_CORRUPTION (P0!) | CONV_FAIL\n');

  let pass = 0, failClosed = 0, silentCorruption = 0, convFail = 0;

  for (const tc of CASES) {
    const fp = path.join(tmpDir, `${tc.id}.cir`);
    fs.writeFileSync(fp, tc.netlist, 'utf8');

    const fpLt = path.join(tmpDir, `${tc.id}_lt.cir`);
    fs.writeFileSync(fpLt, tc.netlist.replace(/\.end\s*$/i, '.options plotwinsize=0\n.end\n'), 'utf8');

    const natRaw = await runSolver('native', fp, cfg);
    const natOk = natRaw.ok;
    const natVal = natOk ? extractMetric(natRaw.plots, tc.targetNode, tc.metric) : null;
    const natErr = natRaw.err ?? '';
    const natMs = natRaw.ms;

    const ngRaw = await runSolver('ngspice', fp, cfg);
    const ngVal = ngRaw.ok ? extractMetric(ngRaw.plots, tc.targetNode, tc.metric) : null;

    const ltRaw = await runSolver('ltspice', fpLt, cfg);
    const ltVal = ltRaw.ok ? extractMetric(ltRaw.plots, tc.targetNode, tc.metric) : null;

    const refVal = ltVal ?? ngVal;
    let verdict = 'UNKNOWN';
    if (!natOk) {
      if (tc.expectMode === 'match-or-fail-closed') {
        verdict = 'FAIL-CLOSED ✅';
        failClosed++;
      } else {
        verdict = 'CONV_FAIL/REFUSED ❌';
        convFail++;
      }
    } else if (natVal !== null && refVal !== null) {
      const absErr = Math.abs(natVal - refVal);
      const limit = Math.max(tc.tolAbs, (tc.tolPct / 100) * Math.abs(refVal));
      if (absErr <= limit) {
        verdict = 'PASS ✅';
        pass++;
      } else {
        verdict = `SILENT_CORRUPTION 🚨 (err=${absErr.toExponential(2)} > ${limit.toExponential(2)})`;
        silentCorruption++;
      }
    } else {
      verdict = 'MISSING_METRIC ⚠️';
    }

    const fmt = (v: number | null) => (v === null ? 'n/a' : v.toPrecision(5));
    console.log(`${tc.id} | ${tc.name}`);
    console.log(`    ${tc.targetNode}.${tc.metric}: native=${fmt(natVal)} (${natMs.toFixed(1)}ms) | ngspice=${fmt(ngVal)} | ltspice=${fmt(ltVal)}`);
    console.log(`    Verdict: ${verdict}${!natOk ? ` | reason: ${natErr}` : ''}\n`);
  }

  console.log(`Summary: PASS=${pass}, FAIL-CLOSED=${failClosed}, SILENT_CORRUPTION=${silentCorruption}, CONV_FAIL=${convFail}`);

  // Apples-to-apples speed test: 500-node RC ladder, 2000 transient steps (compute-dominated)
  console.log('\n=== Apples-to-Apples Compute Speed Test (N=500 RC Ladder, 2000 steps) ===');
  const lines = ['* 500-stage RC Ladder (compute-dominated)', 'V1 n0 0 PULSE(0 5 1u 100n 100n 500u 1m)'];
  for (let i = 0; i < 500; i++) {
    lines.push(`R${i + 1} n${i} n${i + 1} 100`);
    lines.push(`C${i + 1} n${i + 1} 0 10n`);
  }
  lines.push('.tran 1u 2m');
  lines.push('.end');
  const ladderPath = path.join(tmpDir, 'ladder500.cir');
  fs.writeFileSync(ladderPath, lines.join('\n'), 'utf8');
  const ladderLtPath = path.join(tmpDir, 'ladder500_lt.cir');
  fs.writeFileSync(ladderLtPath, lines.join('\n').replace('.end', '.options plotwinsize=0\n.end'), 'utf8');

  const rNat = await runSolver('native', ladderPath, cfg);
  const vNat = rNat.ok ? extractMetric(rNat.plots, 'v(n500)', 'final') : null;

  const rNg = await runSolver('ngspice', ladderPath, cfg);
  const vNg = rNg.ok ? extractMetric(rNg.plots, 'v(n500)', 'final') : null;

  const rLt = await runSolver('ltspice', ladderLtPath, cfg);
  const vLt = rLt.ok ? extractMetric(rLt.plots, 'v(n500)', 'final') : null;

  console.log(`N=500 RC Ladder (2000 steps):`);
  console.log(`  native  : ${rNat.ms.toFixed(1)} ms | v(n500).final = ${vNat?.toPrecision(5) ?? 'n/a'}`);
  console.log(`  ngspice : ${rNg.ms.toFixed(1)} ms (incl. ~45ms spawn) | v(n500).final = ${vNg?.toPrecision(5) ?? 'n/a'}`);
  console.log(`  ltspice : ${rLt.ms.toFixed(1)} ms (incl. ~450ms spawn) | v(n500).final = ${vLt?.toPrecision(5) ?? 'n/a'}`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
