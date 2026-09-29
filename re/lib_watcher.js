// 记录所有 .lib 文件的打开与读取
'use strict';
const libHandles = {};   // handle -> name
const sample = [];

Interceptor.attach(Module.getGlobalExportByName('CreateFileW'), {
  onEnter: function (args) {
    try {
      const name = args[0].readUtf16String();
      if (name && name.toLowerCase().indexOf('.lib') >= 0) {
        this.name = name;
      }
    } catch (e) { }
  },
  onLeave: function (retval) {
    if (this.name && !retval.isNull()) {
      libHandles[retval.toString()] = this.name;
      send({ type: 'open', handle: retval.toString(), name: this.name });
    }
  }
});

const ReadFile = Module.getGlobalExportByName('ReadFile');
Interceptor.attach(ReadFile, {
  onEnter: function (args) {
    this.h = args[0].toString();
    this.buf = args[1];
    this.len = args[2].toInt32();
    this.pRead = args[3];
  },
  onLeave: function (retval) {
    const name = libHandles[this.h];
    if (!name || retval.isNull()) return;
    let actual = -1;
    try { actual = this.pRead.readU32(); } catch (e) { }
    let head = '';
    try {
      const n = Math.min(16, actual >= 0 ? actual : this.len);
      const b = new Uint8Array(this.buf.readByteArray(n));
      head = Array.from(b).map(x => ('0' + x.toString(16)).slice(-2)).join('');
    } catch (e) { }
    send({ type: 'read', name: name.split('\\').pop(), req: this.len, got: actual, head: head });
  }
});


// ntdll 直调检测
function hookNt(fnName) {
  try {
    const p = Module.getGlobalExportByName(fnName);
    Interceptor.attach(p, {
      onEnter: function (args) {
        try {
          // NtCreateFile/ NtOpenFile: OBJECT_ATTRIBUTES @ args[2](Create)/args[1](Open)
          const idx = fnName === 'NtCreateFile' ? 2 : 1;
          const oa = args[idx];
          const namePtr = ptr(oa.add(8).readPointer()); // OBJECT_ATTRIBUTES.ObjectName @ +8
          const us = ptr(namePtr.readPointer());        // UNICODE_STRING { len, max, buffer }
          const name = us.readUtf16String();
          if (name) {
            sample.push(fnName + ':' + name.slice(-70));
          }
          if (name && name.toLowerCase().indexOf('.lib') >= 0) {
            this.name = name;
          }
        } catch (e) { }
      },
      onLeave: function (retval) {
        if (this.name && retval.toInt32() >= 0) {
          send({ type: 'open', name: 'NTDLL:' + this.name });
        }
      }
    });
    send({ type: 'info', msg: fnName + ' hooked' });
  } catch (e) {
    send({ type: 'info', msg: fnName + ' failed: ' + e });
  }
}
hookNt('NtCreateFile');
hookNt('NtOpenFile');

send({ type: 'info', msg: 'lib-watcher ready + ntdll' });
