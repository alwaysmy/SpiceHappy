// 记录 16KB 上下堆分配的返回地址（找解密输出缓冲的分配点）
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const sites = {};   // retaddr rva -> count
let total = 0;

Interceptor.attach(Module.getGlobalExportByName('RtlAllocateHeap'), {
  onEnter: function (args) {
    this.size = args[2].toInt32();
  },
  onLeave: function (retval) {
    if (retval.isNull()) return;
    const sz = this.size;
    if (sz < 0x2800 || sz > 0x8000) return;   // 10KB..32KB 窗口
    total++;
    const ra = this.returnAddress.sub(BASE);
    const key = ra.toInt32();
    sites[key] = (sites[key] || 0) + 1;
  }
});

rpc.exports = {
  report: function () {
    const arr = [];
    for (const k in sites) arr.push({ rva: parseInt(k), n: sites[k] });
    arr.sort((a, b) => b.n - a.n);
    return { total: total, sites: arr.slice(0, 25) };
  }
};
send({ type: 'info', msg: 'alloc-site profiler ready' });
