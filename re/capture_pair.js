// 捕获解密函数 0x4b8d20 的 (输入密文, 输出明文) 配对。
// Delphi register 约定: eax=Self, edx=输入串, ecx=@Result(ansistring)
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const RVA_DECRYPT = 0x4b8d20;

function delphiStr(p) {
  // p 指向字符数据；[p-4]=长度。返回 {len, addr} 或 null
  try {
    const len = p.sub(4).readS32();
    if (len < 0 || len > 16 * 1024 * 1024) return null;
    return { len: len, addr: p };
  } catch (e) { return null; }
}

const target = BASE.add(RVA_DECRYPT);
send({ type: 'info', msg: 'attach ' + target.toString() });

let pairId = 0;

Interceptor.attach(target, {
  onEnter: function (args) {
    this.self = args[0];
    this.inPtr = args[1];
    this.resPtrSlot = args[2];
    this.inLen = -1;
    const s = delphiStr(this.inPtr);
    if (s) {
      this.inLen = s.len;
      const buf = s.addr.readByteArray(Math.min(s.len, 1 << 20));
      send({ type: 'cipher', id: pairId, len: s.len, self: this.self.toString() }, buf);
    } else {
      send({ type: 'cipher-null', id: pairId, raw: this.inPtr.toString() });
    }
  },
  onLeave: function (retval) {
    try {
      const outStrPtr = this.resPtrSlot.readPointer();
      const s = delphiStr(outStrPtr);
      if (s) {
        const buf = s.addr.readByteArray(Math.min(s.len, 4 << 20));
        send({ type: 'plain', id: pairId, len: s.len }, buf);
      } else {
        send({ type: 'plain-null', id: pairId });
      }
    } catch (e) {
      send({ type: 'plain-err', id: pairId, msg: String(e) });
    }
    pairId++;
  }
});
send({ type: 'info', msg: 'hooked OK' });
