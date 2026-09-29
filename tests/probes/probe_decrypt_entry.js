// probe_decrypt_entry.js —— 观察 0x171128 的入参，判断它是否为解密函数
//
// 背景：抓 RtlFreeHeap（16KB 解密缓冲）时，调用栈里 0x171128 是持有缓冲的帧。
// 本脚本挂在它上面，转储入参（指针/字符串/整数）——据此推断签名。
'use strict';

const BASE = Process.getModuleByName('tina.exe').base;
const TARGETS = __TARGETS__; // [0x171128, ...] RVA 列表

function describePtr(p) {
  if (p.isNull()) return 'null';
  try {
    const s = p.readUtf16String(64);
    if (s && /\.(lib|tld|cir|tsc|mod)/i.test(s)) return `str16:"${s}"`;
  } catch (e) {}
  try {
    const s = p.readAnsiString(64);
    if (s && /\.(lib|tld|cir|tsc|mod)/i.test(s)) return `str8:"${s}"`;
  } catch (e) {}
  try {
    // 可能指向 Buffer/字符串对象：dump 前 32 字节
    const bytes = new Uint8Array(p.readByteArray(32));
    const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join(' ');
    return `ptr(${hex})`;
  } catch (e) {
    return 'ptr(unreadable)';
  }
}

for (const rva of TARGETS) {
  const addr = BASE.add(rva);
  try {
    Interceptor.attach(addr, {
      onEnter: function (args) {
        const info = {
          rva: '0x' + rva.toString(16),
          this0: this.returnAddress.toString(),
          args: []
        };
        for (let i = 0; i < 6; i++) {
          info.args.push(`a${i}=${describePtr(args[i])}`);
        }
        send({ type: 'enter', info });
      },
      onLeave: function (retval) {
        send({ type: 'leave', rva: '0x' + rva.toString(16), retval: retval.toString() });
      }
    });
    send({ type: 'hooked', rva: '0x' + rva.toString(16) });
  } catch (e) {
    send({ type: 'hook-failed', rva: '0x' + rva.toString(16), err: String(e) });
  }
}

send({ type: 'ready', base: BASE.toString() });
