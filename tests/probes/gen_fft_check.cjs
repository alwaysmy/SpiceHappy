// FFT techniques in LTspice — validate: .four + plotwinsize=0, sinusoid steady state
// (documents docs note with a runnable check)
const fs = require('fs');
const net = [
  '* FFT validation: .four THD on a 1kHz sine through the composite TIA (small-signal linearity)',
  '* (uses OPAx189 composite; sine input current 10pA pk at 1kHz, measured at output)',
  'V18p v18p 0 PWL(0 0 2m 18)',
  'V18n v18n 0 PWL(0 0 2m -18)',
  'V10p v10p 0 DC 10',
  'V10n v10n 0 DC -10',
  'X2 a1out 0 v18p v18n out ADA4700-1',
  'X1 0 sj v10p v10n a1out gdr ADA4530-1',
  'Rf  out sj 100Meg',
  'Cf  out sj 3p',
  'Rb  a1out 0 100k',
  'Dprot1 sj v10p Dprot',
  'Dprot2 v10n sj Dprot',
  '.model Dprot D(IS=1e-12)',
  'Iin 0 sj SIN(0 10p 1k 2.5m 0 0 1)',
  '.include ADI.lib',
  '.options plotwinsize=0',
  '.tran 0 5m 0 0.2u',
  '.four 1k v(out)',
  '.end'
].join('\n');
fs.writeFileSync('D:/WorkDesigns/3_WorkTools/SpiceHappy/examples/tia-ada4530-composite/fft_check.net', net);
console.log('fft_check.net written');
