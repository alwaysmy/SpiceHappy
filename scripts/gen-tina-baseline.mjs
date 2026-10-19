#!/usr/bin/env node
/**
 * gen-tina-baseline.mjs —— 从"已确认可信"的解密产物生成 --baseline 基线。
 *
 * 典型用途：在一台已验证解密正确的机器上，对某个目录里的明文模型 .lib 生成
 * { MODEL: { bytes, sha256 } }，之后在别的机器 / 重跑时用 --baseline 校验
 * 解密结果是否仍与可信产物逐字节一致（可发现错误的 --check 强信号漏掉的局部损坏）。
 *
 * 用法：
 *   node scripts/gen-tina-baseline.mjs --dir decrypted-tina --out tina-baseline.json
 *   node scripts/gen-tina-baseline.mjs --dir A --dir B --out baseline.json --merge
 *
 * 选项：
 *   --dir <path>     可信产物目录（可重复；只扫描 .lib，大小写不敏感）
 *   --out <path>     输出 JSON（默认 ./tina-baseline.json）
 *   --merge          读入已有 --out 文件并合并（同一模型以新扫描结果为准）
 *   --include <glob> 只纳入文件名匹配（简单 * 通配，如 TPS*）
 *   --exclude <glob> 排除文件名匹配
 *   -h, --help       帮助
 *
 * 输出形态是 canonical 扁平映射（与 --baseline 解析器一致）：
 *   { "DAC882X": { "bytes": 11626, "sha256": "5118f2…" } }
 *
 * 安全提示：基线只应来自你自己确认过正确的产物；不要把厂商原始明文模型或基线
 * 提交进 git（模型是本地资产）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function usage() {
  console.log(`gen-tina-baseline — generate trusted-artifact baseline for spicehappy decrypt --baseline

Usage:
  node scripts/gen-tina-baseline.mjs --dir <decrypted dir> [--dir <dir2> ...] [--out file.json] [--merge] [--include '*glob*'] [--exclude '*glob*']

Options:
  --dir <path>      directory with trusted plaintext .lib files (repeatable)
  --out <path>      output JSON (default ./tina-baseline.json)
  --merge           merge into an existing --out file (new scan wins on conflicts)
  --include <glob>  only include file names matching glob (simple *, case-insensitive)
  --exclude <glob>  exclude file names matching glob
  -h, --help        show this help`);
}

function globToRe(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function parseArgs(argv) {
  const opts = { dirs: [], out: 'tina-baseline.json', merge: false, include: null, exclude: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      return v;
    };
    if (arg === '--dir') opts.dirs.push(next());
    else if (arg === '--out') opts.out = next();
    else if (arg === '--merge') opts.merge = true;
    else if (arg === '--include') opts.include = next();
    else if (arg === '--exclude') opts.exclude = next();
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function modelKey(fileName) {
  return path.basename(fileName).replace(/\.[^.]+$/, '').trim().toUpperCase();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return 0;
  }
  if (opts.dirs.length === 0) {
    usage();
    throw new Error('at least one --dir is required');
  }
  const includeRe = opts.include ? globToRe(opts.include) : null;
  const excludeRe = opts.exclude ? globToRe(opts.exclude) : null;

  /** @type {Record<string, {bytes:number, sha256:string}>} */
  const baseline = {};
  if (opts.merge && existsSync(opts.out)) {
    try {
      Object.assign(baseline, JSON.parse(readFileSync(opts.out, 'utf8')));
    } catch (err) {
      throw new Error(`--merge: cannot parse existing ${opts.out}: ${err.message}`);
    }
  }

  let scanned = 0;
  const warnings = [];
  for (const dir of opts.dirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      warnings.push(`skip missing/non-directory: ${dir}`);
      continue;
    }
    for (const name of readdirSync(dir)) {
      if (!/\.lib$/i.test(name)) continue;
      if (includeRe && !includeRe.test(name)) continue;
      if (excludeRe && excludeRe.test(name)) continue;
      const full = path.join(dir, name);
      let buf;
      try {
        buf = readFileSync(full);
      } catch (err) {
        warnings.push(`skip unreadable ${full}: ${err.message}`);
        continue;
      }
      scanned++;
      const key = modelKey(name);
      if (!key) continue;
      const entry = { bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
      if (baseline[key] && (baseline[key].bytes !== entry.bytes || baseline[key].sha256 !== entry.sha256)) {
        warnings.push(`duplicate model ${key} differs (${full}) — keep last scanned`);
      }
      baseline[key] = entry;
    }
  }

  const sorted = {};
  for (const key of Object.keys(baseline).sort()) sorted[key] = baseline[key];
  writeFileSync(opts.out, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
  for (const w of warnings) console.error(`[warn] ${w}`);
  console.log(`[ok] scanned ${scanned} .lib files, wrote ${Object.keys(sorted).length} model(s) -> ${path.resolve(opts.out)}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
}
