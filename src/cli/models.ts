import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, packageRoot, resolveSpiceCryptDir, resolveTinaInstallDir } from '../config.js';

/**
 * spicehappy models —— 轻量模型来源清单（不做索引库）。
 *
 * 设计取舍（用户要求"别搞复杂了"）：模型管理的实际需求就是"用的时候知道模型在哪"。
 * 本命令只做三件事：
 *   1. 列出各来源目录（内置 / 解密输出 / 用户指定）及各自的 .lib 数量
 *   2. 标记哪些是 TINA 加密库（需要 tina-decrypt）
 *   3. 打印查找命令，让人自己去看
 *
 * 不做：全盘扫描、SQLite 索引、符号解析、自动注入。
 */

export interface ModelsOptions {
  config?: string;
  json?: boolean;
  /** 额外列出的目录 */
  dirs?: string[];
}

interface ModelSource {
  kind: 'decrypted' | 'tina-spicelib' | 'user' | 'tina-examples';
  dir: string;
  exists: boolean;
  libCount: number;
  encryptedCount: number;
  note?: string;
}

const ENC_MARKERS = ['<Encrypted Library>', '**$ENCRYPTED_LIB'];

async function scanDir(dir: string): Promise<{ libCount: number; encryptedCount: number }> {
  let libCount = 0;
  let encryptedCount = 0;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !/\.(lib|mod|cir)$/i.test(e.name)) continue;
      libCount++;
      try {
        const head = (await readFile(path.join(dir, e.name), { encoding: 'latin1' })).slice(0, 64);
        if (ENC_MARKERS.some((m) => head.includes(m))) encryptedCount++;
      } catch {
        // 读不了就不计入加密统计
      }
    }
  } catch {
    // 目录不存在
  }
  return { libCount, encryptedCount };
}

export async function modelsCommand(opts: ModelsOptions): Promise<void> {
  const config = await loadConfig(opts.config);
  const sources: ModelSource[] = [];

  async function addSource(kind: ModelSource['kind'], dir: string, note?: string): Promise<void> {
    const exists = existsSync(dir);
    const stat = exists ? await scanDir(dir) : { libCount: 0, encryptedCount: 0 };
    sources.push({
      kind,
      dir,
      exists,
      libCount: stat.libCount,
      encryptedCount: stat.encryptedCount,
      ...(note ? { note } : {}),
    });
  }

  // 1) 解密输出（本项目产生）
  await addSource('decrypted', path.resolve(process.cwd(), 'decrypted-tina'), 'spicehappy tina-decrypt 的输出');
  // 2) TINA SPICELIB（加密库所在地）
  const tina = resolveTinaInstallDir(config);
  if (tina.path) {
    await addSource('tina-spicelib', path.join(tina.path, 'SPICELIB'), 'TINA 自带模型库（含加密）');
    await addSource('tina-examples', path.join(tina.path, 'EXAMPLES'), 'TINA 示例（.TSC 内嵌模型）');
  }
  // 3) 用户指定 + 配置里的 modelDirs
  for (const d of [...(config.modelDirs ?? []), ...(opts.dirs ?? [])]) {
    await addSource('user', path.resolve(d));
  }
  // 4) spice-crypt（解密工具，不是模型来源，但列出便于定位）
  const crypt = resolveSpiceCryptDir(config);

  if (opts.json) {
    console.log(JSON.stringify({ sources, spiceCrypt: crypt, packageRoot: packageRoot() }, null, 2));
  } else {
    console.log('Model sources');
    console.log('='.repeat(72));
    for (const s of sources) {
      if (!s.exists) continue;
      const enc = s.encryptedCount > 0 ? `  [${s.encryptedCount} encrypted]` : '';
      console.log(`${s.kind.padEnd(14)} ${s.libCount.toString().padStart(4)} lib${enc}`);
      console.log(`               ${s.dir}`);
      if (s.note) console.log(`               (${s.note})`);
    }
    console.log('-'.repeat(72));
    console.log('查找方式：');
    console.log('  spicehappy tina-inventory <dir>     # TINA .tld 索引（型号/引脚/是否加密）');
    console.log('  spicehappy tina-extract <file.tsc>  # 从 .TSC 提取内嵌明文模型');
    console.log('  spicehappy tina-decrypt <model|all> # 解密 TINA 加密库到 decrypted-tina/');
    if (crypt) console.log(`spice-crypt (LTspice/PSpice/QSPICE 解密)：${crypt}`);
    const encrypted = sources.reduce((a, s) => a + s.encryptedCount, 0);
    if (encrypted > 0) {
      console.log(`\n提示：共 ${encrypted} 个加密库需要解密（tina-decrypt 或 spice-crypt）。`);
    }
  }
}
