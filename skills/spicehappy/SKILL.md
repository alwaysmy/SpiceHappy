---
name: spicehappy
description: Run, validate, optimize, and debug analog/mixed-signal SPICE simulations using SpiceHappy (native TS+WASM engine, LTspice, ngspice, QSPICE, HSPICE, Monte Carlo, and Verilog/SystemVerilog digital-port co-simulation). Use whenever asked to simulate circuits, verify netlists, compare solvers, run Monte Carlo sweeps, or drive analog circuits with Verilog/SV digital testbenches.
---

# SpiceHappy Agent Skill

## 1. Core Principles (Hard Rules)

1. **Never fabricate simulation values**: Every voltage, current, gain, bandwidth, THD, or convergence claim must come directly from an executed SpiceHappy CLI/MCP tool call.
2. **Respect fail-closed defaults**: Never pass `--allow-unsupported-model-params` for deliverable or benchmark runs. If the native engine rejects an unimplemented device/parameter (`S`, `W`, `TABLE`, `Level!=1`, `TEMP!=27`, `.include`/`.lib`), route to `ltspice`, `ngspice`, or `-s auto`.
3. **Prefer structured JSON output**: Pass `--json` on CLI commands that support it (`sim`, `mc`, `sweep`, `compare`, `verilog`, `setup`) or use MCP `sim_run` so metrics, warnings, and comparisons are machine-readable without log-scraping.

## 2. Solver Routing Guide

| Circuit Characteristics | Recommended Solver | Why |
|---|---|---|
| Standard SPICE (`R/C/L/V/I/E/G/F/H/D/Q/M`), `PNP`/`PMOS`, `D(Rs,Cjo,Vj,M,Tt,Fc)`, `Q(Vaf,Nf,Nr)`, `M(Level=1,W,L,Gamma,Phi)`, inline `.subckt`/`X`, `.param`/`{expr}`, affine `E VALUE={a*V(x)+b}`, switching/chopper/LIA | `-s native` or `-s auto` | Zero process-spawn overhead (`1–15 ms`), LTE adaptive transient, 4-stage DC convergence (Newton + `pnjlim`/`fetlim` → Gmin → Source stepping → PTC). |
| External `.include`/`.lib`, complex vendor macromodels with `S`/`W` switches, `TABLE`/`IF`/`LIMIT` behavioral sources (`buf634a`, `ad8330`), BSIM/Level 2+ MOS, `.noise`/`.tf`/`.pz`/`.step`, `.temp ≠ 27`, unsupported `.meas` syntax | `-s ltspice` (preferred), `-s ngspice`, or `-s auto` | Full vendor behavioral & high-order compact model coverage; `-s auto` automatically falls back to external solvers when native cannot handle the circuit or `.meas` cards. |
| Cross-solver accuracy verification | `-s native,ngspice` or `-s native,ltspice` | Automatically computes `comparisonVerdict` and per-variable relative/absolute diffs. |
| HSPICE dialect netlists | `-s hspice` | Runs line-level HSPICE preprocessing and routes to `ngspice`. |

## 3. Essential CLI Workflows

Always invoke via `npm run spicehappy -- <command>` inside the repo (or `spicehappy <command>` when installed globally).

### A. Simulate & Cross-Check

```bash
# Automatic solver routing (uses native when supported, falls back to external solver otherwise)
npm run spicehappy -- sim circuit.net -s auto --json

# Fast native simulation (JSON metrics)
npm run spicehappy -- sim circuit.net -s native --json

# Multi-solver cross-check (native vs ngspice or ltspice)
npm run spicehappy -- sim circuit.net -s native,ngspice --json

# Override analysis card without editing the netlist
npm run spicehappy -- sim circuit.net -s native --analysis ".tran 1u 5m" --json
```

### B. Verilog / SystemVerilog Digital-Port Stimulus Bridge

Annotate digital ports in the SPICE netlist header comments:

```spice
* @digital_top chopper_ctrl
* @digital_port clk input vdd=3.3 tr=5n tf=5n
* @digital_port sel input 2 vdd=3.3 tr=5n tf=5n
```

Then project the digital top module and run SV-driven mixed-signal simulation:

```bash
# 1. Project SPICE @digital_port annotations into a SystemVerilog (or --verilog) top module
npm run spicehappy -- verilog top circuit.net -o digital_top.sv

# 2. Compile & run the Verilog/SV testbench via Icarus Verilog, inject VCD edges as PWL sources, and simulate
npm run spicehappy -- verilog sim circuit.net \
  --tb tb.sv \
  --vhigh 3.3 --vlow 0 --tr 5n --tf 5n \
  -s native --json
```

- Bus ports (e.g. width `2` on `sel`) automatically map to SPICE nodes `sel_0`, `sel_1` (or an explicit `node=<spice_node>` in `@digital_port`).
- Requires `iverilog` + `vvp` on `PATH`.

### C. Fast Native Monte Carlo & Parameter Sweeps

```bash
# Native Latin Hypercube Monte Carlo (zero-clone fast-OP for DC/OP, yield & percentiles)
npm run spicehappy -- mc circuit.net \
  --mc "R1:0.05,C1:0.05" \
  --sampling lhs \
  --distribution normal \
  --runs 200 --seed 7 \
  --measure "v(out):final" \
  --json

# Parameter sweep (native LTspice .step or external expansion)
npm run spicehappy -- sweep examples/sweep/rc_sweep.net \
  --sweep Rval=log:1k:100k:5 \
  -s ngspice --json
```

### D. Repository Regression & Health Check

```bash
# Typecheck + full unit test suite + regression-guard + docs-consistency + showcase check
npm run check

# 35-circuit native vs ngspice/LTspice convergence, accuracy & speed benchmark + 200-run MC
npm run bench:native

# Verify installed solvers (ltspice, ngspice, qspice) and tool paths
npm run spicehappy -- doctor
```

## 4. Convergence & Accuracy Triage Checklist

When a simulation fails to converge or shows solver discrepancy:

1. **Check the error class first**:
   - `unsupported model/instance parameters` or `does not support ...`: not a convergence failure—switch to `-s ltspice`, `-s ngspice`, or `-s auto`.
   - `unknown subcircuit` / `does not load .include`: inline the `.lib`/`.subckt` file or route to an external solver.
2. **DC operating point non-convergence**:
   - Check for floating nodes (e.g., series capacitors with no DC path) or ideal voltage-source/inductor loops.
   - Add `.nodeset v(node)=<guess>` for bistable/latch/oscillator circuits.
3. **Transient switching / ringing discrepancy**:
   - Ensure `tstep` (or `tmax`) resolves the fastest edge (`dt <= tr / 2` and `<= T_sw / 20`).
   - Verify operating voltages stay within real vendor macromodel rails/common-mode limits (e.g., input clamp diodes in op-amp models).
   - Compare steady-state output metrics (`v(out).mean`, `v(out).final`, `v(out).rms`) rather than single-step switching-node spikes.
4. **External solver diagnostics**:
   - Run `npm run spicehappy -- doctor` to verify detected paths for `ltspice`, `ngspice`, and `qspice`.
