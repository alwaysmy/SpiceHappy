// 定位密文在内存的位置 + MAM 抓读取者
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const CT_HEX = '53 f4 d1 5e 3c c9 41 e6 2c fe 90 b5 a8 19 99 a6';  // DAC882X.lib 密文前16B
const seen = new Set();
let mamArmed = false;
let mamRange = null;

function armMAM(addr) {
  if (mamArmed) return;
  const page = addr.and(ptr(0xfffff000));
  try {
    MemoryAccessMonitor.enable([{ base: page, size: 0x1000 }], {
      onAccess: function (details) {
        const from = details.from;
        const rva = from.sub(BASE);
        send({
          type: 'access',
          op: details.operation,
          from: from.toString(),
          fromRva: rva.compare(0) > 0 && rva.compare(0x2000000) < 0 ? 'tina+' + rva.toString(16) : from.toString(),
          addr: details.address.toString()
        });
        // 重挂（MAM 一次性）
        mamArmed = false;
        setImmediate(function () { armMAM(details.address); });
      }
    });
    mamArmed = true;
    mamRange = page.toString();
    send({ type: 'mam', page: page.toString() });
  } catch (e) {
    send({ type: 'mam-err', msg: String(e) });
  }
}

function scanOnce() {
  let ranges = Process.enumerateRanges('r--');
  try { ranges = ranges.concat(Process.enumerateRanges('rw-')); } catch (e) {}
  for (const r of ranges) {
    if (r.size > 512 * 1024 * 1024) continue;
    let matches = [];
    try { matches = Memory.scanSync(r.base, r.size, CT_HEX); } catch (e) { continue; }
    for (const m of matches) {
      const key = m.address.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      send({ type: 'found', addr: key, prot: r.protection, rangeSize: r.size });
      armMAM(m.address);
    }
  }
}

rpc.exports = { scan: scanOnce };
send({ type: 'info', msg: 'cipher-locate ready' });
