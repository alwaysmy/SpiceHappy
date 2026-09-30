'use strict';
rpc.exports = {
  read: function () {
    const BASE = Process.getModuleByName('tina.exe').base;
    const out = {};
    try {
      const clsRef = BASE.add(0x628b64);       // 0x16a8b0 读的类引用全局
      const vmt = ptr(clsRef.readPointer());
      out.vmt = vmt.toString();
      // Delphi VMT: [0]=SelfPtr, 接口表 +4; 但虚方法槽从 VMT 偏移开始
      out.self = ptr(vmt.readPointer()).toString();
      // 读前 0x40 的槽
      out.slots = [];
      for (let i = 0; i < 8; i++) {
        out.slots.push(ptr(vmt.add(i * 4).readPointer()).toString());
      }
      // 类名
      const nameP = ptr(vmt.add(0x20).readPointer());
      try {
        const len = nameP.sub(1).readU8();
        out.className = nameP.readUtf8String(len);
      } catch (e) { out.className = '?'; }
      // 接口表
      const intf = ptr(vmt.add(4).readPointer());
      out.intf = intf.toString();
      if (!intf.isNull()) {
        const cnt = intf.readU32();
        out.intfCount = cnt;
        out.intfVt0 = ptr(intf.add(8).readPointer()).toString();
        out.methods0 = [];
        for (let i = 0; i < 8; i++) {
          out.methods0.push(ptr(ptr(intf.add(8).readPointer()).add(i * 4).readPointer()).toString());
        }
      }
    } catch (e) { out.err = String(e); }
    return out;
  }
};
send({ type: 'info', msg: 'vmt-read ready' });
