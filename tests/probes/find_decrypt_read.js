// Locate the decrypt routine: monitor access to the ciphertext buffer that
// ReadFile returned from the encrypted .lib. First reader = decrypt code.
'use strict';

const TARGET_FILE_PATTERN = 'DAC882X'; // lib filename fragment
let libHandle = null;
let armed = false;
let hits = 0;

function mapToModuleOffset(addr) {
  try {
    const m = Process.findModuleByAddress(addr);
    if (m) return m.name + '+0x' + ptr(addr).sub(m.base).toInt32().toString(16);
  } catch (e) {}
  return addr.toString();
}

const CreateFileW = Module.getGlobalExportByName('CreateFileW');
Interceptor.attach(CreateFileW, {
  onEnter: function (args) {
    this.name = args[0].readUtf16String();
  },
  onLeave: function (retval) {
    if (this.name && this.name.indexOf(TARGET_FILE_PATTERN) !== -1 && retval.toInt32() !== -1) {
      libHandle = retval;
      send({ type: 'lib-open', path: this.name, handle: retval.toInt32() });
    }
  }
});

const ReadFile = Module.getGlobalExportByName('ReadFile');
Interceptor.attach(ReadFile, {
  onEnter: function (args) {
    if (libHandle === null || armed) return;
    const h = args[0];
    if (!h.equals(libHandle)) return;
    const buf = args[1];
    const bytesToRead = args[3].toInt32();
    this.buf = buf;
    this.n = bytesToRead;
    this.readPending = true;
  },
  onLeave: function (retval) {
    if (!this.readPending) return;
    this.readPending = false;
    if (!retval.toInt32()) return;
    if (armed || hits > 0) return;
    const bytes = new Uint8Array(this.buf.readByteArray(Math.min(this.n, 128)));
    // confirm it's the encrypted lib (header check on raw bytes)
    const text = String.fromCharCode.apply(null, bytes.subarray(0, 20));
    if (text.indexOf('Encrypted') === -1) return;
    armed = true;
    const pageSize = 4096;
    const start = this.buf.and(pageSize - 1).neg(); // page-align down
    const rangeBase = this.buf.and(ptr(pageSize - 1).not());
    const len = Math.min(this.n + (this.buf.sub(rangeBase).toInt32()), 256 * 1024);
    send({ type: 'arm', buf: this.buf.toString(), n: this.n, page: rangeBase.toString(), len: len });
    try {
      MemoryAccessMonitor.enable({ base: rangeBase, size: len }, {
        onAccess: function (details) {
          if (hits >= 5) return;
          hits++;
          const bt = Thread.backtrace(details.context, Backtracer.FUZZY).map(mapToModuleOffset);
          const ctx = {
            operation: details.operation,
            from: mapToModuleOffset(details.from),
            address: details.address.toString(),
            backtrace: bt,
            regs: {
              eax: details.context.eax ? details.context.eax.toString() : undefined,
              ecx: details.context.ecx ? details.context.ecx.toString() : undefined,
              edx: details.context.edx ? details.context.edx.toString() : undefined,
              esi: details.context.esi ? details.context.esi.toString() : undefined,
              edi: details.context.edi ? details.context.edi.toString() : undefined
            }
          };
          send({ type: 'access', data: ctx });
        }
      });
    } catch (e) {
      send({ type: 'monitor-error', msg: String(e) });
    }
  }
});
