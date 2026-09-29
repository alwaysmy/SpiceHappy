// 进入 0x171084 时用 Stalker 跟踪本线程的 call，拿到 vtable+0xc 虚调的实际目标
'use strict';
const BASE = Process.getModuleByName('tina.exe').base;
const FN = BASE.add(0x171084);
let traced = false;

Interceptor.attach(FN, {
  onEnter: function () {
    if (traced) return;
    traced = true;
    const tid = Process.getCurrentThreadId();
    const eventsBuf = [];
    Stalker.follow(tid, {
      events: { call: true, ret: false, exec: false, block: false, compile: false },
      onReceive: function (events) {
        eventsBuf.push(events);
      }
    });
    this.tid = tid;
    this.eventsBuf = eventsBuf;
    send({ type: 'info', msg: 'stalker armed at 0x171084' });
  },
  onLeave: function () {
    if (!this.eventsBuf) return;
    Stalker.unfollow(this.tid);
    Stalker.flush();
    // 解析 call 事件
    const calls = [];
    try {
      const all = this.eventsBuf;
      for (const ev of all) {
        const raw = new Uint8Array(ev);
        // Frida call 事件 = 2 个 pointer (from, to) = 8 字节（32 位）
        for (let i = 0; i + 8 <= raw.length; i += 8) {
          const from = (raw[i] | (raw[i+1] << 8) | (raw[i+2] << 16) | (raw[i+3] << 24)) >>> 0;
          const to = (raw[i+4] | (raw[i+5] << 8) | (raw[i+6] << 16) | (raw[i+7] << 24)) >>> 0;
          calls.push([from, to]);
        }
      }
    } catch (e) {
      send({ type: 'parse-err', msg: String(e) });
    }
    send({ type: 'calls', n: calls.length, list: calls.slice(0, 80).map(p => 'tina+' + (p[0] - 0x400000).toString(16) + '->tina+' + (p[1] - 0x400000).toString(16)) });
    this.eventsBuf = null;
  }
});
send({ type: 'info', msg: 'stalker-ready' });
