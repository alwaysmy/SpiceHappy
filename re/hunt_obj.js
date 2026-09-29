'use strict';
rpc.exports = {
  hunt: function () {
    const BASE = Process.getModuleByName('tina.exe').base;
    const out = [];
    // 解密器类的可能 VMT 值（VA）
    for (const vmt of [0x56a440, 0x56a444, 0x56a448, 0x56a43c]) {
      const pat = vmt.toString(16).padStart(8, '0').replace(/(..)(..)(..)(..)/, '$4 $3 $2 $1');
      const ranges = Process.enumerateRanges('rw-');
      for (const r of ranges) {
        if (r.size > 512 * 1024 * 1024) continue;
        let ms = [];
        try { ms = Memory.scanSync(r.base, r.size, pat); } catch (e) { continue; }
        for (const m of ms) {
          try {
            const obj = m.address;
            const keyPtr = obj.add(0x38).readPointer();
            const rounds = obj.add(0x40).readU32();
            const key = keyPtr.readByteArray(32);
            out.push({
              vmt: vmt, obj: obj.toString(), keyPtr: keyPtr.toString(), rounds: rounds,
              key: Array.from(new Uint8Array(key)).map(x => ('0' + x.toString(16)).slice(-2)).join(' ')
            });
          } catch (e) { }
        }
      }
      if (out.length) break;  // 找到一类即止
    }
    return out;
  }
};
send({ type: 'info', msg: 'object-hunter ready' });
