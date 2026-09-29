// 追踪堆大分配；明文（含 pattern）被 RtlFreeHeap/VirtualFree 释放时，把近期分配快照发回。
// 基于 tina_worker 的成熟做法：RtlSizeHeap 取大小 + 整缓冲字节搜索。
'use strict';
const PATTERN = 'SUBCKT DAC8820';
const SIZE_MIN = 0x400;
const SIZE_MAX = 0x20000;
const KEEP = 400;

function containsPattern(bytes, pat) {
  outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
    for (let j = 0; j < pat.length; j++) {
      if (bytes[i + j] !== pat.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

const recent = [];   // {ptr, size, head(64B hex)}

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);

Interceptor.attach(Module.getGlobalExportByName('RtlAllocateHeap'), {
  onEnter: function (args) { this.size = args[2].toInt32(); },
  onLeave: function (retval) {
    const p = retval;
    if (p.isNull()) return;
    const sz = this.size;
    if (sz < SIZE_MIN || sz > SIZE_MAX) return;
    try {
      const buf = new Uint8Array(p.readByteArray(Math.min(64, sz)));
      let hx = '';
      for (let i = 0; i < buf.length; i++) hx += ('0' + buf[i].toString(16)).slice(-2);
      recent.push({ ptr: p.toString(), size: sz, head: hx });
      if (recent.length > KEEP * 2) recent.splice(0, KEEP);
    } catch (e) { }
  }
});

let captureCount = 0;

function tryCapture(base, size, source) {
  if (captureCount >= 1 || size <= 0 || size > 128 * 1024 * 1024) return false;
  let buf;
  try { buf = base.readByteArray(size); } catch (e) { return false; }
  if (!buf) return false;
  const bytes = new Uint8Array(buf);
  if (containsPattern(bytes, PATTERN) < 0) return false;
  captureCount++;
  send({ type: 'plain', source: source, size: size }, buf);
  send({ type: 'allocs', n: recent.length });
  for (const r of recent) send({ type: 'alloc', ptr: r.ptr, size: r.size, head: r.head });
  return true;
}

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
    if (captureCount >= 1) return;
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

send({ type: 'info', msg: 'alloc-tracker v2 ready' });
