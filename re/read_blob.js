'use strict';
rpc.exports = {
  read: function () {
    const BASE = Process.getModuleByName('tina.exe').base;
    const blob = BASE.add(0x16cf3a).readByteArray(32);
    const dec = BASE.add(0x16cfb4).readByteArray(16);
    return {
      blob: Array.from(new Uint8Array(blob)).map(x => ('0' + x.toString(16)).slice(-2)).join(' '),
      decHead: Array.from(new Uint8Array(dec)).map(x => ('0' + x.toString(16)).slice(-2)).join(' ')
    };
  }
};
send({ type: 'info', msg: 'blob-reader ready' });
