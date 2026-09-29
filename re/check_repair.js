// 检验 Interceptor hook 是否被 ASProtect 代码校验修复
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;

function hexAt(rva, n) {
  try {
    return Array.from(new Uint8Array(BASE.add(rva).readByteArray(n)))
      .map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
  } catch (e) { return 'err:' + e; }
}

const TARGETS = [0x171084, 0x4b8d20, 0x171a8c];
for (const rva of TARGETS) {
  Interceptor.attach(BASE.add(rva), {
    onEnter: function () { send({ type: 'hit', rva: rva }); }
  });
}

rpc.exports = {
  check: function () {
    const out = {};
    for (const rva of TARGETS) out['tina+' + rva.toString(16)] = hexAt(rva, 12);
    // 对照: 未挂钩处
    out['tina+171200(对照)'] = hexAt(0x171200, 12);
    return out;
  },
  hits: function () { return hitLog; }
};

const hitLog = [];
send({ type: 'info', msg: 'repair-check ready' });
