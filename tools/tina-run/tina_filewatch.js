'use strict';
// Log every .lib file open (used to prove whether TINA decrypts SPICELIB files
// at simulation time or relies on an embedded copy).
const CreateFileW = Module.getGlobalExportByName('CreateFileW');
const CreateFileA = Module.getGlobalExportByName('CreateFileA');

function hook(addr, wide, name) {
  Interceptor.attach(addr, {
    onEnter(args) {
      try { this.p = wide ? args[0].readUtf16String() : args[0].readAnsiString(); }
      catch (e) { this.p = ''; }
    },
    onLeave(ret) {
      if (this.p && /\.lib$/i.test(this.p)) {
        send({ type: 'lib-open', api: name, path: this.p, handle: ret.toString() });
      }
    },
  });
}
hook(CreateFileW, true, 'CreateFileW');
hook(CreateFileA, false, 'CreateFileA');
send({ type: 'filewatch-ready' });
