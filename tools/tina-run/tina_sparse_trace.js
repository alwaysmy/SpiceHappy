'use strict';
// Phase 3 / M2 probe: watch the SPICE engine's linear-solve calls.
// Hooks sparse_dll.dll!_SMPcSolve (the only sparse export tina.exe imports)
// and records module-relative caller frames, so the static addresses can be
// looked up in Ghidra (VA = RVA + 0x400000).

const MAX_LOG = 40;
let count = 0;

function where(addr) {
  const m = Process.findModuleByAddress(addr);
  if (!m) return addr.toString();
  return m.name + '+0x' + addr.sub(m.base).toString(16);
}

function hookSparse() {
  const mod = Process.findModuleByName('sparse_dll.dll');
  if (!mod) {
    setTimeout(hookSparse, 200);
    return;
  }
  send({ type: 'module', name: mod.name, base: mod.base.toString(), size: mod.size });

  const solve = mod.findExportByName('_SMPcSolve');
  if (!solve) {
    send({ type: 'error', msg: '_SMPcSolve not found in exports' });
    return;
  }
  send({ type: 'hooked', fn: solve.toString() });

  Interceptor.attach(solve, {
    onEnter(args) {
      count += 1;
      if (count > MAX_LOG) {
        return;
      }
      let stack = [];
      try {
        stack = Thread.backtrace(this.context).map(where);
      } catch (e) {
        stack = ['<backtrace unavailable: ' + e + '>'];
      }
      if (this.returnAddress && (stack.length === 0 || stack[0].indexOf('+0x') < 0)) {
        stack.unshift(where(this.returnAddress));
      }
      send({
        type: 'solve',
        n: count,
        args: [args[0].toUInt32(), args[1].toUInt32(), args[2].toUInt32(), args[3].toUInt32()],
        caller: this.returnAddress ? where(this.returnAddress) : null,
        stack: stack,
      });
    },
    onLeave(retval) {
      if (count <= MAX_LOG) {
        send({ type: 'solve-ret', n: count, ret: retval.toInt32() });
      }
      if (count === MAX_LOG) {
        send({ type: 'note', msg: 'logging cap reached; further calls counted only' });
      }
    },
  });
}

hookSparse();
