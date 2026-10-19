/**
 * 解密 --baseline（可信产物基线）回归。
 *
 * 需求（2026-10-20 审计剩余项）：`--check` 的强信号拦不住"局部密文损坏"——
 * 若只有少数块被翻，SUBCKT 结构与可打印率可能仍然达标。方案：用户提供自己
 * 已确认正确的解密产物基线 {model:{bytes,sha256}}；命中模型时 bytes/sha256
 * 作为硬校验，未命中模型保持现有行为（明文库不误杀）。
 *
 * 覆盖：解析（扁平/包装/坏条目）、比对（正确/长度不符/sha 不符/未命中）、
 * 两个 CLI 入口（decrypt / tina-decrypt）以及生成脚本端到端。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptCommand } from '../src/cli/decrypt.js';
import { tinaDecrypt } from '../src/cli/tina-decrypt.js';
import {
  compareToBaseline,
  loadTinaBaseline,
  modelKeyFromPath,
  normalizeBaselineModel,
  parseTinaBaseline,
  sha256Hex,
} from '../src/core/tina/baseline.js';
import { encryptTinaLib } from '../src/core/tina/static-decrypt.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeBaseline(dir: string, value: unknown, name = 'baseline.json'): string {
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify(value, null, 2));
  return file;
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('baseline 解析与规范化', () => {
  it('接受扁平映射并归一化 key（大小写/扩展名不敏感）', () => {
    const b = parseTinaBaseline(
      JSON.stringify({ 'dac882x.lib': { bytes: 11626, sha256: 'A'.repeat(64) } }),
    );
    expect(Object.keys(b)).toEqual(['DAC882X']);
    expect(b['DAC882X']).toEqual({ bytes: 11626, sha256: 'a'.repeat(64) });
  });

  it('接受 {models:{…}} 包装并忽略元信息', () => {
    const b = parseTinaBaseline(
      JSON.stringify({ generatedBy: 'x', models: { TPS40055_TRANS: { bytes: 9, sha256: 'b'.repeat(64) } } }),
    );
    expect(b['TPS40055_TRANS']!.bytes).toBe(9);
  });

  it('坏条目给出具体 key 的错误', () => {
    expect(() => parseTinaBaseline(JSON.stringify({ X: { bytes: -1, sha256: 'c'.repeat(64) } }))).toThrow(/"X"\.bytes/);
    expect(() => parseTinaBaseline(JSON.stringify({ X: { bytes: 1, sha256: 'not-hex' } }))).toThrow(/"X"\.sha256/);
    expect(() => parseTinaBaseline('{oops')).toThrow(/invalid JSON/);
    expect(() => parseTinaBaseline(JSON.stringify({ a: { bytes: 1, sha256: 'd'.repeat(64) }, A: { bytes: 1, sha256: 'd'.repeat(64) } }))).toThrow(
      /duplicate model/,
    );
  });

  it('模型名规范化：去目录/扩展名、大写', () => {
    expect(normalizeBaselineModel('D:\\x\\DAC882X.LIB')).toBe('DAC882X');
    expect(modelKeyFromPath('/tmp/foo.lib')).toBe('FOO');
  });

  it('loadTinaBaseline 读取失败给出文件路径', async () => {
    await expect(loadTinaBaseline(path.join(os.tmpdir(), 'no-such-baseline-xyz.json'))).rejects.toThrow(
      /cannot read.*no-such-baseline-xyz\.json/,
    );
  });
});

describe('compareToBaseline', () => {
  const data = new TextEncoder().encode('* model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
  const entry = { bytes: data.length, sha256: sha(data) };

  it('命中且一致 → matched+ok', () => {
    const cmp = compareToBaseline('x.lib', data, { X: entry });
    expect(cmp).toMatchObject({ model: 'X', matched: true, ok: true, expected: entry });
    expect(cmp.actual).toEqual(entry);
  });

  it('命中但长度不符 → fail（局部损坏/版本不一致）', () => {
    const cmp = compareToBaseline('X', data, { X: { ...entry, bytes: entry.bytes - 1 } });
    expect(cmp.matched).toBe(true);
    expect(cmp.ok).toBe(false);
    expect(cmp.reasons.some((r) => /baseline bytes/.test(r))).toBe(true);
  });

  it('命中但 sha256 不符（同长度）→ fail（局部损坏的核心场景）', () => {
    const cmp = compareToBaseline('X', data, { X: { ...entry, sha256: '0'.repeat(64) } });
    expect(cmp.matched).toBe(true);
    expect(cmp.ok).toBe(false);
    expect(cmp.reasons.some((r) => /baseline sha256/.test(r))).toBe(true);
  });

  it('未命中 → matched=false 且不失败（保持现有强信号；明文库不误杀）', () => {
    const cmp = compareToBaseline('OTHER', data, { X: entry });
    expect(cmp).toMatchObject({ model: 'OTHER', matched: false, ok: true });
    expect(cmp.reasons).toEqual([]);
    expect(cmp.expected).toBeUndefined();
  });

  it('sha256Hex 与 Node crypto 一致', () => {
    expect(sha256Hex(data)).toBe(sha(data));
  });
});

describe('decrypt CLI：--baseline 命中/未命中/不一致', () => {
  function setup(): { root: string; lib: string; plain: Buffer; config: string } {
    const root = tmpDir('sh-base-decrypt-');
    const plain = Buffer.from('* static model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
    const lib = path.join(root, 'X.LIB');
    writeFileSync(lib, encryptTinaLib(plain));
    const config = path.join(root, 'spicehappy.json');
    writeFileSync(config, JSON.stringify({ decryptedDir: path.join(root, 'out') }));
    return { root, lib, plain, config };
  }

  function captureJson(): { text: () => string } {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => logs.push(args.join(' ')));
    return { text: () => logs.join('\n') };
  }

  it('基线命中且一致 → ok，报告 baseline.matched=true', async () => {
    const { root, lib, plain, config } = setup();
    const baseline = writeBaseline(root, { X: { bytes: plain.length, sha256: sha(plain) } });
    const cap = captureJson();
    await decryptCommand(lib, { config, json: true, check: true, baseline });
    const report = JSON.parse(cap.text()) as { ok: boolean; baseline?: { matched: boolean; ok: boolean } };
    expect(report.ok).toBe(true);
    expect(report.baseline?.matched).toBe(true);
    expect(report.baseline?.ok).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('基线 sha256 不符（同长度）→ 即使 --check 结构通过也 fail', async () => {
    const { root, lib, plain, config } = setup();
    const baseline = writeBaseline(root, { X: { bytes: plain.length, sha256: 'f'.repeat(64) } });
    const cap = captureJson();
    await decryptCommand(lib, { config, json: true, check: true, baseline });
    const report = JSON.parse(cap.text()) as { ok: boolean; baseline?: { ok: boolean; reasons: string[] }; log: string };
    expect(report.ok).toBe(false);
    expect(report.baseline?.ok).toBe(false);
    expect(report.log).toMatch(/baseline check failed/);
    expect(process.exitCode).toBe(1);
  });

  it('基线长度不符 → fail', async () => {
    const { root, lib, plain, config } = setup();
    const baseline = writeBaseline(root, { X: { bytes: plain.length + 3, sha256: sha(plain) } });
    const cap = captureJson();
    await decryptCommand(lib, { config, json: true, check: true, baseline });
    const report = JSON.parse(cap.text()) as { ok: boolean; baseline?: { reasons: string[] } };
    expect(report.ok).toBe(false);
    expect(report.baseline?.reasons.some((r) => /baseline bytes/.test(r))).toBe(true);
  });

  it('基线未命中该模型 → 保持原行为（不误杀）', async () => {
    const { root, lib, plain, config } = setup();
    const baseline = writeBaseline(root, { OTHER_MODEL: { bytes: plain.length, sha256: sha(plain) } });
    const cap = captureJson();
    await decryptCommand(lib, { config, json: true, check: true, baseline });
    const report = JSON.parse(cap.text()) as { ok: boolean; baseline?: unknown };
    expect(report.ok).toBe(true);
    expect(report.baseline).toBeUndefined();
  });

  it('明文库未命中基线 → 不误杀（复制即 ok）', async () => {
    const root = tmpDir('sh-base-plain-');
    const plainFile = path.join(root, 'PLAIN.LIB');
    writeFileSync(plainFile, '* plain model\n.model R RES\n');
    const config = path.join(root, 'spicehappy.json');
    writeFileSync(config, JSON.stringify({ decryptedDir: path.join(root, 'out') }));
    const baseline = writeBaseline(root, { ENCRYPTED_ONLY: { bytes: 3, sha256: 'a'.repeat(64) } });
    const cap = captureJson();
    await decryptCommand(plainFile, { config, json: true, check: true, baseline });
    const report = JSON.parse(cap.text()) as { ok: boolean; route?: string; routed?: string };
    expect(report.routed).toBe('plain');
    expect(report.ok).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe('tina-decrypt CLI：--baseline', () => {
  function setup(): { root: string; lib: string; plain: Buffer } {
    const root = tmpDir('sh-base-tinadec-');
    const plain = Buffer.from('* static model\n.subckt X 1 2\nR1 1 2 1k\n.ends\n');
    const lib = path.join(root, 'X.LIB');
    writeFileSync(lib, encryptTinaLib(plain));
    return { root, lib, plain };
  }

  function captureJson(): { text: () => string } {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => logs.push(args.join(' ')));
    return { text: () => logs.join('\n') };
  }

  it('基线一致 → status ok，JSON 带 baseline', async () => {
    const { root, lib, plain } = setup();
    const baseline = writeBaseline(root, { X: { bytes: plain.length, sha256: sha(plain) } });
    const cap = captureJson();
    await tinaDecrypt(lib, { out: path.join(root, 'out'), json: true, check: true, baseline });
    const results = JSON.parse(cap.text()) as Array<{ status: string; baseline?: { matched: boolean; ok: boolean } }>;
    expect(results[0]!.status).toBe('ok');
    expect(results[0]!.baseline).toMatchObject({ matched: true, ok: true });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('基线不符 → status fail 且即使 --allow-known 也不放行', async () => {
    const { root } = setup();
    const lib = path.join(root, 'TPS40055_TRANS.LIB');
    const plain = Buffer.from('.subckt X 1 2\nR1 1 2 1k\n'); // 缺 .ENDS：known anomaly
    writeFileSync(lib, encryptTinaLib(plain));
    const baseline = writeBaseline(root, { TPS40055_TRANS: { bytes: plain.length, sha256: sha(plain) } });
    // 基线正确但结构失败 → allowKnown 降级为 warn（基线本身一致）
    const cap = captureJson();
    await tinaDecrypt(lib, { out: path.join(root, 'out'), json: true, check: true, allowKnown: true, baseline });
    const results = JSON.parse(cap.text()) as Array<{ status: string }>;
    expect(results[0]!.status).toBe('warn');

    // 基线错误 → fail，不被 allowKnown 掩盖
    const badBaseline = writeBaseline(root, { TPS40055_TRANS: { bytes: plain.length, sha256: 'e'.repeat(64) } }, 'bad.json');
    const cap2 = captureJson();
    await tinaDecrypt(lib, { out: path.join(root, 'out2'), json: true, check: true, allowKnown: true, baseline: badBaseline });
    const results2 = JSON.parse(cap2.text()) as Array<{ status: string; note?: string }>;
    expect(results2[0]!.status).toBe('fail');
    expect(results2[0]!.note).toMatch(/baseline check failed/);
    expect(process.exitCode).toBe(1);
  });

  it('明文库未命中基线 → ok（plaintext copied as-is，不误杀）', async () => {
    const root = tmpDir('sh-base-tinadec-plain-');
    const lib = path.join(root, 'PLAIN.LIB');
    writeFileSync(lib, '* plain model\n.subckt P 1 2\nR1 1 2 1k\n.ends\n');
    const baseline = writeBaseline(root, { OTHER: { bytes: 1, sha256: 'a'.repeat(64) } });
    const cap = captureJson();
    await tinaDecrypt(lib, { out: path.join(root, 'out'), json: true, check: true, baseline });
    const results = JSON.parse(cap.text()) as Array<{ status: string; note?: string }>;
    expect(results[0]!.status).toBe('ok');
    expect(results[0]!.note).toContain('plaintext');
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe('生成脚本 gen-tina-baseline.mjs', () => {
  it('扫描目录 → 扁平基线 JSON，可被 --baseline 解析器读取', () => {
    const dir = tmpDir('sh-base-gen-');
    const a = Buffer.from('* a\n.subckt A 1 2\nR1 1 2 1k\n.ends\n');
    const b = Buffer.from('* b\n.subckt B 1 2\nR1 1 2 2k\n.ends\n');
    writeFileSync(path.join(dir, 'A.LIB'), a);
    writeFileSync(path.join(dir, 'b.lib'), b);
    writeFileSync(path.join(dir, 'ignore.txt'), 'nope');
    const out = path.join(dir, 'baseline.json');
    const stdout = execFileSync(process.execPath, [path.join(ROOT, 'scripts/gen-tina-baseline.mjs'), '--dir', dir, '--out', out], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(stdout).toContain('wrote 2 model(s)');
    const parsed = parseTinaBaseline(readFileSync(out, 'utf8'), 'generated');
    expect(parsed['A']).toEqual({ bytes: a.length, sha256: sha(a) });
    expect(parsed['B']).toEqual({ bytes: b.length, sha256: sha(b) });
    expect(existsSync(out)).toBe(true);
    // limit：--include 过滤
    const out2 = path.join(dir, 'baseline-filtered.json');
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/gen-tina-baseline.mjs'), '--dir', dir, '--out', out2, '--include', 'a*'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(Object.keys(parseTinaBaseline(readFileSync(out2, 'utf8')))).toEqual(['A']);
  });
});
