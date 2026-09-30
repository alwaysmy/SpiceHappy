// 编排链三点 hook: 0x1597f8(编排) / 0x16b844(方法1) / 0x16ab4c(内部)
// 若命中即证明可 hook（非守卫区），顺带记录调用序列与参数
'use strict';
const pts = { 0x1597f8: 'orchestrate', 0x16b844: 'method1', 0x16ab4c: 'inner' };
const hits = [];
for (const rvaS in pts) {
  try {
    Interceptor.attach(Process.getModuleByName('tina.exe').base.add(parseInt(rvaS)), {
      onEnter: function () {
        const rec = { fn: pts[rvaS], eax: this.context.eax.toString(), edx: this.context.edx.toString(), ecx: this.context.ecx.toString() };
        hits.push(rec);
        if (hits.length <= 12) send({ type: 'hit', rec: rec });
      }
    });
    send({ type: 'armed', fn: pts[rvaS] });
  } catch (e) {
    send({ type: 'arm-fail', fn: pts[rvaS], msg: String(e) });
  }
}
rpc.exports = { hits: function () { return hits; } };
send({ type: 'info', msg: 'chain-hooks ready' });
