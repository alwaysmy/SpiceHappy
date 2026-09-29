// Frida 17 hook: capture decrypted library buffers from tina.exe
'use strict';

const TARGET = 'SUBCKT DAC8820';
const MAX_CAPTURES = 6;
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

function tryCapture(base, size, source) {
  if (captured >= MAX_CAPTURES || size <= 0 || size > 128 * 1024 * 1024) return false;
  let buf;
  try { buf = base.readByteArray(size); } catch (e) { return false; }
  if (!buf) return false;
  const bytes = new Uint8Array(buf);
  if (containsPattern(bytes, TARGET) < 0) return false;
  send({ type: 'capture', source: source, addr: base.toString(), size: size }, buf);
  captured++;
  return true;
}

// 1) Heap-free hook
const RtlFreeHeapPtr = Module.getGlobalExportByName('RtlFreeHeap');
const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);
Interceptor.attach(RtlFreeHeapPtr, {
  onEnter: function (args) {
    if (captured >= MAX_CAPTURES) return;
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

// 2) VirtualFree hook (large FastMM blocks, MEM_RELEASE)
const VirtualFreePtr = Module.getGlobalExportByName('VirtualFree');
const VirtualQuery = new NativeFunction(Module.getGlobalExportByName('VirtualQuery'), 'size_t', ['pointer', 'pointer', 'size_t']);
Interceptor.attach(VirtualFreePtr, {
  onEnter: function (args) {
    if (captured >= MAX_CAPTURES) return;
    const addr = args[0];
    const freeType = args[2].toInt32();
    if ((freeType & 0x8000) === 0) return;
    const mbi = Memory.alloc(64);
    if (VirtualQuery(addr, mbi, 64) === 0) return;
    let size = Number(mbi.add(12).readULong()); // RegionSize, 32-bit layout
    if (size <= 0 || size > 128 * 1024 * 1024) size = 4 * 1024 * 1024;
    tryCapture(addr, size, 'VirtualFree');
  }
});

// 3) polling scan from Python (catches buffers that never get freed)
recv('scan', function () {
  const hex = TARGET.split('').map(function (c) { return c.charCodeAt(0).toString(16).padStart(2, '0'); }).join(' ');
  const seen = {};
  ['r--', 'rw-'].forEach(function (prot) {
    if (captured >= MAX_CAPTURES) return;
    Process.enumerateRanges(prot).forEach(function (range) {
      if (captured >= MAX_CAPTURES || range.size > 128 * 1024 * 1024) return;
      const key = range.base.toString();
      if (seen[key]) return;
      seen[key] = true;
      try {
        Memory.scan(range.base, range.size, hex, {
          onMatch: function (address) {
            if (captured >= MAX_CAPTURES) return;
            const readSize = 2 * 1024 * 1024;
            try {
              const buf = address.readByteArray(readSize);
              if (!buf) return;
              const bytes = new Uint8Array(buf);
              let end = bytes.length;
              while (end > 256 && bytes[end - 1] === 0) end--;
              send({ type: 'capture', source: 'poll', addr: address.toString(), size: end }, bytes.subarray(0, end).buffer);
              captured++;
            } catch (e) { }
          },
          onComplete: function () { }
        });
      } catch (e) { }
    });
  });
  setTimeout(function () { send({ type: 'scan-done' }); }, 1500);
});
