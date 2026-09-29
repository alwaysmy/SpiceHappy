// 验证: (1) 0x4b8d20 的 Interceptor hook 是否被 ASProtect 修复掉
//       (2) 我的环境里 RtlFreeHeap pattern 命中时的回溯是否含 0x5a0d3d
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const TARGET = BASE.add(0x4b8d20);
let hits = 0;

Interceptor.attach(TARGET, {
  onEnter: function () {
    hits++;
    if (hits <= 3) send({ type: 'fn-hit', n: hits });
  }
});

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    const heap = args[0], flags = args[1].toInt32() >>> 0, base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size <= 0 || size > 1 << 20) return;
    let bytes;
    try { bytes = new Uint8Array(base.readByteArray(Math.min(size, 1 << 16))); } catch (e) { return; }
    // 找 'SUBCKT DAC8820'
    const pat = [0x53, 0x55, 0x42, 0x43, 0x4b, 0x54, 0x20, 0x44, 0x41, 0x43];
    outer: for (let i = 0; i + 10 <= bytes.length; i++) {
      for (let j = 0; j < 10; j++) if (bytes[i + j] !== pat[j]) continue outer;
      // 命中: 回溯
      const bt = Thread.backtrace(this.context, Backtracer.FUZZY).map(a => {
        const r = a.sub(BASE);
        return r.compare(0) > 0 && r.compare(0x1e17000) < 0 ? 'tina+' + r.toString(16) : a.toString();
      });
      send({ type: 'free-hit', size: size, bt: bt });
      return;
    }
  }
});

recv('checkbytes', function () {
  const b = new Uint8Array(TARGET.readByteArray(16));
  send({ type: 'bytes', hex: Array.from(b).map(x => ('0' + x.toString(16)).slice(-2)).join(' '), hits: hits });
});

send({ type: 'info', msg: 'verify ready target=' + TARGET.toString() });
