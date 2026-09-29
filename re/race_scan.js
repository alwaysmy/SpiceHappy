// 开局抢扫: 密文前16B + 明文标记 双模式，找到密文即布 MAM
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const CT_HEX = '53 f4 d1 5e 3c c9 41 e6 2c fe 90 b5 a8 19 99 a6';
const PT_HEX = '2a 20 44 41 43 38 38 32 30 20 28 50 53 70 69 63 65';  // "* DAC8820 (PSpice"

let mamArmedOn = null;

function armMAM(addr) {
  if (mamArmedOn) return;
  const page = addr.and(ptr('0xfffff000'));
  try {
    MemoryAccessMonitor.enable([{ base: page, size: 0x1000 }], {
      onAccess: function (details) {
        const rva = details.from.sub(BASE);
        const inMod = rva.compare(0) > 0 && rva.compare(0x1e17000) < 0;
        send({
          type: 'access', op: details.operation,
          from: inMod ? 'tina+' + rva.toString(16) : details.from.toString(),
          addr: details.address.toString()
        });
        mamArmedOn = null;
        setImmediate(function () { try { armMAM(details.address); } catch (e) { } });
      }
    });
    mamArmedOn = page.toString();
    send({ type: 'mam', page: page.toString() });
  } catch (e) {
    send({ type: 'mam-err', msg: String(e) });
  }
}

function rangesAll() {
  let out = [];
  try { out = out.concat(Process.enumerateRanges('r--')); } catch (e) { }
  try { out = out.concat(Process.enumerateRanges('rw-')); } catch (e) { }
  try { out = out.concat(Process.enumerateRanges('r-x')); } catch (e) { }
  return out;
}

const seenCT = new Set();
const seenPT = new Set();

function scanOnce() {
  const ranges = rangesAll();
  let newCT = 0, newPT = 0;
  for (const r of ranges) {
    if (r.size > 1024 * 1024 * 1024) continue;
    try {
      for (const m of Memory.scanSync(r.base, r.size, CT_HEX)) {
        const k = m.address.toString();
        if (!seenCT.has(k)) {
          seenCT.add(k);
          newCT++;
          send({ type: 'ct-found', addr: k, prot: r.protection });
          armMAM(m.address);
        }
      }
    } catch (e) { }
    try {
      for (const m of Memory.scanSync(r.base, r.size, PT_HEX)) {
        const k = m.address.toString();
        if (!seenPT.has(k)) {
          seenPT.add(k);
          newPT++;
          if (newPT <= 3) send({ type: 'pt-found', addr: k, prot: r.protection });
        }
      }
    } catch (e) { }
  }
  return { newCT: newCT, newPT: newPT };
}

rpc.exports = {
  scan: scanOnce,
  state: function () { return { ct: seenCT.size, pt: seenPT.size, mam: mamArmedOn }; }
};
send({ type: 'info', msg: 'race-scanner ready' });
