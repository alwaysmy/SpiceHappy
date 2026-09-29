// Dump the in-memory (decrypted) image of tina.exe for static analysis
'use strict';
const mod = Process.getModuleByName('tina.exe');
send({ type: 'mod', base: mod.base.toString(), size: mod.size });
const DUMP_SIZE = 0x210000; // first section only: RVA 0x1000..0x20xxxx holds the code we need (backtrace offsets all < 0x60b000 but section 1 file-backed)
// Actually dump full virtual size in chunks to file via python side
const CHUNK = 1024 * 1024;
for (let off = 0; off < mod.size; off += CHUNK) {
  const len = Math.min(CHUNK, mod.size - off);
  try {
    const buf = mod.base.add(off).readByteArray(len);
    send({ type: 'chunk', off: off, len: len }, buf);
  } catch (e) {
    send({ type: 'skip', off: off, len: len, msg: String(e) });
  }
}
send({ type: 'dump-done' });
