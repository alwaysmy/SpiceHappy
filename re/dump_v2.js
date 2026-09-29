// dump v2: 捕获 ASProtect 按需解密的每一页 → 累积完整解密镜像
// 原理: 壳解密代码页必先 VirtualProtect 改页属性；hook 它，在属性变化时读页内容
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const MOD_SIZE = Process.getModuleByName('tina.exe').size;
const PAGE = 0x1000;

// rva -> Uint8Array (最新解密内容)
const pages = {};

function inModule(addr) {
  const d = addr.sub(BASE);
  return d.compare(0) > 0 && d.compare(MOD_SIZE) < 0;
}

function snapPage(addr) {
  try {
    const b = addr.readByteArray(PAGE);
    if (b) return new Uint8Array(b);
  } catch (e) { }
  return null;
}

function recordPage(addr) {
  if (!inModule(addr)) return;
  const rva = addr.sub(BASE).toInt32();
  const pageAddr = BASE.add(Math.floor(rva / PAGE) * PAGE);
  const data = snapPage(pageAddr);
  if (data) {
    pages[pageAddr.toString()] = { rva: Math.floor(rva / PAGE) * PAGE, data: data };
  }
}

const pVirtualProtect = Module.getGlobalExportByName('VirtualProtect');
let vpInModule = 0;
Interceptor.attach(pVirtualProtect, {
  onEnter: function (args) {
    this.addr = args[0];
    this.size = args[1].toInt32();
    this.newProt = args[2].toInt32() >>> 0;
  },
  onLeave: function (retval) {
    if (retval.isNull()) return;
    if (!inModule(this.addr)) return;
    vpInModule++;
    // 只关心"即将执行"的页: EXECUTE_READ=0x20 / EXECUTE_READWRITE=0x40 / EXECUTE_WRITECOPY=0x80
    const exec = this.newProt & (0x20 | 0x40 | 0x80);
    if (!exec) return;
    const n = Math.min(this.size, 0x100000);
    for (let off = 0; off < n; off += PAGE) {
      recordPage(this.addr.add(off));
    }
  }
});

// 定期刷盘
let flushCount = 0;
rpc.exports = {
  flush: function () {
    const out = [];
    for (const k in pages) {
      const p = pages[k];
      out.push({ rva: p.rva, hex: Array.from(p.data).map(x => ('0' + x.toString(16)).slice(-2)).join('') });
    }
    (function () { for (const k in pages) delete pages[k]; })();
    flushCount++;
    return { batch: flushCount, vpInModule: vpInModule, pages: out };
  },
  stats: function () {
    return { trackedPages: Object.keys(pages).length, flushCount: flushCount, vpInModule: vpInModule };
  }
};
send({ type: 'info', msg: 'dump-v2 ready (VirtualProtect hook)' });
