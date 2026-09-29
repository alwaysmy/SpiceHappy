// find_decrypt_fn.js —— 直调路线的第一步：定位 TINA 内部解密函数的入口地址
//
// 思路：解密缓冲（16KB 含 SUBCKT 文本）在 RtlFreeHeap 被释放时抓调用栈，
// 栈上的 tina.exe 地址就是解密调用链。找到后可直接 CallExport/CallNative 调用它，
// 用参数传入任意加密 .LIB → 完全绕过 GUI。
'use strict';

const PATTERN = 'SUBCKT DAC8820';
let hit = 0;

function mod(addr) {
  try {
    const m = Process.findModuleByAddress(addr);
    if (m && m.name === 'tina.exe') return 'tina.exe+0x' + ptr(addr).sub(m.base).toInt32().toString(16);
    if (m) return m.name;
  } catch (e) {}
  return addr.toString();
}

const ntdll = Process.getModuleByName('ntdll.dll');
const RtlSizeHeap = new NativeFunction(ntdll.getExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);

Interceptor.attach(ntdll.getExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (hit >= 1) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(args[0], args[1].toInt32() >>> 0, args[2])); } catch (e) { return; }
    if (size < 8192 || size > 65536) return;
    try {
      const buf = args[2].readByteArray(Math.min(size, 65536));
      const bytes = new Uint8Array(buf);
      const pat = PATTERN;
      outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
        for (let j = 0; j < pat.length; j++) if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
        // 命中：抓调用栈
        const bt = Thread.backtrace(this.context, Backtracer.ACCURATE).map(mod);
        send({ type: 'decrypt-site', size: size, backtrace: bt });
        hit++;
        return;
      }
    } catch (e) {}
  }
});

send({ type: 'ready' });
