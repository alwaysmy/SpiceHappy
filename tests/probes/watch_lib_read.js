// Macro-wizard route: watch for .LIB file open (both A/W), monitor ciphertext
// page access, report the decrypt routine.
'use strict';

const LIB_FRAGMENT = 'TL431_AVG'; // target lib filename fragment
let libHandle = null;
let armed = false;
let hitCount = 0;

function mapToModuleOffset(addr) {
  try {
    const m = Process.findModuleByAddress(addr);
    if (m) return m.name + '+0x' + ptr(addr).sub(m.base).toInt32().toString(16);
  } catch (e) {}
  return addr.toString();
}

function checkOpen(name, handle) {
  if (name && name.toUpperCase().indexOf(LIB_FRAGMENT.toUpperCase()) !== -1 && handle !== -1) {
    libHandle = handle;
    send({ type: 'lib-open', path: name, handle: handle });
  }
}

const CreateFileW = Module.getGlobalExportByName('CreateFileW');
Interceptor.attach(CreateFileW, {
  onEnter: function (args) { this.name = args[0].readUtf16String(); },
  onLeave: function (retval) { checkOpen(this.name, retval.toInt32()); }
});

if (Module.getGlobalExportByName('CreateFileA')) {
  const CreateFileA = Module.getGlobalExportByName('CreateFileA');
  Interceptor.attach(CreateFileA, {
    onEnter: function (args) { this.name = args[0].readAnsiString(); },
    onLeave: function (retval) { checkOpen(this.name, retval.toInt32()); }
  });
}

const ReadFile = Module.getGlobalExportByName('ReadFile');
Interceptor.attach(ReadFile, {
  onEnter: function (args) {
    if (libHandle === null || armed) return;
    this.h = args[0]; this.buf = args[1]; this.n = args[3].toInt32(); this.pending = true;
  },
  onLeave: function (retval) {
    if (!this.pending) return;
    this.pending = false;
    if (!retval.toInt32() || this.h.toInt32() !== libHandle) return;
    armed = true;
    const pageSize = 4096;
    const rangeBase = this.buf.and(ptr(pageSize - 1).not());
    const len = Math.min(this.n + this.buf.sub(rangeBase).toInt32(), 256 * 1024);
    send({ type: 'arm', buf: this.buf.toString(), n: this.n, page: rangeBase.toString(), len: len });
    try {
      MemoryAccessMonitor.enable({ base: rangeBase, size: len }, {
        onAccess: function (details) {
          if (hitCount >= 6) return;
          hitCount++;
          send({
            type: 'access',
            from: mapToModuleOffset(details.from),
            address: details.address.toString(),
            operation: details.operation,
            backtrace: Thread.backtrace(details.context, Backtracer.FUZZY).slice(0, 10).map(mapToModuleOffset)
          });
        }
      });
    } catch (e) {
      send({ type: 'monitor-error', msg: String(e) });
    }
  }
});
