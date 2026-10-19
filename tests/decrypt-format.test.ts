import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectModelFormat } from '../src/cli/decrypt.js';

function tmpFile(name: string, content: string | Buffer): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sh-fmt-'));
  const p = path.join(dir, name);
  writeFileSync(p, content);
  return p;
}

describe('encrypted model format detection', () => {
  it('detects TINA encrypted library', async () => {
    const r = await detectModelFormat(tmpFile('X.LIB', '<Encrypted Library>\n\x01\x02binary...'));
    expect(r.format).toBe('tina');
    expect(r.evidence).toContain('Encrypted Library');
  });

  it('detects TSM OBSS macro container', async () => {
    const r = await detectModelFormat(tmpFile('UA741.TSM', Buffer.from('OBSS\x1a\x01...')));
    expect(r.format).toBe('tsm');
    expect(r.evidence).toContain('OBSS');
  });

  it('detects PSpice encrypted library', async () => {
    const r = await detectModelFormat(tmpFile('y.lib', '**$ENCRYPTED_LIB\n**$INTERFACE\n.SUBCKT X 1 2'));
    expect(r.format).toBe('pspice');
  });

  it('detects LTspice encrypted file', async () => {
    const r = await detectModelFormat(tmpFile('z.cir', '* LTspice Encrypted File\n*\n*\n* Begin:\n A7 CD'));
    expect(r.format).toBe('ltspice');
  });

  it('recognizes plaintext models (no decryption needed)', async () => {
    const r = await detectModelFormat(tmpFile('p.lib', '* plain model\n.SUBCKT OPAMP IN+ IN- VCC VEE OUT\nR1 1 2 1k\n.ENDS'));
    expect(r.format).toBe('plain');
  });

  it('reports unknown for unrecognized content instead of guessing', async () => {
    const r = await detectModelFormat(tmpFile('q.bin', Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe])));
    expect(r.format).toBe('unknown');
  });

  it('handles unreadable files gracefully', async () => {
    const r = await detectModelFormat(path.join(os.tmpdir(), 'definitely-not-here-xyz.lib'));
    expect(r.format).toBe('unknown');
    expect(r.evidence).toContain('unreadable');
  });
});
