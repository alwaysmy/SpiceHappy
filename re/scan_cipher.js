// 轮询扫描全部 rw- 内存，找 TSC 乱码区字节窗（组装后的密文缓冲）
'use strict';
// tsc@0x26f8a 起 24B
const HEX = '2e 59 56 5f 2f 27 27 2a 22 1b 5b 54 4b 2a 27 22 5b 62 65 2e 2c 2b 3f 24';
const seen = {};

recv('scan', function () {
  const ranges = Process.enumerateRangesSync({ protection: 'rw-', coalesce: true });
  let found = 0;
  for (const r of ranges) {
    if (r.size > 512 * 1024 * 1024) continue;
    let matches = [];
    try { matches = Memory.scanSync(r.base, r.size, HEX); } catch (e) { continue; }
    for (const m of matches) {
      const key = m.address.toString();
      if (seen[key]) continue;
      seen[key] = true;
      found++;
      // 上下文 384B
      let ctx = null;
      try { ctx = m.address.sub(64).readByteArray(384); } catch (e) { }
      send({ type: 'hit', addr: key, range: r.base.toString() + '+' + r.size }, ctx);
    }
  }
  send({ type: 'scan-done', newHits: found });
});
send({ type: 'info', msg: 'cipher-scan ready' });
