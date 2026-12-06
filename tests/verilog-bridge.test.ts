import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractDigitalTopFromNetlist,
  generateDigitalTopModule,
  injectDigitalPwlIntoNetlist,
  parseVcd,
  runVerilogStimulus,
  vcdToSpicePwl,
} from '../src/core/digital/verilog-bridge.js';
import { runNativeAnalysis } from '../src/core/native/analyze.js';

function hasIcarusVerilog(): boolean {
  try {
    execFileSync('iverilog', ['-V'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

describe('verilog / SystemVerilog digital-port bridge', () => {
  it('extracts @digital_top and @digital_port directives and generates SV/Verilog top stubs', () => {
    const netlist = `* Mixed-signal circuit
* @digital_top buck_ctrl
* @digital_port pwm input 1 vhigh=5 vlow=0 tr=15n tf=15n
* @digital_port gain_sel input 3 node=gain vhigh=3.3 vlow=0
Vdd vdd 0 12
.end
`;
    const top = extractDigitalTopFromNetlist(netlist);
    expect(top.moduleName).toBe('buck_ctrl');
    expect(top.ports).toHaveLength(2);
    expect(top.ports[0]).toMatchObject({ name: 'pwm', direction: 'input', width: 1, vHigh: 5, vLow: 0 });
    expect(top.ports[0]!.tr).toBeCloseTo(15e-9, 15);
    expect(top.ports[0]!.tf).toBeCloseTo(15e-9, 15);
    expect(top.ports[1]).toMatchObject({ name: 'gain_sel', direction: 'input', width: 3, spiceNode: 'gain', vHigh: 3.3 });

    const svCode = generateDigitalTopModule(top, { syntax: 'sv' });
    expect(svCode).toContain('module buck_ctrl (');
    expect(svCode).toContain('input logic pwm,');
    expect(svCode).toContain('input logic [2:0] gain_sel');

    const vCode = generateDigitalTopModule(top, { syntax: 'verilog' });
    expect(vCode).toContain('input wire pwm,');
    expect(vCode).toContain('input wire [2:0] gain_sel');
  });

  it('parses VCD scalar and multi-bit bus transitions into strictly monotonic SPICE PWL sources', () => {
    const sampleVcd = `$timescale 1ns $end
$scope module tb $end
$scope module dut $end
$var wire 1 ! clk $end
$var wire 2 " code [1:0] $end
$upscope $end
$upscope $end
$enddefinitions $end
#0
0!
b01 "
#1000
1!
b10 "
#2000
0!
b11 "
`;
    const vcd = parseVcd(sampleVcd);
    expect(vcd.timescaleSec).toBe(1e-9);
    expect(vcd.endTimeSec).toBeCloseTo(2e-6, 12);

    const { sources, warnings } = vcdToSpicePwl(
      vcd,
      [
        { name: 'clk', width: 1, vHigh: 5, vLow: 0, tr: 10e-9, tf: 10e-9 },
        { name: 'code', width: 2, spiceNode: 'dac', vHigh: 3.3, vLow: 0, tr: 10e-9, tf: 10e-9 },
      ],
      { moduleName: 'dut' },
    );
    expect(warnings).toEqual([]);
    expect(sources.map((s) => s.node)).toEqual(['clk', 'dac_0', 'dac_1']);

    // Check strict timestamp monotonicity on every generated PWL source
    for (const s of sources) {
      for (let i = 1; i < s.points.length; i++) {
        expect(s.points[i]![0]).toBeGreaterThan(s.points[i - 1]![0]);
      }
    }

    const injected = injectDigitalPwlIntoNetlist('* test\nR1 clk 0 1k\n.end\n', sources);
    expect(injected).toContain('V_DIG_CLK clk 0 PWL(');
    expect(injected).toContain('V_DIG_DAC_0 dac_0 0 PWL(');
    expect(injected).toContain('V_DIG_DAC_1 dac_1 0 PWL(');
    expect(injected.indexOf('V_DIG_CLK')).toBeLessThan(injected.indexOf('.end'));
  });

  it.skipIf(!hasIcarusVerilog())(
    'compiles real SystemVerilog testbench with iverilog/vvp and runs mixed-signal native SPICE transient',
    async () => {
      const root = path.resolve(import.meta.dirname, '..');
      const netlistPath = path.join(root, 'examples', 'digital-mixed', 'switched_cap_mixed.net');
      const tbPath = path.join(root, 'examples', 'digital-mixed', 'tb_switched_cap.sv');
      const netlist = await readFile(netlistPath, 'utf8');

      const stim = await runVerilogStimulus({
        netlist,
        testbenchPath: tbPath,
      });

      expect(stim.top.moduleName).toBe('sc_mixed_top');
      expect(stim.sources.map((s) => s.node)).toEqual(['phi1', 'phi2', 'dac_0', 'dac_1']);
      expect(stim.warnings).toEqual([]);

      // Simulate the SV-driven mixed-signal netlist on the native engine!
      const sim = runNativeAnalysis(stim.netlist, '.tran 2u 600u');
      const plot = sim.raw.plots[0]!;
      const voutIdx = plot.variables.findIndex((v) => v.name.toLowerCase() === 'v(vout)');
      expect(voutIdx).toBeGreaterThanOrEqual(0);
      const vout = plot.series[voutIdx]!.data as Float64Array;

      // Early sample (~100us, code=2'b01) should charge toward ~0.825V,
      // late sample (600us, after stepping to code=2'b11 at 300us) should rise well above 1.8V.
      const midVal = vout[Math.floor(vout.length * 0.45)]!;
      const endVal = vout[vout.length - 1]!;
      expect(midVal).toBeGreaterThan(0.45);
      expect(midVal).toBeLessThan(1.1);
      expect(endVal).toBeGreaterThan(1.4);
      expect(endVal).toBeGreaterThan(midVal + 0.8);
    },
    30_000,
  );
});
