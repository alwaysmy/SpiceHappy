'use strict';
rpc.exports = {
  dump: function () {
    const out = [];
    for (const r of Process.enumerateRanges('rw-')) {
      if (r.size > 512 * 1024 * 1024) continue;
      out.push({ base: r.base.toString(), size: r.size });
    }
    return out;
  },
  chunk: function (addrStr, off, len) {
    try {
      const b = ptr(addrStr).add(off).readByteArray(len);
      return b ? Array.from(new Uint8Array(b)).map(x => ('0' + x.toString(16)).slice(-2)).join('') : null;
    } catch (e) { return null; }
  }
};
send({ type: 'info', msg: 'dump-all ready' });
