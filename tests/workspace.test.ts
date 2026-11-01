import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkspaceRunDir, finalizeWorkspaceRun, pruneWorkspace, resolveWorkspace } from '../src/core/sim/workspace.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sh-workspace-test-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('simulation workspace', () => {
  it('resolves an explicit root and creates a marked run directory', async () => {
    const ws = await resolveWorkspace({ explicit: root });
    expect(ws).toMatchObject({ root: path.resolve(root), source: 'explicit' });
    const run = await createWorkspaceRunDir('ltspice', { explicit: root, netlistPath: 'x.cir' });
    expect(path.dirname(run.dir)).toBe(path.join(path.resolve(root), 'runs'));
    expect((await stat(path.join(run.dir, '.active'))).isFile()).toBe(true);
    const marker = JSON.parse(await readFile(path.join(root, 'workspace.json'), 'utf8')) as { schemaVersion: number };
    expect(marker.schemaVersion).toBe(1);
  });

  it('finalize removes active and writes .keep when requested', async () => {
    const run = await createWorkspaceRunDir('ngspice', { explicit: root });
    await finalizeWorkspaceRun(run.dir, { keep: true });
    await expect(stat(path.join(run.dir, '.active'))).rejects.toThrow();
    expect((await readFile(path.join(run.dir, '.keep'), 'utf8')).trim()).toContain('kept');
  });

  it('prune dry-run reports old runs without deleting; real prune deletes only old/unkept', async () => {
    const old = await createWorkspaceRunDir('ltspice', { explicit: root });
    await finalizeWorkspaceRun(old.dir);
    const oldTime = new Date(Date.now() - 40 * 24 * 3600_000);
    await utimes(old.dir, oldTime, oldTime);
    const kept = await createWorkspaceRunDir('ltspice', { explicit: root });
    await finalizeWorkspaceRun(kept.dir, { keep: true });
    const fresh = await createWorkspaceRunDir('ltspice', { explicit: root });
    await finalizeWorkspaceRun(fresh.dir);

    const dry = await pruneWorkspace(root, { maxAgeMs: 30 * 24 * 3600_000, maxRuns: 200, dryRun: true });
    expect(dry.removed.map((r) => r.reason)).toContain('age');
    expect(await stat(old.dir).then(() => true).catch(() => false)).toBe(true);

    const real = await pruneWorkspace(root, { maxAgeMs: 30 * 24 * 3600_000, maxRuns: 200 });
    expect(real.removed.map((r) => r.name)).toContain(path.basename(old.dir));
    expect(await stat(old.dir).then(() => true).catch(() => false)).toBe(false);
    expect(await stat(kept.dir).then(() => true).catch(() => false)).toBe(true);
    expect(await stat(fresh.dir).then(() => true).catch(() => false)).toBe(true);
  });

  it('never deletes outside runs/ (root and project files stay)', async () => {
    await mkdir(path.join(root, 'runs'), { recursive: true });
    await writeFile(path.join(root, 'keep-me.txt'), 'x', 'utf8');
    await pruneWorkspace(root, { maxAgeMs: 0, maxRuns: 0 });
    expect((await readFile(path.join(root, 'keep-me.txt'), 'utf8'))).toBe('x');
  });
});
