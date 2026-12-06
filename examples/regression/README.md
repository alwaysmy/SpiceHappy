# Regression Netlists (`examples/regression/`)

High-coverage 20-circuit netlist suite for validating native engine convergence, accuracy (cross-checked against LTspice / ngspice), and performance across linear, nonlinear, switching power, switched-capacitor/chopper analog, and convergence-killer topologies. Run with:

```bash
npm run bench:native
```

| # | File | Topology | Analyses | Focus |
|---|------|----------|----------|-------|
| 01 | `01_rlc_bandpass_ac.net` | Series-parallel RLC bandpass filter | `.op`, `.ac` | High-Q resonance, complex MNA |
| 02 | `02_sallen_key_lpf_ac_tran.net` | 2nd-order Sallen-Key active LPF (VCVS) | `.ac`, `.tran` | Active feedback, step overshoot |
| 03 | `03_bjt_diffpair_op_ac.net` | BJT differential pair + tail source | `.op`, `.ac` | Coupled NPN nonlinearity, small-signal AC |
| 04 | `04_bjt_two_stage_ce_cc.net` | Two-stage BJT CE + emitter-follower | `.op`, `.ac` | Multi-stage biasing & loading |
| 05 | `05_nmos_cascode_dc_ac.net` | Stacked NMOS cascode amplifier | `.op`, `.dc`, `.ac` | Stacked MOSFET DC sweep continuation + AC |
| 06 | `06_zener_shunt_regulator_dc.net` | Zener diode shunt regulator | `.op`, `.dc` | Reverse breakdown knee (`bv`/`ibv`) |
| 07 | `07_diode_clamp_clipper_tran.net` | Dual-rail diode clamp / clipper | `.tran` | Repeated forward/reverse junction switching |
| 08 | `08_diode_bridge_rectifier_tran.net` | Full-wave diode bridge + RC ripple filter | `.tran` | Stiff 4-diode floating-bridge commutation |
| 09 | `09_bjt_schmitt_trigger_tran.net` | Coupled BJT Schmitt trigger | `.tran` | Positive-feedback snap-action hysteresis |
| 10 | `10_rc_ladder_10stage_tran_ac.net` | 10-stage RC transmission-line ladder | `.ac`, `.tran` | Multi-node matrix assembly & propagation delay |
| 11 | `11_buck_chopper_tran.net` | 12V→5V Buck DC-DC chopper (NMOS + Schottky + LC) | `.tran` | Hard-switching PWM buck commutation & ripple |
| 12 | `12_boost_converter_tran.net` | 5V→12V Boost switching converter | `.tran` | Inductive kickback & low-side PWM switching |
| 13 | `13_led_buck_driver_tran.net` | 24V constant-current switching LED lamp driver (3x WLED) | `.tran` | High-Vf LED string, buck chopping, current sensing |
| 14 | `14_pwm_chopper_lc_filter_tran.net` | Complementary dual-switch PWM chopper + RC snubber + LC | `.tran` | Half-bridge dead-time clamping & snubber damping |
| 15 | `15_switched_cap_integrator_tran.net` | Two-phase non-overlapping switched-capacitor integrator | `.tran` | $\Phi_1/\Phi_2$ clocks, 4x MOSFET switches, charge transfer |
| 16 | `16_switching_lia_demod_tran.net` | Switching Lock-In Amplifier (LIA) synchronous demodulator | `.tran` | Weak signal in 10x interference, synchronous phase detection |
| 17 | `17_chopper_stabilized_amp_tran.net` | Chopper-stabilized amplifier (modulator + AC amp + demod) | `.tran` | Offset modulation/rejection, dual-chopper ripple filtering |
| 18 | `18_stiff_bjt_latch_converge_dc_tran.net` | Convergence killer #1: cross-coupled BJT bistable latch | `.op`, `.tran` | Multistable positive-feedback DC + snap-action flip |
| 19 | `19_hard_edge_1ns_buck_killer_tran.net` | Convergence killer #2: 1ns ultra-fast hard-edge buck | `.tran` | Extreme 1ns $dv/dt$ inductive commutation (timestep stress) |
| 20 | `20_high_ratio_zener_avalanche_dc.net` | Convergence killer #3: $10^{10}$ impedance span + dual Zener | `.op`, `.dc` | Extreme matrix conditioning & cascaded breakdown knees |
