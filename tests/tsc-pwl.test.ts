/**
 * PWL(type9) 打包变体回归（研究 task-16 TOP1）。
 *
 * TINA 9 的部分文件把多个 "time value" 对塞进**同一条** PWL 点记录
 * （`count=1`，text="0 0 10u 5 1.00001 5 …"），旧解析器只接受单对 →
 * 全量 1482 个 TSC 中 117 个报 `未支持的波形类型 9`。这里覆盖：
 *  - 合成字节夹具：单记录多对 / 多记录单对 / 混合 / 奇数 token fail-closed；
 *  - 真实 TINA 样例（本机安装时跑）：TPS2041B、TLV70218，以及旧打包格式 TPS61020 回归。
 */
import { describe, expect, it } from 'vitest';
import { buildTscNetlist } from '../src/core/tina/tsc-netlist.js';
import { readTscInventory } from '../src/core/tina/tsc-reader.js';
import { buildTscFixture, pwlPayload, type FixtureWaveform } from './support/tsc-fixture.js';
import { tinaExample } from './support/tina-env.js';
import { readFile } from 'node:fs/promises';

function buildSynthetic(waveform: FixtureWaveform) {
  const buf = buildTscFixture({
    tinaVersion: 'TINA 9.3.150 SF-TI',
    components: [{ typeId: 16, name: 'VG1', value: 0, pinCount: 2, waveform }],
  });
  const inv = readTscInventory(buf);
  return buildTscNetlist(inv, buf, { extraLines: ['.TRAN 1U 1M'] });
}

/** 取第一条 PWL 行里的点对数量（PWL(...) 内 token/2）。 */
function pwlPairCount(text: string): number {
  const line = text.split(/\r?\n/).find((l) => /PWL\(/.test(l));
  if (!line) return 0;
  const inner = /PWL\(([^)]*)\)/.exec(line)?.[1] ?? '';
  return inner.trim() ? inner.trim().split(/\s+/).length / 2 : 0;
}

async function buildReal(file: string) {
  const buf = await readFile(file);
  const inv = readTscInventory(buf);
  return buildTscNetlist(inv, buf, { extraLines: ['.TRAN 1U 1M'] });
}

describe('PWL(type9) 多对打包：合成 TSC 夹具', () => {
  it('单记录内多对 t/v → 全部展开进 PWL', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: ['0 0 10u 5 1.00001 5 1.00002 0 2.00001 0'] });
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^VG1 \S+ \S+ DC 0 AC 1 PWL\(0 0 10u 5 1\.00001 5 1\.00002 0 2\.00001 0\)$/m);
    expect(pwlPairCount(r.text)).toBe(5);
  });

  it('多记录各含单对（旧打包格式）保持原行为', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: ['0 0', '10u 5', '20u 0'] });
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 10u 5 20u 0\)/);
    expect(pwlPairCount(r.text)).toBe(3);
  });

  it('混合打包（记录1多对 + 记录2单对）按顺序摊平', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: [['0 0', '10u 5'], '20u 0'] });
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 10u 5 20u 0\)/);
    expect(pwlPairCount(r.text)).toBe(3);
  });

  it('逗号分隔的点（TINA 9.1 变体）按对解析', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: ['0,0', '100u,0', '100.1u,3'] });
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 100u 0 100\.1u 3\)/);
    expect(pwlPairCount(r.text)).toBe(3);
  });

  it('PSpice 风格 "(time,value)" 括号点记录', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: ['(0,0)', '(.05m,12)', '(6m,12)', '(6.001m,0)'] });
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 \.05m 12 6m 12 6\.001m 0\)/);
    expect(pwlPairCount(r.text)).toBe(4);
  });

  it('末尾空记录（len=1/2 的空文本）被跳过，不算失败', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: ['0 0 10u 5', ''] });
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 10u 5\)/);
    expect(pwlPairCount(r.text)).toBe(2);
  });

  it('奇数个 token（不完整点对）→ 仍然 fail-closed', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: ['0 0 10u'] });
    expect(r.errors.some((e) => e.includes('未支持的波形类型 9'))).toBe(true);
    expect(r.text).not.toMatch(/PWL\(/);
  });

  it('非数值 token → 仍然 fail-closed（不猜）', () => {
    const r = buildSynthetic({ code: 9, pwlRecords: ['0 0 10u abc'] });
    expect(r.errors.some((e) => e.includes('未支持的波形类型 9'))).toBe(true);
  });

  it('pwlPayload 布局可用作外部夹具（u32 记录数 + len + text + 4B 尾）', () => {
    const payload = pwlPayload(['0 0 10u 5']);
    expect(payload.readUInt32LE(0)).toBe(1);
    expect(payload[4]).toBe(payload.length - 5 - 4); // len 含结尾 NUL
    expect(payload.subarray(5, 5 + payload[4]!).toString('latin1')).toBe('0 0 10u 5\0');
  });
});

