import { describe, expect, it } from 'vitest';
import { normalizeTinaNetlist, splitTinaAnalyses } from '../src/core/tina/export.js';

const EXPORTED = `cload3 (PSpice format)
**************************************
**  This file was created by TINA   **
**************************************
.LIB "C:\\Program Files\\DesignSoft\\Tina 9 - TI\\EXAMPLES\\SPICE\\TSPICE.LIB"
.LIB
.TEMP 27
.AC DEC 16 10 10MEG
.TRAN 80U 40M
.DC LIN Vin 0 2.5 25M
.OPTIONS ABSTOL=1U ITL1=100
.PROBE V([Vout])
V1 in 0 AC 1
R1 in out 1k
.meas ac f3db WHEN mag(v(out))=0.7079
.meas tran vmax MAX v(out)
.meas vbad MAX v(out)
.END
`;

describe('TINA 导出后处理', () => {
  it('注释标题、去 .PROBE、默认去 TINA .LIB', () => {
    const n = normalizeTinaNetlist(EXPORTED);
    expect(n.commentedHeader).toBe(true);
    expect(n.text.startsWith('* cload3 (PSpice format)')).toBe(true);
    expect(n.text).not.toMatch(/^\s*\.LIB\b/im);
    expect(n.text).not.toMatch(/^\s*\.PROBE\b/im);
    expect(n.text).toMatch(/^\s*\.TEMP\b/im);
    expect(n.text).toMatch(/^\s*\.OPTIONS\b/im);
    expect(n.removed.map((r) => r.reason)).toEqual([
      'tina-library-reference',
      'empty-lib',
      'pspice-probe',
    ]);
  });

  it('keepLibs=true 保留非空 .LIB，但仍清掉空 .LIB', () => {
    const n = normalizeTinaNetlist(EXPORTED, { keepLibs: true });
    expect(n.text).toMatch(/^\s*\.LIB\s+"C:/im);
    expect(n.text).not.toMatch(/^\s*\.LIB\s*$/im);
    expect(n.removed.map((r) => r.reason)).toEqual(['empty-lib', 'pspice-probe']);
  });

  it('按分析卡拆分：AC/TRAN/DC 各一份，.meas 按类型归属', () => {
    const n = normalizeTinaNetlist(EXPORTED);
    const s = splitTinaAnalyses(n.text);
    expect(s.controlBlock).toBe(false);
    expect(s.analyses.map((a) => a.id)).toEqual(['ac#1', 'tran#1', 'dc#1']);
    expect(s.warnings.length).toBe(1);
    expect(s.warnings[0]).toContain('untyped .meas');

    const cardCount = (text: string): number =>
      (text.match(/^\s*\.(ac|tran|dc|noise|op|tf|pz)\b/gim) ?? []).length;

    for (const a of s.analyses) {
      expect(cardCount(a.text)).toBe(1);
      expect(a.text).toMatch(/\.END\s*$/i);
    }

    const ac = s.analyses[0]!;
    expect(ac.text).toMatch(/^\s*\.AC\b/im);
    expect(ac.text).toMatch(/\.meas ac f3db/i);
    expect(ac.text).toMatch(/\.meas vbad/i);
    expect(ac.text).not.toMatch(/\.meas tran/i);
    expect(ac.measCount).toBe(2);

    const tran = s.analyses[1]!;
    expect(tran.text).toMatch(/^\s*\.TRAN\b/im);
    expect(tran.text).toMatch(/\.meas tran vmax/i);
    expect(tran.text).toMatch(/\.meas vbad/i);
    expect(tran.text).not.toMatch(/\.meas ac/i);
    expect(tran.measCount).toBe(2);

    const dc = s.analyses[2]!;
    expect(dc.text).toMatch(/^\s*\.DC\b/im);
    expect(dc.text).toMatch(/\.meas vbad/i);
    expect(dc.text).not.toMatch(/\.meas ac|\.meas tran/i);
    expect(dc.measCount).toBe(1);
  });

  it('.control 块不拆分', () => {
    const text = `.control\nac dec 10 1 1Meg\n.endc\nAC DEC 10 1 1Meg\n.END\n`;
    const s = splitTinaAnalyses(text);
    expect(s.controlBlock).toBe(true);
    expect(s.analyses).toHaveLength(1);
    expect(s.analyses[0]!.id).toBe('control');
    expect(s.warnings[0]).toContain('.control');
  });

  it('没有分析卡时返回 default run，并补 .END', () => {
    const s = splitTinaAnalyses('R1 in out 1k\n');
    expect(s.analyses).toHaveLength(1);
    expect(s.analyses[0]!.id).toBe('default');
    expect(s.analyses[0]!.text).toMatch(/\.END\s*$/i);
    expect(s.warnings[0]).toContain('no analysis');
  });

  it('重复分析类型用 #1/#2 区分', () => {
    const s = splitTinaAnalyses('.AC DEC 10 1 1Meg\n.AC DEC 10 10 10Meg\n.END\n');
    expect(s.analyses.map((a) => a.id)).toEqual(['ac#1', 'ac#2']);
    expect(s.analyses[0]!.text).toMatch(/DEC 10 1 1Meg/);
    expect(s.analyses[1]!.text).toMatch(/DEC 10 10 10Meg/);
  });
});
