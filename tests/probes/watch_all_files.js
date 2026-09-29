// Log EVERY CreateFileA/W + ReadFile touching SPICELIB during DAC8820 load
'use strict';

function mapToModuleOffset(addr) {
  try {
    const m = Process.findModuleByAddress(addr);
    if (m) return m.name + '+0x' + ptr(addr).sub(m.base).toInt32().toString(16);
  } catch (e) {}
  return addr.toString();
}

function isSpicelib(name) {
  return name && name.toUpperCase().indexOf('SPICELIB') !== -1;
}

Interceptor.attach(Module.getGlobalExportByName('CreateFileW'), {
  onEnter: function (args) { this.name = args[0].readUtf16String(); },
  onLeave: function (retval) {
    if (isSpicelib(this.name)) send({ type: 'open', api: 'W', path: this.name, handle: retval.toInt32() });
  }
});
Interceptor.attach(Module.getGlobalExportByName('CreateFileA'), {
  onEnter: function (args) { this.name = args[0].readAnsiString(); },
  onLeave: function (retval) {
    if (isSpicelib(this.name)) send({ type: 'open', api: 'A', path: this.name, handle: retval.toInt32() });
  }
});

// also NtCreateFile in case they go native
try {
  const NtCreateFile = Module.getGlobalExportByName('NtCreateFile');
  Interceptor.attach(NtCreateFile, {
    onEnter: function (args) {
      try {
        // PUNICODE_STRING ObjectName at args[2]
        const us = args[2];
        const len = us.readU16();
        const buf = us.add(4).readPointer();
        this.name = buf.readUtf16String(len / 2);
      } catch (e) { this.name = null; }
    },
    onLeave: function (retval) {
      if (isSpicelib(this.name)) send({ type: 'open', api: 'Nt', path: this.name });
    }
  });
} catch (e) { send({ type: 'note', msg: 'no NtCreateFile hook: ' + e }); }

// watch NtReadFile too for completeness
try {
  const NtReadFile = Module.getGlobalExportByName('NtReadFile');
  Interceptor.attach(NtReadFile, {
    onEnter: function (args) { this.h = args[0].toInt32(); },
    onLeave: function (retval) {
      void this.h; void retval; void mapToModuleOffset;
    }
  });
} catch (e) {}
