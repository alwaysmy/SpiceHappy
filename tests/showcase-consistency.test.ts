/**
 * Round 4 gate: the public showcase page and its facts file must not drift from
 * the code/version, and must not reintroduce known-contradictory phrases.
 *
 * The byte-for-byte "page is generated from data" check lives in the npm
 * `check:showcase` step (`build-showcase.mjs --check`); this unit test covers the
 * version/count/forbidden-phrase invariants that are cheap and deterministic.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf8');
const facts = JSON.parse(read('docs/showcase/facts.json')) as {
  version: string;
  tests: { files: number; total: number; passed: number; skipped: number };
  tsc: { unmappedTypeFiles: number; uncoveredTypeIdFiles: number };
};
const pkg = JSON.parse(read('package.json')) as { version: string };
const page = read('docs/showcase/spicehappy-overview.html');
const generator = read('docs/showcase/build-showcase.mjs');

const testFileCount = readdirSync(path.join(root, 'tests')).filter((f) => f.endsWith('.test.ts')).length;

describe('showcase consistency gate', () => {
  it('facts version matches package version (no dev/old label)', () => {
    expect(facts.version).toBe(pkg.version);
    expect(facts.version).not.toMatch(/-dev$/);
    expect(page).toContain(`v${pkg.version}`);
  });

  it('facts test-file count matches the actual tests directory', () => {
    expect(facts.tests.files).toBe(testFileCount);
    expect(facts.tests.total).toBeGreaterThan(0);
    expect(facts.tests.passed + facts.tests.skipped).toBe(facts.tests.total);
  });

  it('does not reintroduce known contradictory / stale phrases', () => {
    const forbidden = [
      '不做齐纳击穿',
      '87/88/89/161/12/20/36/85/17 仍在进行',
      '0.12.0-dev',
      'AC analysis with nonlinear device D1 is not supported',
    ];
    for (const phrase of forbidden) {
      expect(page, `showcase page contains stale phrase: ${phrase}`).not.toContain(phrase);
      expect(generator, `generator contains stale phrase: ${phrase}`).not.toContain(phrase);
      expect(JSON.stringify(facts), `facts contains stale phrase: ${phrase}`).not.toContain(phrase);
    }
  });

  it('states the current TSC truth (generated types + remaining classes)', () => {
    expect(page).toContain('43/44/64/87/88/20/161 已实际生成');
    expect(page).toContain('剩余 36/89/12/17/85');
  });

  it('uses one definition for unmapped TSC files (12 involved / 10 sole blocker)', () => {
    expect(facts.tsc.unmappedTypeFiles).toBe(12);
    expect(facts.tsc.uncoveredTypeIdFiles).toBe(10);
    expect(page).toContain('12 个文件含未映射类型');
    expect(page).toContain('10 个文件的唯一阻塞是映射未解');
  });
});
