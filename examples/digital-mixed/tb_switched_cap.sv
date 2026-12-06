// SystemVerilog testbench driving the projected SPICE digital top `sc_mixed_top`.
// Generates non-overlapping two-phase clocks (phi1, phi2) and steps a 2-bit DAC code.
`timescale 1ns/1ps

module tb_switched_cap;
  logic phi1;
  logic phi2;
  logic [1:0] code;

  // Instantiate the SPICE-projected digital top module directly:
  sc_mixed_top dut (
    .phi1(phi1),
    .phi2(phi2),
    .code(code)
  );

  initial begin
    phi1 = 1'b0;
    phi2 = 1'b0;
    code = 2'b01; // 1/4 full scale initially

    // Run 30 non-overlapping 20us clock cycles (600us total)
    for (int cyc = 0; cyc < 30; cyc++) begin
      if (cyc == 15) code = 2'b11; // Step DAC code mid-simulation
      // Phase 1: sample (8us high, 2us dead-time)
      phi1 = 1'b1; #8000;
      phi1 = 1'b0; #2000;
      // Phase 2: transfer (8us high, 2us dead-time)
      phi2 = 1'b1; #8000;
      phi2 = 1'b0; #2000;
    end
    $finish;
  end
endmodule
