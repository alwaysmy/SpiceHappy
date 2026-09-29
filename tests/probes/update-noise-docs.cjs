// update-noise-docs.cjs — rewrite the noise section of the measurement playbook
const fs = require('fs');
const p = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/docs/measurement-playbook.md';
let s = fs.readFileSync(p, 'utf8');

// 1) tool table row
s = s.replace(
  '| **噪声** | `.noise v(out) <src> dec <pts> <f1> <f2>` | `.raw`（含**每个器件**的贡献分量 + `v(onoise)`/`i(inoise)` 总噪声） | `tools/noise-integrate.mjs`：梯形积分 → 总 RMS；spot density 抽取 |',
  '| **噪声** | `.noise v(out) <src> dec <pts> <f1> <f2>` | `.raw`（含**每个器件**的贡献分量 + `v(onoise)`/`i(inoise)` 总噪声） | `tools/noise-report.mjs`：**输出+输入双报告**（spot 密度、积分 RMS、Rf 热噪声地板对比） |'
);

// 2) replace the noise section body
const start = s.indexOf('### 噪声（.noise）');
const end = s.indexOf('### 蒙特卡洛');
if (start < 0 || end < 0) throw new Error('noise section anchors not found');
const replacement = [
  '### 噪声（.noise）——必须双报告：输出噪声 + 等效输入噪声',
  '8. **两个都要报，不能只报输出**（实测教训：606nV/√Hz@1kHz 是输出噪声，',
  '   对 TIA 无意义——关键指标是**等效输入电流噪声 fA/√Hz**，它决定最小可测电流）。',
  '9. 变量命名：`v(onoise)` = 输出噪声密度（V/√Hz，随环路极点滚降）；',
  '   `i(inoise)` = 等效输入电流噪声（A/√Hz，**电流源激励时**）；',
  '   `v(inoise)` = 等效输入电压噪声（电压源激励时）。其余 `v(x1:q1.rc)` 等是',
  '   每器件每类噪声源的分量——用于找主导噪声源。',
  '10. **输入归算噪声的积分必须声明带宽**：过环路极点后其谱密度随频率上升，',
  '    全带积分发散。DC 应用典型取 0.1-10Hz；测量带宽内取信号带。',
  '    输出噪声可以全带积分（它会自然滚降）。',
  '11. **地板校验**：TIA 的输入电流噪声理论地板 = √(4kT/Rf)。实测接近 1.0x 即',
  '    说明运放贡献可忽略、设计在理论极限（本例 100MΩ：12.87 fA/√Hz 理论，',
  '    实测 12.92 fA/√Hz = 1.00x）。',
  '12. 噪声源与参考：`.noise v(out) Iin` 时输入噪声以 Iin 为参考；换电压源参考则',
  '    inoise 变 V/√Hz——报告的物理量取决于激励类型。',
  '',
  ''
].join('\n');
s = s.slice(0, start) + replacement + s.slice(end);

// 3) tool list at bottom
s = s.replace(
  '- `tools/noise-integrate.mjs <raw> <v(onoise)>` —— 噪声积分 + 频点密度',
  '- `tools/noise-report.mjs <raw> [--band lo hi] [--rf R]` —— 输出+输入噪声双报告'
);

fs.writeFileSync(p, s);
console.log('playbook updated');

// 4) example README noise row
const rp = 'D:/WorkDesigns/3_WorkTools/SpiceHappy/examples/tia-ada4530-composite/README.md';
let r = fs.readFileSync(rp, 'utf8');
r = r.replace(
  '| **噪声（.noise）** | ✓ 58µVrms（0.1Hz-1MHz）；谱密度 606nV/√Hz@1kHz，含全器件贡献分解 |',
  '| **噪声（.noise）** | ✓ 输出：57.9µVrms（0.1Hz-1MHz）；**等效输入电流噪声：12.9 fA/√Hz（= 1.00× Rf 热噪声地板，运放贡献可忽略）**；0.1-10Hz 积分 43.3 fArms |'
);
fs.writeFileSync(rp, r);
console.log('example README updated');
