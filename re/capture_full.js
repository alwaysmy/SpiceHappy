// 完整明文捕获：RtlFreeHeap + VirtualFree + 主动内存扫描（轮询），等 .ENDS 完整块
'use strict';
const PATTERN = 'SUBCKT DAC8820';
const MAX_CAPTURES = 30;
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

const SIZE_LO = 8000;
const SIZE_HI = 17000;
function tryCapture(base, size, source) {
  if (captured >= MAX_CAPTURES || size <= 0 || size > 128 * 1024 * 1024) return false;
  let buf;
  try { buf = base.readByteArray(size); } catch (e) { return false; }
  if (!buf) return false;
  const bytes = new Uint8Array(buf);
  // 跳过位图
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return false;
  if (bytes.length > 9 && bytes[1] === 0x54 && bytes[2] === 0x42) return false;
  const byPattern = containsPattern(bytes, PATTERN) >= 0;
  const bySize = size >= SIZE_LO && size <= SIZE_HI;
  if (!byPattern && !bySize) return false;
  send({ type: 'capture', source: source, size: size }, buf);
  captured++;
  return true;
}

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(Module.getGlobalExportByName('RtlFreeHeap'), {
  onEnter: function (args) {
    const heap = args[0];
    const flags = args[1].toInt32() >>> 0;
    const base = args[2];
    if (base.isNull()) return;
    let size = 0;
    try { size = Number(RtlSizeHeap(heap, flags, base)); } catch (e) { return; }
    if (size <= 0 || size > 128 * 1024 * 1024) return;
    tryCapture(base, size, 'RtlFreeHeap');
  }
});

const VirtualQuery = new NativeFunction(Module.getGlobalExportByName('VirtualQuery'), 'size_t', ['pointer', 'pointer', 'size_t']);
Interceptor.attach(Module.getGlobalExportByName('VirtualFree'), {
  onEnter: function (args) {
    if (captured >= MAX_CAPTURES) return;
    const addr = args[0];
    const freeType = args[2].toInt32();
    if ((freeType & 0x8000) === 0) return;
    const mbi = Memory.alloc(64);
    if (VirtualQuery(addr, mbi, 64) === 0) return;
    let size = Number(mbi.add(12).readULong());
    if (size <= 0 || size > 128 * 1024 * 1024) size = 4 * 1024 * 1024;
    tryCapture(addr, size, 'VirtualFree');
  }
});

// 主动扫描：私有可写内存里找 pattern（生产同款兜底）
const patternHex = PATTERN.split('').map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ');
const seen = {};
recv('scan', function () {
  if (captured >= MAX_CAPTURES) return;
  const ranges = Process.enumerateRangesSync({ protection: 'rw-', coalesce: true });
  for (const r of ranges) {
    if (r.size > 256 * 1024 * 1024) continue;
    const matches = Memory.scanSync(r.base, r.size, patternHex);
    for (const m of matches) {
      const key = m.address.toString();
      if (seen[key]) continue;
      seen[key] = true;
      tryCapture(m.address, 65536, 'scan');
    }
  }
});

send({ type: 'info', msg: 'capture_full ready' });
