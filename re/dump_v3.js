// dump v3: 零 hook，定时轮读全模块，捕获"解密待执行"窗口的页内容
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const MOD_SIZE = Process.getModuleByName('tina.exe').size;
const PAGE = 0x1000;

let ticking = null;
let tickCount = 0;

function readAllPages() {
  // 返回 {rva: hexOfPage}，只记录非零页
  const out = {};
  for (let rva = 0; rva < MOD_SIZE; rva += PAGE) {
    try {
      const b = new Uint8Array(BASE.add(rva).readByteArray(PAGE));
      let nz = false;
      for (let i = 0; i < 64; i++) { if (b[i]) { nz = true; break; } }
      if (!nz) continue;
      let hx = '';
      for (let i = 0; i < PAGE; i++) hx += ('0' + b[i].toString(16)).slice(-2);
      out[rva] = hx;
    } catch (e) { /* 不可读页 */ }
  }
  return out;
}

rpc.exports = {
  start: function (intervalMs) {
    if (ticking) return { already: true };
    ticking = setInterval(function () {
      tickCount++;
    }, intervalMs || 300);
    return { started: true };
  },
  tick: function () {
    // 由 python 侧周期调用（比 setInterval 可靠）
    tickCount++;
    return readAllPages();
  },
  stats: function () { return { ticks: tickCount }; }
};
send({ type: 'info', msg: 'dump-v3 ready (poll-read)' });
