// Decrypt-site backtrace via RtlFreeHeap (validated capture point)
'use strict';

const PATTERN = 'SUBCKT DAC8820';
const MAX_HITS = 2;
let hits = 0;

const mod = Process.getModuleByName('tina.exe');
send({ type: 'mod', name: mod.name, base: mod.base.toString(), size: mod.size });

function mapToModuleOffset(addr) {
  try {
    const m = Process.findModuleByAddress(addr);
    if (m) return m.name + '+0x' + ptr(addr).sub(m.base).toInt32().toString(16);
  } catch (e) {}
  return addr.toString();
}

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);

Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    if (hits >= MAX_HITS) return;
    const heap = args[0];
    const flags = args[1].toInt32() >>> 0;
    const base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size <= 0 || size > 128 * 1024 * 1024) return;
    try {
      const buf = base.readByteArray(Math.min(size, 262144));
      if (!buf) return;
      const bytes = new Uint8Array(buf);
      outer: for (let i = 0; i + PATTERN.length <= bytes.length; i++) {
        for (let j = 0; j < PATTERN.length; j++) {
          if (bytes[i + j] !== PATTERN.charCodeAt(j)) continue outer;
        }
        const bt = Thread.backtrace(this.context, Backtracer.ACCURATE).map(mapToModuleOffset);
        send({ type: 'hit', addr: base.toString(), size: size, backtrace: bt }, buf);
        hits++;
        return;
      }
    } catch (e) {}
  }
});
