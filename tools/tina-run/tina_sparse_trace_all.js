'use strict';
// Phase 3 / M2 probe (all sparse exports): record the first few calls of every
// sparse_dll export with a module-relative stack, plus per-function counters.
// Module-relative offsets are RVAs (Ghidra VA = RVA + 0x400000).

const MAX_STACKS_PER_FN = 3;
const EXPORTS = [
  '_SMPcSolve', '_SMPcLUfac', '_SMPcReorder', '_SMPsolve', '_SMPluFac',
  '_SMPreorder', '_SMPpreOrder', '_SMPmakeElt', '_SMPclear', '_SMPdestroy',
  '_SMPnewMatrix',
];

const counts = Object.create(null);

function where(addr) {
  const m = Process.findModuleByAddress(addr);
  if (!m) return addr.toString();
  return m.name + '+0x' + addr.sub(m.base).toString(16);
}

function hookAll() {
  const mod = Process.findModuleByName('sparse_dll.dll');
  if (!mod) {
    setTimeout(hookAll, 200);
    return;
  }
  send({ type: 'module', base: mod.base.toString(), size: mod.size });

  let hooked = 0;
  for (const name of EXPORTS) {
    const fn = mod.findExportByName(name);
    if (!fn) {
      send({ type: 'missing', fn: name });
      continue;
    }
    hooked += 1;
    counts[name] = 0;
    Interceptor.attach(fn, {
      onEnter(args) {
        counts[name] += 1;
        if (counts[name] > MAX_STACKS_PER_FN) {
          return;
        }
        let stack = [];
        try {
          stack = Thread.backtrace(this.context).map(where).slice(0, 10);
        } catch (e) {
          stack = ['<backtrace failed: ' + e + '>'];
        }
        send({
          type: 'call',
          fn: name,
          n: counts[name],
          caller: this.returnAddress ? where(this.returnAddress) : null,
          stack: stack,
        });
      },
    });
  }
  send({ type: 'hooked-all', count: hooked });

  setInterval(() => {
    send({ type: 'counts', counts: counts });
  }, 4000);
}

hookAll();
