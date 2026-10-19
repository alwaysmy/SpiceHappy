import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decryptTinaLibStatic } from '../src/core/tina/static-decrypt.js';

const PYTHON = process.env.SPICEHAPPY_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const RE_DIR = path.resolve(import.meta.dirname, '..', 're');

function hasPythonCrypto(): boolean {
  try {
    execFileSync(PYTHON, ['-c', 'import Crypto'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const pythonReady = hasPythonCrypto();

/** Encrypt plaintext with the tool's key/IV (CBC + CFB8 tail) into a fixture .lib. */
function makeFixture(dir: string, plaintext: string): string {
  const plainPath = path.join(dir, 'plain.txt');
  const fixture = path.join(dir, 'FIXTURE.LIB');
  writeFileSync(plainPath, plaintext, 'latin1');

  const script = `
import pathlib, sys
sys.path.insert(0, ${JSON.stringify(RE_DIR)})
from tina_static_decrypt import KEY, CBC_IV
from Crypto.Cipher import Blowfish

pt = pathlib.Path(sys.argv[1]).read_bytes()
n = len(pt) // 8 * 8
enc = Blowfish.new(KEY, Blowfish.MODE_CBC, iv=CBC_IV).encrypt(pt[:n])
if len(pt) > n:
    ks = Blowfish.new(KEY, Blowfish.MODE_ECB).encrypt(enc[-8:])
    enc += bytes(a ^ b for a, b in zip(pt[n:], ks))
pathlib.Path(sys.argv[2]).write_bytes(b"<Encrypted Library>\\n\\r" + enc)
`;
  const scriptPath = path.join(dir, 'make_fixture.py');
  writeFileSync(scriptPath, script, 'utf8');
  execFileSync(PYTHON, [scriptPath, plainPath, fixture], { stdio: 'ignore' });
  return fixture;
}

describe('tina static decrypt integration', () => {
  it.skipIf(!pythonReady)('decrypts a lib whose plaintext ends on a partial block (CFB8 tail)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spicehappy-tina-'));
    // 38 bytes: 4 full blocks + 6-byte tail -> exercises the CFB8 finalization
    const plaintext = '*T TINA\n.SUBCKT T 1 2\nR1 1 2 1k\n.ENDS\n';
    expect(plaintext.length % 8).not.toBe(0);

    const fixture = makeFixture(dir, plaintext);
    const outPath = path.join(dir, 'OUT.lib');
    const r = await decryptTinaLibStatic(fixture, outPath);

    expect(r.ok).toBe(true);
    expect(readFileSync(outPath, 'latin1')).toBe(plaintext);
  });

  it.skipIf(!pythonReady)('passes plaintext .lib through unchanged', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'spicehappy-tina-'));
    const plain = path.join(dir, 'PLAIN.lib');
    const text = '* plain model\n.SUBCKT P 1 2\nR1 1 2 1k\n.ENDS\n';
    writeFileSync(plain, text, 'latin1');

    const outPath = path.join(dir, 'OUT.lib');
    const r = await decryptTinaLibStatic(plain, outPath);

    expect(r.ok).toBe(true);
    expect(readFileSync(outPath, 'latin1')).toBe(text);
  });
});
