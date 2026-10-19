/**
 * model-resolver 的 X 行模型名提取回归。
 *
 * 背景（audit §6 P2-7）：TINA 导出的参数化子电路实例形如
 *   `XR1000 19 0 rnoiseless PARAMS: R=1000000000`
 * 旧实现取行尾最后一个 token，于是把参数 `R=1000000000` 当成模型名写进
 * manifest.modelsMissing。模型名必须在 `PARAMS:` 处截断，并跳过键值参数。
 */
import { describe, expect, it } from 'vitest';
import { inlineModelDependencies, parseSubcktBlocks } from '../src/core/tina/model-resolver.js';

function netlist(...lines: string[]): string {
  return `${lines.join('\n')}\n.END\n`;
}

describe('model-resolver：X 行模型名提取（PARAMS 参数化实例）', () => {
  it('PARAMS: 前取模型名，参数值不进入 missing', () => {
    const text = netlist(
      '.subckt TOP a b',
      'XR1 a b rnoiseless PARAMS: R=1e9',
      '.ends',
    );
    const r = inlineModelDependencies(text, []);
    expect(r.missing).toEqual(['rnoiseless']);
    expect(r.missing).not.toContain('R=1e9');
  });

  it('小写 params: 与无空格变体同样截断', () => {
    for (const line of [
      'XU1 a b model params: R=1k',
      'XU1 a b model params:R=1k',
      'XU1 a b model PARAMS: R=1k C=2p',
    ]) {
      const r = inlineModelDependencies(netlist('.subckt TOP a b', line, '.ends'), []);
      expect(r.missing).toEqual(['model']);
    }
  });

  it('无 PARAMS 的普通 X 行仍取最后一个 token', () => {
    const r = inlineModelDependencies(netlist('.subckt TOP a b', 'XU2 a b FOO', '.ends'), []);
    expect(r.missing).toEqual(['FOO']);
  });

  it('参数化依赖能在外部库中找到时正常内联（不误报 missing）', () => {
    const text = netlist(
      '.subckt TOP a b',
      'XR1 a b rnoiseless PARAMS: R=1e9',
      '.ends',
    );
    const lib = netlist('.subckt RNOISELESS a b', 'R1 a b 1k', '.ends').replace('\n.END\n', '\n');
    const r = inlineModelDependencies(text, [lib]);
    expect(r.missing).toEqual([]);
    expect(r.added.map((n) => n.toUpperCase())).toEqual(['RNOISELESS']);
    expect(r.text.toUpperCase()).toContain('.SUBCKT RNOISELESS');
  });

  it('模型已内嵌在网表里时，参数化引用不算 missing', () => {
    const text = netlist(
      '.subckt rnoiseless a b',
      'R1 a b 1k',
      '.ends',
      '.subckt TOP x y',
      'XR1000 x 0 rnoiseless PARAMS: R=1e9',
      '.ends',
    );
    const r = inlineModelDependencies(text, []);
    expect(r.missing).toEqual([]);
  });

  it('missing 列表里不出现任何键值参数 token', () => {
    const text = netlist(
      '.subckt TOP a b',
      'XR1 a b m1 PARAMS: R=1e9 T=25',
      'XR2 a b m2 params: V=2.5 I=1e-3',
      '.ends',
    );
    const r = inlineModelDependencies(text, []);
    expect(r.missing).toEqual(['m1', 'm2']);
    expect(r.missing.some((m) => m.includes('='))).toBe(false);
  });

  it('模型名以 _0/_1 结尾且已内嵌时不被误判（TINA 重复宏命名）', () => {
    const text = netlist(
      '.subckt NAND3402_0 a b',
      'R1 a b 1k',
      '.ends',
      '.subckt TOP a b',
      'X1 a b NAND3402_0',
      'X2 a b NAND3402_1',
      '.ends',
      '.subckt NAND3402_1 a b',
      'R2 a b 2k',
      '.ends',
    );
    const r = inlineModelDependencies(text, []);
    expect(r.missing).toEqual([]);
  });

  it('parseSubcktBlocks 保留块内 PARAMS 行（供依赖扫描）', () => {
    const blocks = parseSubcktBlocks(
      '.subckt TOP a b\nXR1 a b rnoiseless PARAMS: R=1e9\n.ends\n',
    );
    const top = blocks.get('TOP');
    expect(top).toBeDefined();
    expect(top!.lines.some((l) => /PARAMS:/i.test(l))).toBe(true);
  });
});
