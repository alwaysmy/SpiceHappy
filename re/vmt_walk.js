// 运行时 VMT 行走: 解密器类 → 类名 → 接口表 → 解密方法地址 → 方法字节
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;

function rd32(va) { return va.readU32(); }
function cstr(va, n) { try { return va.readUtf8String(n); } catch (e) { return '<err>'; } }

function pstr(va) {
  // Delphi 短字符串: [len][chars...]
  try {
    const len = va.readU8();
    if (len > 200) return '<bad>';
    return va.add(1).readUtf8String(len);
  } catch (e) { return '<err>'; }
}

function doWalk() {
  const out = { steps: [] };
  try {
    const clsGlobal = BASE.add(0x628b64);  // 解密器类全局（0x16a8b0 getter 的源）
    const vmt = ptr(rd32(clsGlobal));
    out.vmt = vmt.toString();
    out.steps.push('vmt=' + vmt.toString());
    if (vmt.isNull()) return out;
    const namePtr = ptr(rd32(vmt.add(0x20)));
    out.className = pstr(namePtr);
    const intfTable = ptr(rd32(vmt.add(4)));
    out.intfTable = intfTable.toString();
    if (!intfTable.isNull()) {
      const cnt = rd32(intfTable);
      out.intfCount = cnt;
      out.interfaces = [];
      for (let e = 0; e < Math.min(cnt, 8); e++) {
        const vt = ptr(rd32(intfTable.add(8 + e * 12)));
        const ioff = rd32(intfTable.add(12 + e * 12));
        const entry = { vtable: vt.toString(), ioffset: ioff, methods: [] };
        if (!vt.isNull()) {
          for (let k = 0; k < 8; k++) {
            entry.methods.push(ptr(rd32(vt.add(k * 4))).toString());
          }
        }
        out.interfaces.push(entry);
      }
      const vt0 = ptr(rd32(intfTable.add(8)));
      const meth = ptr(rd32(vt0.add(0xc)));
      out.decryptMethod = meth.toString();
      out.methodBytes = Array.from(new Uint8Array(meth.readByteArray(96)))
        .map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
    }
    const keyGlobal = BASE.add(0x664318);
    try {
      out.keyGlobal = Array.from(new Uint8Array(keyGlobal.readByteArray(16)))
        .map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
    } catch (e) { out.keyGlobal = 'err:' + e; }
  } catch (e) {
    out.error = String(e);
  }
  return out;
}

rpc.exports = {
  walk: doWalk
};
send({ type: 'info', msg: 'vmt-walker ready (rpc)' });
