// probe_decrypt_v2.js —— 延迟装载：等 tina.exe 自解码完成后（resume 后）再 hook
//
// 假设：tina.exe 加壳，spawn 时该地址是加密数据；Frida 在 resume 前装的 hook
// 会被随后的自解码覆盖 → 用 resume 后延迟装载验证。
'use strict';

const TARGETS = __TARGETS__;
let installed = false;

function describeArg(p) {
  if (p.isNull()) return 'null';
  for (const [enc, label] of [['utf16', 'str16'], ['ansi', 'str8']]) {
    try {
      const s = enc === 'utf16' ? p.readUtf16String(80) : p.readAnsiString(80);
      if (s && /\.(lib|tld|cir|tsc|mod)/i.test(s)) return `${label}:"${s}"`;
    } catch (e) {}
  }
  try {
    const bytes = new Uint8Array(p.readByteArray(24));
    return 'ptr[' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join(' ') + ']';
  } catch (e) {
    return 'ptr(?)';
  }
}

/** 导出：由 Python 在 resume 后调用，延迟装载 hook */
rpc.exports = {
  install(targets) {
    const base = Process.getModuleByName('tina.exe').base;
    // 先记录目标地址的当前字节（判断自解码是否已完成）
    const snapshots = {};
    for (const rva of targets) {
      try {
        const b = new Uint8Array(base.add(rva).readByteArray(8));
        snapshots['0x' + rva.toString(16)] = Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(' ');
      } catch (e) {
        snapshots['0x' + rva.toString(16)] = 'unreadable';
      }
    }
    send({ type: 'bytes-at-install', base: base.toString(), snapshots });

    for (const rva of targets) {
      try {
        Interceptor.attach(base.add(rva), {
          onEnter: function (args) {
            const desc = [];
            for (let i = 0; i < 5; i++) desc.push(describeArg(args[i]));
            send({ type: 'enter', rva: '0x' + rva.toString(16), args: desc });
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
    installed = true;
    return installed;
  },
  /** 手动读取某地址字节（校验自解码） */
  peek(rva) {
    const base = Process.getModuleByName('tina.exe').base;
    try {
      const b = new Uint8Array(base.add(rva).readByteArray(16));
      return { rva: '0x' + rva.toString(16), bytes: Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(' ') };
    } catch (e) {
      return { rva: '0x' + rva.toString(16), err: String(e) };
    }
  }
};

send({ type: 'ready' });
