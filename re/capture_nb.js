// 明文捕获时，把该地址前后各 1MB 的内存快照发回（用于离线找密文缓冲）
'use strict';
const PATTERN = 'SUBCKT DAC8820';
const MAX_CAPTURES = 4;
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

function containsAscii(bytes, from, str) {
  const pat = [];
  for (let i = 0; i < str.length; i++) pat.push(str.charCodeAt(i));
  outer: for (let i = from; i + pat.length <= bytes.length; i++) {
    for (let j = 0; j < pat.length; j++) {
      const b = bytes[i + j];
      if (b !== pat[j] && b !== pat[j] - 32) continue outer; // 大小写不敏感
    }
    return i;
  }
  return -1;
}

const RtlSizeHeap = new NativeFunction(Module.getGlobalExportByName('RtlSizeHeap'), 'size_t', ['pointer', 'uint32', 'pointer']);

function tryCapture(base, size, source) {
  if (captured >= MAX_CAPTURES || size <= 0 || size > 128 * 1024 * 1024) return false;
  // 必须是"完整"文本
  let buf;
  try { buf = base.readByteArray(Math.min(size, 262144)); } catch (e) { return false; }
  const bytes = new Uint8Array(buf);
  if (containsPattern(bytes, PATTERN) < 0) return false;
  // 完整性：pattern 之后要有 .ENDS
  const idx = containsPattern(bytes, PATTERN);
  if (idx < 0) return false;
  if (containsAscii(bytes, idx, '.ENDS') < 0) return false;
  captured++;
  send({ type: 'plain', source: source, size: size }, buf);
  // ±1MB 邻域快照（分块发送）
  const W = 1024 * 1024;
  const lo = base.sub(W);
  const total = 2 * W + size;
  send({ type: 'nb-start', addr: lo.toString(), total: total, plainAddr: base.toString() });
  let off = 0;
  const CH = 262144;
  while (off < total) {
    const n = Math.min(CH, total - off);
    try {
      const nb = lo.add(off).readByteArray(n);
      send({ type: 'nb', off: off, len: n }, nb);
    } catch (e) {
      send({ type: 'nb-skip', off: off, len: n });
    }
    off += n;
  }
  send({ type: 'nb-done' });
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

send({ type: 'info', msg: 'neighborhood capture ready' });
