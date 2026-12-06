#!/usr/bin/env node
/**
 * verify-pins.mjs —— 校验已入库 WASM 产物与 wasm/PINS.json 完全一致。
 *
 * 这是 CI 与本地 `npm run check` 的共同入口（跨平台，不需要 emsdk）：
 *   node wasm/verify-pins.mjs
 *
 * 通过条件：每个 PINS.artifacts[] 的 path 存在、字节数相等、sha256 相等；
 * 同时校验 PINS 结构（emsdk/Eigen 版本字段存在、Eigen commit 是 40 位十六进制）。
 * 重新构建（不同 emsdk/Eigen）后必须同步更新 PINS.json，否则这里会失败——
 * 这是有意的：防止"产物悄悄变了但测试仍拿旧哈希"。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pinsPath = path.join(ROOT, 'wasm', 'PINS.json');

function fail(message) {
  console.error(`wasm pins: ${message}`);
  process.exit(1);
}

let pins;
try {
  pins = JSON.parse(readFileSync(pinsPath, 'utf8'));
} catch (err) {
  fail(`cannot read ${pinsPath}: ${err.message}`);
}

if (pins.schema !== 1) fail(`unsupported PINS schema ${JSON.stringify(pins.schema)} (expected 1)`);
const emsdk = pins.toolchain?.emsdk?.version;
if (typeof emsdk !== 'string' || !/^\d+\.\d+\.\d+/.test(emsdk)) fail(`toolchain.emsdk.version invalid: ${JSON.stringify(emsdk)}`);
const eigen = pins.eigen ?? {};
if (typeof eigen.version !== 'string' || !/^\d+\.\d+(\.\d+)?$/.test(eigen.version)) fail(`eigen.version invalid: ${JSON.stringify(eigen.version)}`);
if (typeof eigen.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(eigen.commit)) fail(`eigen.commit invalid: ${JSON.stringify(eigen.commit)}`);
if (!Array.isArray(pins.artifacts) || pins.artifacts.length === 0) fail('artifacts must be a non-empty array');
const build = pins.build ?? {};
if (build.source !== 'wasm/sparse_solver.cpp') fail(`build.source must be wasm/sparse_solver.cpp (got ${JSON.stringify(build.source)})`);
if (!Array.isArray(build.flags) || !build.flags.includes('-O3') || !build.flags.includes('-std=c++17')) fail('build.flags must contain -O3 and -std=c++17');

const seen = new Set();
for (const artifact of pins.artifacts) {
  if (typeof artifact.path !== 'string' || !artifact.path.startsWith('wasm/dist/')) fail(`artifact path must be under wasm/dist/: ${JSON.stringify(artifact.path)}`);
  if (seen.has(artifact.path)) fail(`duplicate artifact ${artifact.path}`);
  seen.add(artifact.path);
  if (typeof artifact.bytes !== 'number' || !Number.isInteger(artifact.bytes) || artifact.bytes < 1) fail(`${artifact.path}: bytes invalid`);
  if (typeof artifact.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(artifact.sha256)) fail(`${artifact.path}: sha256 invalid`);

  const full = path.join(ROOT, artifact.path);
  if (!existsSync(full)) fail(`missing committed artifact ${artifact.path} — run wasm/build.ps1 or update PINS.json`);
  const buf = readFileSync(full);
  if (buf.length !== artifact.bytes) fail(`${artifact.path}: size ${buf.length} != pinned ${artifact.bytes}`);
  const hash = createHash('sha256').update(buf).digest('hex');
  if (hash !== artifact.sha256.toLowerCase()) fail(`${artifact.path}: sha256 ${hash} != pinned ${artifact.sha256}`);
}

console.log(`wasm pins ok: emsdk ${emsdk}, Eigen ${eigen.version} (${eigen.commit.slice(0, 12)}…), ${pins.artifacts.length} artifact(s) size+sha256 verified`);
