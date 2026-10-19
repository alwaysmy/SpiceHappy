import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { packageRoot } from '../../config.js';

/**
 * TINA 加密库「纯静态」解密（标准 Blowfish-CBC，2026-10-17）。
 *
 * 算法与验证见 `re/tina_static_decrypt.py` 与 `docs/tina-research.md` 文首：
 *   key = RIPEMD-256(镜像内 40B 常量 @ RVA 0x58FAD0)，IV 常量；
 *   pt  = standard Blowfish-CBC decrypt(ct)；
 *   尾部不满 8B 按 DEC 引擎 CFB8 收尾（P* = C* XOR E(上一密文块)）。
 * 覆盖：SPICELIB 388 个加密库全部解密通过，DAC882X 与地面真值逐字节一致（11626/11626）。
 *
 * 依赖：Python 3.10+ 与 `pip install pycryptodome`（无需 TINA / Frida / 窗口）。
 * Python 解释器可用 `SPICEHAPPY_PYTHON` 覆盖（默认 python/python3）。
 */

export const STATIC_DECRYPT_SCRIPT = path.resolve(packageRoot(), 're', 'tina_static_decrypt.py');

export function staticDecryptAvailable(): boolean {
  return existsSync(STATIC_DECRYPT_SCRIPT);
}

export interface StaticDecryptResult {
  ok: boolean;
  out: string;
  log: string;
}

/** 解密单个加密库到指定输出路径（覆盖写）。 */
export function decryptTinaLibStatic(
  input: string,
  outPath: string,
  timeoutMs = 60_000,
): Promise<StaticDecryptResult> {
  const python = process.env.SPICEHAPPY_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
  return new Promise((resolve) => {
    const child = spawn(python, [STATIC_DECRYPT_SCRIPT, '--out', outPath, input], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const timer = setTimeout(() => {
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => (log += d.toString()));
    child.stderr.on('data', (d: Buffer) => (log += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, out: outPath, log: String(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && existsSync(outPath), out: outPath, log: log.trim().slice(0, 400) });
    });
  });
}
