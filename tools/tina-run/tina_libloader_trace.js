'use strict';
// Hook the TINA library loader (VA 0x98F420) and dump:
//   - the Pascal-string filename it is loading
//   - the decrypted TMemoryStream it produces (object at param_1+0x58)
// Module-relative addresses = RVAs (VA = 0x400000 + RVA).

const mod = Process.getModuleByName('tina.exe');
const FN = mod.base.add(0x58f420);
send({ type: 'hooked', fn: FN.toString(), base: mod.base.toString() });

function pascalString(p) {
  try {
    const len = p.readU8();
    return len > 0 ? p.add(1).readUtf8String(len) : '';
  } catch (e) {
    return '<read failed>';
  }
}

Interceptor.attach(FN, {
  onEnter(args) {
    this.self = args[0];
    this.name = pascalString(args[1]);
    send({ type: 'loader-enter', name: this.name });
  },
  onLeave(retval) {
    try {
      const stream = this.self.add(0x58).readPointer();
      if (stream.isNull()) {
        send({ type: 'loader-leave', name: this.name, stream: 'null' });
        return;
      }
      const mem = stream.add(4).readPointer();
      const size = stream.add(8).readInt();
      send({
        type: 'loader-leave',
        name: this.name,
        stream: stream.toString(),
        memory: mem.toString(),
        size: size,
      });
      if (!mem.isNull() && size > 0 && size < 1 << 20) {
        send({ type: 'lib-dump', name: this.name, size: size }, mem.readByteArray(size));
      }
    } catch (e) {
      send({ type: 'loader-error', msg: String(e) });
    }
  },
});
