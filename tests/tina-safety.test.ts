import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');

describe('TINA 进程安全（不误杀用户进程）', () => {
  for (const rel of ['tools/tina-run/tina_run.py', 'tools/tina-decrypt/tina_worker.py']) {
    it(`${rel} 不按镜像名批量杀 tina.exe`, () => {
      const text = readFileSync(path.join(root, rel), 'utf8');
      expect(text).not.toMatch(/taskkill[^\n]*\/IM\s+['"]?tina\.exe/i);
      expect(text).toMatch(/\/PID/);
    });
  }
});
