/**
 * WASM 构建可复现性回归（wasm/PINS.json）。
 *
 * 背景：wasm/dist/ 产物已入库，但"文件存在"不能证明它对应某个确定的
 * emsdk/Eigen 版本。PINS.json 记录 emsdk 版本、Eigen 版本+commit 和每个
 * 产物的 bytes/sha256；本测试保证：
 *   1. PINS 结构完整（schema/emsdk/Eigen commit/构建 flags）；
 *   2. 入库产物与 PINS 完全一致（size + sha256）；
 *   3. wasm/verify-pins.mjs（CI 入口）与 build.ps1 真的使用 PINS。
 *
 * 重建（换 emsdk/Eigen）后必须更新 PINS.json，否则这里失败——故意如此，
 * 防止"产物悄悄变了但测试仍拿旧哈希"。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const PINS_PATH = path.join(ROOT, 'wasm', 'PINS.json');

interface PinsArtifact {
  path: string;
  bytes: number;
  sha256: string;
}

interface Pins {
  schema: number;
  toolchain: { emsdk: { version: string } };
  eigen: { version: string; commit: string; subdir?: string; checkoutDir?: string };
  build: { source: string; compiler: string; flags: string[] };
  artifacts: PinsArtifact[];
}

const pins = JSON.parse(readFileSync(PINS_PATH, 'utf8')) as Pins;

describe('wasm/PINS.json 结构', () => {
  it('schema / emsdk / Eigen / build 字段齐全且合法', () => {
    expect(pins.schema).toBe(1);
    expect(pins.toolchain.emsdk.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(pins.eigen.version).toMatch(/^\d+\.\d+(\.\d+)?$/);
    expect(pins.eigen.commit).toMatch(/^[0-9a-f]{40}$/i);
    expect(pins.build.source).toBe('wasm/sparse_solver.cpp');
    expect(pins.build.compiler).toBe('em++');
    expect(pins.build.flags).toContain('-O3');
    expect(pins.build.flags).toContain('-std=c++17');
    expect(Array.isArray(pins.artifacts)).toBe(true);
    expect(pins.artifacts.length).toBeGreaterThanOrEqual(2);
  });

  it('每个 artifact 声明 size + sha256，且路径在 wasm/dist 下', () => {
    for (const artifact of pins.artifacts) {
      expect(artifact.path).toMatch(/^wasm\/dist\//);
      expect(Number.isInteger(artifact.bytes)).toBe(true);
      expect(artifact.bytes).toBeGreaterThan(0);
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/i);
    }
    expect(new Set(pins.artifacts.map((a) => a.path)).size).toBe(pins.artifacts.length);
  });
});

describe('入库产物与 PINS 一致', () => {
  for (const artifact of pins.artifacts) {
    it(`${path.basename(artifact.path)} size + sha256`, () => {
      const file = path.join(ROOT, artifact.path);
      expect(existsSync(file)).toBe(true);
      const buf = readFileSync(file);
      expect(buf.length).toBe(artifact.bytes);
      expect(createHash('sha256').update(buf).digest('hex')).toBe(artifact.sha256.toLowerCase());
    });
  }

  it('verify-pins.mjs（CI 入口）通过', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'wasm', 'verify-pins.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(out).toMatch(/wasm pins ok/);
  });
});

describe('构建脚本消费 PINS', () => {
  it('build.ps1 读取 PINS.json 并校验 emsdk/Eigen/产物', () => {
    const build = readFileSync(path.join(ROOT, 'wasm', 'build.ps1'), 'utf8');
    expect(build).toMatch(/PINS\.json/);
    expect(build).toMatch(/-VerifyOnly/);
    expect(build).toMatch(/emsdk/);
    expect(build).toMatch(/commit/);
    expect(build).toMatch(/Assert-Artifacts/);
  });

  it('CI 使用 verify-pins.mjs 而不是散落的内联哈希', () => {
    const ci = readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ci).toMatch(/node wasm\/verify-pins\.mjs/);
    expect(ci).toMatch(/PINS\.json/);
  });
});
