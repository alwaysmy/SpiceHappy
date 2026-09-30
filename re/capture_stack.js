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
function tryCapture(base, size, source, ctx) {
  if (captured >= MAX_CAPTURES || size <= 0 || size > 128 * 1024 * 1024) return false;
  let buf;
  try { buf = base.readByteArray(size); } catch (e) { return false; }
  if (!buf) return false;
  const BASE = Process.getModuleByName('tina.exe').base;
  const bytes = new Uint8Array(buf);
  // 跳过位图
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return false;
  if (bytes.length > 9 && bytes[1] === 0x54 && bytes[2] === 0x42) return false;
  const byPattern = containsPattern(bytes, PATTERN) >= 0;
  const bySize = size >= SIZE_LO && size <= SIZE_HI;
  if (!byPattern && !bySize) return false;
  // 栈扫描: 找 tina.exe 代码地址（候选返回地址）
  const cands = [];
  try {
    const esp = ctx ? ctx.esp : null;
    if (esp) {
      let sb = null, n = 0x800;
      while (n >= 0x100 && !sb) { try { sb = new Uint8Array(esp.readByteArray(n)); } catch (e) { n >>= 1; } }
      if (!sb) throw new Error('stack unreadable');
      const dv = new DataView(sb.buffer);
      for (let off = 0; off + 4 <= sb.length; off += 4) {
        const v = dv.getUint32(off, true);
        const rva = v - 0x400000;
        if (rva > 0x1000 && rva < 0x666000) cands.push(rva);
      }
    }
  } catch (e) {
    if (captured <= 2) send({ type: 'dbg', msg: String(e), hasCtx: !!ctx, hasEsp: ctx ? !!ctx.esp : false });
  }
  if (captured <= 2) send({ type: 'dbg2', hasCtx: !!ctx, cands: cands.length });
  send({ type: 'capture', source: source, size: size, stack: cands.slice(0, 150) }, buf);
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
    tryCapture(base, size, 'RtlFreeHeap', this.context);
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
    tryCapture(addr, size, 'VirtualFree', this.context);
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

const huntHits = [];
let huntTimer = null;
function huntOnce() {
  const BASE2 = Process.getModuleByName('tina.exe').base;
  for (const vmt of [0x56a440, 0x56a444, 0x56a448, 0x56a43c]) {
    const pat = vmt.toString(16).padStart(8, '0').replace(/(..)(..)(..)(..)/, '$4 $3 $2 $1');
    const ranges = Process.enumerateRanges('rw-');
    for (const r of ranges) {
      if (r.size > 512 * 1024 * 1024) continue;
      let ms = [];
      try { ms = Memory.scanSync(r.base, r.size, pat); } catch (e) { continue; }
      for (const m of ms) {
        const k = m.address.toString();
        if (huntHits.some(h => h.obj === k)) continue;
        try {
          const obj = m.address;
          const keyPtr = obj.add(0x38).readPointer();
          const rounds = obj.add(0x40).readU32();
          const key = keyPtr.readByteArray(32);
          huntHits.push({ vmt: vmt, obj: k, keyPtr: keyPtr.toString(), rounds: rounds,
            key: Array.from(new Uint8Array(key)).map(x => ('0' + x.toString(16)).slice(-2)).join(' ') });
          send({ type: 'hunt-hit', obj: k, rounds: rounds });
        } catch (e) { }
      }
    }
  }
}

// TEA 解密函数自愈 hook: 命中即读 obj 密钥/轮数
const teabListeners = [];
let teabHits = [];
function teabAttach() {
  try {
    const BASE = Process.getModuleByName('tina.exe').base;
    const l = Interceptor.attach(BASE.add(0x16cfb4), {
      onEnter: function () {
        try {
          const obj = this.context.eax;
          const keyPtr = obj.add(0x38).readPointer();
          const rounds = obj.add(0x40).readU32();
          const key = Array.from(new Uint8Array(keyPtr.readByteArray(16))).map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
          const blk = Array.from(new Uint8Array(this.context.edx.readByteArray(8))).map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
          teabHits.push({ key: key, rounds: rounds, blk: blk });
          if (teabHits.length <= 3) send({ type: 'teab', key: key, rounds: rounds, blk: blk });
        } catch (e) { }
      }
    });
    teabListeners.push(l);
    return true;
  } catch (e) { return false; }
}
function teabAlive() {
  const BASE = Process.getModuleByName('tina.exe').base;
  const b = new Uint8Array(BASE.add(0x16cfb4).readByteArray(1))[0];
  return b === 0xe9 || b === 0xeb;
}
if (teabAttach()) {
  setInterval(function () {
    if (!teabAlive()) {
      while (teabListeners.length) { try { teabListeners.pop().detach(); } catch (e) { } }
      teabAttach();
    }
  }, 200);
}
rpc.exports = {
  dumpRanges: function () {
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
  },
  huntStart: function () { if (!huntTimer) huntTimer = setInterval(huntOnce, 120); return true; },
  hits: function () { return huntHits; },
  teab: function () { return teabHits; },
  hunt: function () {
    const BASE = Process.getModuleByName('tina.exe').base;
    const out = [];
    for (const vmt of [0x56a440, 0x56a444, 0x56a448, 0x56a43c]) {
      const pat = vmt.toString(16).padStart(8, '0').replace(/(..)(..)(..)(..)/, '$4 $3 $2 $1');
      const ranges = Process.enumerateRanges('rw-');
      for (const r of ranges) {
        if (r.size > 512 * 1024 * 1024) continue;
        let ms = [];
        try { ms = Memory.scanSync(r.base, r.size, pat); } catch (e) { continue; }
        for (const m of ms) {
          try {
            const obj = m.address;
            const keyPtr = obj.add(0x38).readPointer();
            const rounds = obj.add(0x40).readU32();
            const key = keyPtr.readByteArray(32);
            out.push({ vmt: vmt, obj: obj.toString(), keyPtr: keyPtr.toString(), rounds: rounds,
              key: Array.from(new Uint8Array(key)).map(x => ('0' + x.toString(16)).slice(-2)).join(' ') });
          } catch (e) { }
        }
      }
      if (out.length) break;
    }
    return out;
  }
};
setInterval(huntOnce, 150);
send({ type: 'info', msg: 'capture_full ready' });
