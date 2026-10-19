/**
 * TINA CLI 路由回归：
 *  - decrypt 的 .TSM 输出默认扩展名（.cir，而不是 .lib）
 *  - tina-decrypt 直接给 .lib 路径时走纯静态，不需要 TINA/Frida
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptCommand } from '../src/cli/decrypt.js';
import { tinaDecrypt } from '../src/cli/tina-decrypt.js';
import { encryptTinaLib } from '../src/core/tina/static-decrypt.js';

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 最小 OBSS/TSM 容器：5×NUL + len + text + NUL 记录链。 */
function buildTsm(lines: string[], type = 'Spice Macro'): Uint8Array {
  const head = [
    'OBSS', '\x1a\x01', type, '\x00', 'V1.00', '\x00', '98/01/15', '\x00',
    'TINA Device Editor', '\x00', 'Copyright 1997 DesignSoft, Inc.', '\x00',
  ];
  const parts: number[] = [];
  for (const s of head) for (const ch of s) parts.push(ch.charCodeAt(0) & 0xff);
  parts.push(0, 0, 0, 0, 0);
  for (const line of lines) {
    const bytes = Array.from(line, (c) => c.charCodeAt(0) & 0xff);
    parts.push(bytes.length + 1, ...bytes, 0, 0, 0, 0, 0);
  }
  return new Uint8Array(parts.slice(0, parts.length - 4));
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('TINA CLI 路由', () => {
  it('decrypt 把 .TSM 默认导出为 .cir 网表', async () => {
    const root = tmpDir('sh-tsm-cli-');
    const decrypted = path.join(root, 'out');
    const config = path.join(root, 'spicehappy.json');
    writeFileSync(config, JSON.stringify({ decryptedDir: decrypted }));

    const tsm = path.join(root, 'UA741.TSM');
    writeFileSync(tsm, buildTsm(['* UA741', '.subckt UA741 1 2 3 4 5', 'R1 1 2 1k', '.ends']));

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await decryptCommand(tsm, { config, json: true });
    } finally {
      log.mockRestore();
    }

    const out = path.join(decrypted, 'UA741.cir');
    expect(existsSync(out)).toBe(true);
    const text = readFileSync(out, 'utf8');
    expect(text).toContain('.subckt UA741');
    expect(text).toContain('.ends');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('tina-decrypt 直接给 .lib 路径：走纯静态，不需要 TINA', async () => {
    const root = tmpDir('sh-tina-cli-');
    const plain = Buffer.from('* static model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
    const lib = path.join(root, 'X.LIB');
    writeFileSync(lib, encryptTinaLib(plain));

    const outDir = path.join(root, 'out');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await tinaDecrypt(lib, { out: outDir, json: true });
    } finally {
      log.mockRestore();
    }

    expect(readFileSync(path.join(outDir, 'X.LIB'))).toEqual(plain);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('路径目标不存在时给出明确错误，不落到 Frida/型号映射', async () => {
    const missing = path.join(tmpDir('sh-tina-missing-'), 'NOPE.lib');
    await expect(tinaDecrypt(missing, { out: path.join(path.dirname(missing), 'out'), json: true }))
      .rejects.toThrow(/file not found/i);
  });

  it('--check：结构正确的库 → ok', async () => {
    const root = tmpDir('sh-tina-check-ok-');
    const plain = Buffer.from('* static model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
    const lib = path.join(root, 'X.LIB');
    writeFileSync(lib, encryptTinaLib(plain));

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
    await tinaDecrypt(lib, { out: path.join(root, 'out'), json: true, check: true });

    const result = JSON.parse(logs.join('\n')) as Array<{ status: string; note?: string }>;
    expect(result[0]!.status).toBe('ok');
    expect(result[0]!.note).toContain('check ok');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('--check：.SUBCKT 缺 .ENDS → fail', async () => {
    const root = tmpDir('sh-tina-check-bad-');
    const bad = path.join(root, 'BAD.LIB');
    writeFileSync(bad, '.subckt X 1 2\nR1 1 2 1k\n');

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
    await tinaDecrypt(bad, { out: path.join(root, 'out'), json: true, check: true });

    const result = JSON.parse(logs.join('\n')) as Array<{ status: string; note?: string }>;
    expect(result[0]!.status).toBe('fail');
    expect(result[0]!.note).toContain('mismatch');
    expect(process.exitCode).toBe(1);
  });

  it('--check --allow-known：已知文件异常降级为 warning', async () => {
    const root = tmpDir('sh-tina-check-known-');
    const bad = path.join(root, 'TPS40055_TRANS.LIB');
    writeFileSync(bad, '.subckt X 1 2\nR1 1 2 1k\n');

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
    await tinaDecrypt(bad, { out: path.join(root, 'out'), json: true, check: true, allowKnown: true });

    const result = JSON.parse(logs.join('\n')) as Array<{ status: string; note?: string }>;
    expect(result[0]!.status).toBe('warn');
    expect(result[0]!.note).toContain('known TINA file anomaly');
    expect(process.exitCode ?? 0).toBe(0);
  });
});
