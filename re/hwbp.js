// 硬件断点方案: DR0 = 0x16cfb4 (TEA 解密入口), 异常里读寄存器
// 不修改代码字节 → 字节还原机制失明
'use strict';
const TARGET = ptr('0x56cfb4');
let got = false;

rpc.exports = {
  arm: function () {
    // x86: DR7 配置 DR0 为执行断点(长度1)
    const threads = Process.enumerateThreads();
    const ok = [];
    for (const t of threads) {
      try {
        t.setHardwareBreakpoint(0, TARGET);
        ok.push(t.id);
      } catch (e) { }
    }
    return { armed: ok.length, total: threads.length };
  },
  got: function () { return got; }
};

// 异常处理器: 断点触发时读上下文
Process.setExceptionHandler(function (details) {
  if (details.type === 'breakpoint' && !got) {
    try {
      const c = details.context;
      const obj = ptr(c.eax);
      const keyPtr = ptr(obj.add(0x38).readPointer());
      const rounds = obj.add(0x40).readU32();
      const key = Array.from(new Uint8Array(keyPtr.readByteArray(16))).map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
      const blk = Array.from(new Uint8Array(ptr(c.edx).readByteArray(8))).map(x => ('0' + x.toString(16)).slice(-2)).join(' ');
      send({ type: 'hwbp-key', key: key, rounds: rounds, blk: blk, tid: details.threadId });
      got = true;
      // 清除断点继续执行
      for (const t of Process.enumerateThreads()) {
        try { t.unsetHardwareBreakpoint(0); } catch (e) { }
      }
      // 跳过断点字节继续 (EIP 已在断点地址, 单字节 INT1/断点无需推进? 硬件执行断点触发时 EIP=目标, 直接返回 true 继续)
      return true;
    } catch (e) {
      send({ type: 'hwbp-err', msg: String(e) });
    }
  }
  return false;
});
send({ type: 'info', msg: 'hwbp ready' });
