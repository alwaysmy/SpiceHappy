// Stalker transform 插桩: TEA 解密(0x16cfb4)块首插 callout 读密钥
// 不修改原始代码页 → ASProtect 字节还原机制失效
'use strict';
const TARGET_VA = 0x56cfb4;      // TEA 解密函数 VA (RVA 0x16cfb4 + 0x400000)
let keyHits = [];

function onDecryptCall(context) {
  try {
    const obj = context.eax;
    const keyPtr = obj.add(0x38).readPointer();
    const rounds = obj.add(0x40).readU32();
    const key = Array.from(new Uint8Array(keyPtr.readByteArray(16)))
      .map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
    const blk = Array.from(new Uint8Array(context.edx.readByteArray(8)))
      .map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
    const k = key + '|' + rounds;
    if (!keyHits.some(h => h.startsWith(key))) {
      keyHits.push(key + '|' + rounds + '|' + blk);
      send({ type: 'key', key: key, rounds: rounds, blk: blk, n: keyHits.length });
    }
  } catch (e) {
    send({ type: 'key-err', msg: String(e) });
  }
}

rpc.exports = {
  followAll: function () {
    let followed = 0;
    for (const t of Process.enumerateThreads()) {
      try {
        Stalker.follow(t.id, {
          transform: function (iterator) {
            const first = iterator.next();
            if (first.address.toInt32() === TARGET_VA) {
              iterator.putCallout(onDecryptCall);
            }
            iterator.keep();
            let insn;
            while ((insn = iterator.next()) !== null) {
              iterator.keep();
            }
          }
        });
        followed++;
      } catch (e) { }
    }
    return followed;
  },
  keys: function () { return keyHits; }
};
send({ type: 'info', msg: 'stalker-key ready' });
