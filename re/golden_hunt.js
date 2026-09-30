// 密码器对象精确 hunt: 对象头 [obj]=0x569e88 (类 VMT, 运行时实测)
// 命中即读 obj+0x38 → keyPtr(16B) 与 obj+0x40 → rounds
'use strict';
const VMT = 0x569e88;

function hx(b) { return Array.from(new Uint8Array(b)).map(x => ('0' + x.toString(16)).slice(-2)).join(' '); }

rpc.exports = {
  hunt: function () {
    const out = [];
    let ranges = [];
    try { ranges = Process.enumerateRanges('rw-'); } catch (e) { return [{ err: String(e) }]; }
    // 小区优先（Delphi 对象堆通常小块），提高瞬态命中概率
    ranges.sort((a, b) => a.size - b.size);
    const LIMIT = 256 * 1024 * 1024;
    for (const r of ranges) {
      if (r.size > LIMIT) continue;
      const pat = VMT.toString(16).padStart(8, '0').replace(/(..)(..)(..)(..)/, '$4 $3 $2 $1');
      let ms = [];
      try { ms = Memory.scanSync(r.base, r.size, pat); } catch (e) { continue; }
      for (const m of ms) {
        try {
          const obj = m.address;
          const keyPtr = obj.add(0x38).readPointer();
          const rounds = obj.add(0x40).readU32();
          if (rounds < 1 || rounds > 4096) continue;
          const kb = keyPtr.readByteArray(16);
          out.push({ obj: obj.toString(), keyPtr: keyPtr.toString(), rounds: rounds, key: hx(kb) });
          if (out.length >= 12) return out;
        } catch (e) { }
      }
    }
    return out;
  }
};
send({ type: 'info', msg: 'vmt-hunt ready (VMT=0x569e88)' });
