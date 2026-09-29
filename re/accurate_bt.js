// 16384B DAC8820 文本缓冲释放瞬间的精确回溯
'use strict';
const PATTERN = 'SUBCKT DAC8820';
const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
let captured = 0;

function containsPattern(bytes, pat) {
  outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
    for (let j = 0; j < pat.length; j++) {
      if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

let BASE = null;
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (captured >= 4) return;
    if (BASE === null) { try { BASE = Process.getModuleByName('tina.exe').base; } catch (e) { return; } }
    const heap = args[0], flags = args[1].toInt32() >>> 0, base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size < 0x1E00 || size > 0x8000) return;
    let buf;
    try { buf = new Uint8Array(base.readByteArray(size)); } catch (e) { return; }
    if (containsPattern(buf, PATTERN) < 0) return;
    captured++;
    // 无创栈扫描: 读栈内存, 找 tina.exe 代码地址作为候选返回地址
    const cands = [];
    try {
      const esp = this.context.esp;
      const stackBytes = new Uint8Array(esp.readByteArray(0x2000));
      const dv = new DataView(stackBytes.buffer);
      for (let off = 0; off + 4 <= stackBytes.length; off += 4) {
        const v = dv.getUint32(off, true);
        const rva = v - 0x400000;
        if (rva > 0x1000 && rva < 0x666000) cands.push(rva);
      }
    } catch (e) { }
    send({ type: 'bt', size: size, stack: cands.slice(0, 120) });
  }
});
send({ type: 'info', msg: 'accurate-bt ready' });
