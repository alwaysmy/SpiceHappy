// 自愈 hook + Stalker 跟踪解密入口（v2: 稳定汇聚点 + 工厂 onLeave 读 vtable）
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;

const WATCH = {
  0x170bfc: 'decryptor-factory',
  0x171858: 'wizard-name',
  0x171a8c: 'wizard-compare'
};

const listeners = {};
const hitLog = [];

function isHookAlive(rva) {
  const b = new Uint8Array(BASE.add(rva).readByteArray(1))[0];
  return b === 0xe9 || b === 0xeb;
}

function attachOne(rva, name) {
  try {
    const l = Interceptor.attach(BASE.add(rva), {
      onEnter: function () {
        const rec = {
          rva: rva, name: name,
          eax: this.context.eax.toString(16),
          edx: this.context.edx.toString(16),
          ecx: this.context.ecx.toString(16)
        };
        hitLog.push(rec);
        if (hitLog.length <= 20) send({ type: 'hit', rec: rec });
      },
      onLeave: function (ret) {
        if (rva !== 0x170bfc) return;
        try {
          const obj = ptr(ret.toString());
          const vtable = ptr(obj.readPointer());
          const m = ptr(vtable.add(0xc).readPointer());
          send({ type: 'factory-result', obj: obj.toString(), vtable: vtable.toString(), method: m.toString() });
        } catch (e) {
          send({ type: 'factory-err', msg: String(e) });
        }
      }
    });
    listeners[rva] = l;
    return true;
  } catch (e) {
    return false;
  }
}

for (const rvaS in WATCH) {
  attachOne(parseInt(rvaS), WATCH[rvaS]);
}

// 自愈循环
setInterval(function () {
  for (const rvaS in WATCH) {
    const rva = parseInt(rvaS);
    if (!isHookAlive(rva)) {
      if (listeners[rva]) {
        try { listeners[rva].detach(); } catch (e) { }
      }
      const ok = attachOne(rva, WATCH[rvaS]);
      send({ type: 'rearm', rva: rva, ok: ok });
    }
  }
}, 200);

rpc.exports = {
  hits: function () { return hitLog; }
};
send({ type: 'info', msg: 'selfheal-hooks v2 ready' });