const TPS2041B = tinaExample('HotSwap', 'TPS2041B', 'TPS2041B_TRANS.tsc');
const TLV70218 = tinaExample('LDO', 'TLV70218', 'TLV70218_TRANS.TSC');
const TPS61020 = tinaExample('Smps', 'TPS6102X', 'TPS61020_TINA_TRANS', 'TPS61020_TRANS_STEADY.TSC');
const TPS24720_RETRY = tinaExample('HotSwap', 'TPS24720', 'TPS24720_TRANS_RETRY.tsc');
const TPS63010 = tinaExample('Smps', 'TPS63010', 'TPS63010Trans.TSC');
const TPS53313 = tinaExample('Smps', 'TPS53313', 'TPS53313_TRANS.TSC');

describe('PWL(type9) 多对打包：真实 TINA 样例', () => {
  it.skipIf(!TPS2041B)('TPS2041B：2 条 PWL 均为单记录多对（修复前报未支持）', async () => {
    const r = await buildReal(TPS2041B!);
    expect(r.errors).toEqual([]);
    const pwlLines = r.text.split(/\r?\n/).filter((l) => /PWL\(/.test(l));
    expect(pwlLines).toHaveLength(2);
    expect(pwlLines[0]).toContain('PWL(0 0 10u 5 1.00001 5 1.00002 0 2.00001 0)');
    expect(pwlLines[1]).toContain('PWL(0 0 10m 0 10.001m 1 30m 1 30.001m 0 100m 0)');
  });

  it.skipIf(!TLV70218)('TLV70218：VIN 的 PWL 记录为多对打包', async () => {
    const r = await buildReal(TLV70218!);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/^VIN \S+ 0 DC 0 AC 1 PWL\(0 0 50u 0 150u 5 1\.00015 5 1\.00025 0 2\.00005 0\)$/m);
  });

  it.skipIf(!TPS61020)('TPS61020：旧打包（多记录单对）不回归', async () => {
    const r = await buildReal(TPS61020!);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 1\.8 500u 1\.8 510u 2\.4 1m 2\.4 1010u 1\.8\)/);
  });

  it.skipIf(!TPS24720_RETRY)('TPS24720_RETRY：末尾空记录（count 多于实际点记录）可导出', async () => {
    const r = await buildReal(TPS24720_RETRY!);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 20m 0 21m 1 100m 1 101m 0 500m 0\)/);
  });

  it.skipIf(!TPS63010)('TPS63010：逗号分隔点表可导出', async () => {
    const r = await buildReal(TPS63010!);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 100u 0 100\.1u 3 600u 3 600\.1u 0\)/);
  });

  it.skipIf(!TPS53313)('TPS53313：PSpice 风格括号点表可导出', async () => {
    const r = await buildReal(TPS53313!);
    expect(r.errors).toEqual([]);
    expect(r.text).toMatch(/PWL\(0 0 \.05m 12 6m 12 6\.001m 0\)/);
  });
});
