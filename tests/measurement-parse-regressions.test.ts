/**
 * 审计 §6 回归：解析与测量的 8 项明确缺口。
 *
 * 修复前行为（2026-10-03 审计）：
 *  1. unity-gain crossing：初值高于 0dB 却按 rising 找 → [10,1,0.1]dB 应在 10Hz，返回 null
 *  2. phase wrap：179°→-179° 的几何中点算成 0°
 *  3. rise time：用 min/max 振幅而非终值台阶幅度，[0,1,2,1] 给 1.6 而非 0.8
 *  4. OP 首变量：一律从变量索引 1 开始，V(in) 丢失
 *  5. UTF-8 二进制头：字符 offset 当字节 offset，中文 Title 后数据错位成垃圾数
 *  6. 复数虚部 '1,bogus' 被接受（NaN 虚部）
 *  7. sweep 数字校验：points=2.5 外推越界；runs=2.5 静默变 2
 *  8. plaintext decrypt：ok:true 返回虚构 output 路径（文件未创建）
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { findCrossing, measureAc, measureTran, phaseAtFreq } from '../src/core/measure/measure.js';
import { extractMetrics } from '../src/core/validate/metrics.js';
import { parseRaw } from '../src/core/raw/parse.js';
import { expandSweep } from '../src/core/sweep/sweep.js';
import type { RawPlot } from '../src/core/raw/types.js';

function acPlot(freqHz: number[], mags: number[], phasesDeg: number[]): RawPlot {
  return {
    title: 't', plotname: 'AC Analysis', flags: ['complex'], rawParams: {},
    variables: [{ name: 'frequency', type: 'frequency' }, { name: 'v(out)', type: 'voltage' }],
    nPoints: freqHz.length,
    series: [
      { kind: 'complex', re: Float64Array.from(freqHz), im: Float64Array.from(freqHz.map(() => 0)) },
      {
        kind: 'complex',
        re: Float64Array.from(mags.map((m, i) => m * Math.cos((phasesDeg[i]! * Math.PI) / 180))),
        im: Float64Array.from(mags.map((m, i) => m * Math.sin((phasesDeg[i]! * Math.PI) / 180))),
      },
    ],
  };
}

function tranPlot(t: number[], v: number[]): RawPlot {
  return {
    title: 't', plotname: 'Transient Analysis', flags: ['real'], rawParams: {},
    variables: [{ name: 'time', type: 'time' }, { name: 'v(out)', type: 'voltage' }],
    nPoints: t.length,
    series: [
      { kind: 'real', data: Float64Array.from(t) },
      { kind: 'real', data: Float64Array.from(v) },
    ],
  };
}

describe('测量语义（审计 §6.1-6.3）', () => {
  it('unity-gain crossing：线性幅度 [10,1,0.1]（=+20/0/-20dB）→ 0dB 穿越恰在 10Hz（修复前 null）', () => {
    const p = acPlot([1, 10, 100], [10, 1, 0.1], [0, 0, 0]);
    const m = measureAc(p)!;
    expect(m.unityGainFreq).not.toBeNull();
    expect(m.unityGainFreq!).toBeCloseTo(10, 6);
    expect(findCrossing(p, 1, 0, false)).not.toBeNull(); // 下降方向可找到
  });

  it('phase wrap：179°→-179° 段插值给 ±180° 而非 0°', () => {
    const mags = [1, 1, 1];
    const p = acPlot([1, 10, 100], mags, [179, -179, -170]);
    const ph = phaseAtFreq(p, 10)!; // 恰在 179→-179 段末
    expect(Math.abs(ph)).toBeCloseTo(179, 0);
    const mid = phaseAtFreq(p, Math.sqrt(1 * 10))!; // 179→-179 段（1→10Hz）的对数中点
    expect(Math.abs(Math.abs(mid) - 180)).toBeLessThan(1.0); // 几何中点 ≈180°，绝不能是 ~0°
  });

  it('rise time：终值台阶幅度语义，[0,1,2,1] → 0.8（修复前 1.6）', () => {
    const m = measureTran(tranPlot([0, 1, 2, 3], [0, 1, 2, 1]))!;
    expect(m.riseTime1090).not.toBeNull();
    expect(m.riseTime1090!).toBeCloseTo(0.8, 9);
  });

  it('rise time：周期波形不编造上升时间（多次反向 → null）', () => {
    const m = measureTran(tranPlot([0, 1, 2, 3, 4, 5, 6, 7], [0, 1, 0, -1, 0, 1, 0, -1]))!;
    expect(m.riseTime1090).toBeNull();
    expect(m.t50).toBeNull();
  });

  it('unity-gain crossing：平坦 0 dB 输入源在浮点尾差 ±1e-15 内抖动 → null', () => {
    const p = acPlot([1, 10, 100, 1000], [1 - 2e-15, 1 + 1e-15, 1 - 1e-15, 1 + 2e-15], [0, 0, 0, 0]);
    const m = measureAc(p)!;
    expect(m.unityGainFreq).toBeNull();
  });

  it('unity-gain crossing：0 dB 起点单调滚降 LPF 带 +1e-15 浮点尾差不误报起点伪穿越 → null', () => {
    const p = acPlot([1, 10, 100, 1000], [1 + 1e-15, 0.99, 0.707, 0.1], [0, -5, -45, -84]);
    const m = measureAc(p)!;
    expect(m.unityGainFreq).toBeNull();
  });

  it('rise time：平坦/极小噪声或下降台阶不返回负值或伪零上升时间 → null', () => {
    const flatNoise = measureTran(tranPlot([0, 1e-6, 2e-6, 3e-6], [0, 1e-16, -2e-16, 1e-16]))!;
    expect(flatNoise.riseTime1090).toBeNull();
    const falling = measureTran(tranPlot([0, 1e-6, 2e-6, 3e-6], [1, 0.5, 0.2, 0]))!;
    expect(falling.riseTime1090).toBeNull();
  });

  it('rise time：500 fA 真实单调上升沿正常测量，500 fA 周期振铃正确判 null', () => {
    const smallRise = measureTran(tranPlot([0, 1, 2, 3, 4], [0, 1e-13, 2.5e-13, 4e-13, 5e-13]))!;
    expect(smallRise.riseTime1090).not.toBeNull();
    expect(smallRise.riseTime1090!).toBeCloseTo(3.0, 9);
    expect(smallRise.t50).toBeCloseTo(2.0, 9);

    const smallRing = measureTran(tranPlot([0, 1, 2, 3, 4, 5], [0, 5e-13, -5e-13, 5e-13, -5e-13, 5e-13]))!;
    expect(smallRing.riseTime1090).toBeNull();
    expect(smallRing.t50).toBeNull();
  });
});

describe('解析与提取（审计 §6.4-6.6）', () => {
  it('OP 图无轴：第一个变量 V(in) 被提取（修复前从索引 1 起丢失）', () => {
    const op: RawPlot = {
      title: 't', plotname: 'Operating Point', flags: ['real'], rawParams: {},
      variables: [{ name: 'V(in)', type: 'voltage' }, { name: 'V(out)', type: 'voltage' }],
      nPoints: 1,
      series: [
        { kind: 'real', data: Float64Array.from([1]) },
        { kind: 'real', data: Float64Array.from([0.5]) },
      ],
    };
    const m = extractMetrics({ dialect: 'ngspice', encoding: 'utf8', rawType: 'ascii', plots: [op] });
    const vars = Object.keys(m.plots[0]!.variables);
    expect(vars).toContain('v(in)');
    expect(vars).toContain('v(out)');
  });

  it('UTF-8 多字节 Title 的二进制 raw：数据起点按字节定位（修复前错位成垃圾数）', () => {
    const header = [
      'Title: 电路仿真 ♦ 中文标题',
      'Date: Mon Oct  6 12:00:00  2026',
      'Plotname: Transient Analysis',
      'Flags: real',
      'No. Variables: 2',
      'No. Points: 2',
      'Offset:   0.000000000000000e+00',
      'Variables:',
      '\t0\ttime\ttime',
      '\t1\tv(out)\tvoltage',
      'Binary:',
      '',
    ].join('\n');
    const rec = Buffer.alloc(24); // LTspice real: axis f64 + value f32 per point
    rec.writeDoubleLE(0.0, 0); rec.writeFloatLE(1.0, 8);
    rec.writeDoubleLE(1e-3, 12); rec.writeFloatLE(2.0, 20);
    const buf = Buffer.concat([Buffer.from(header, 'utf8'), rec]);
    const parsed = parseRaw(buf, 'ltspice');
    const v = parsed.plots[0]!.series[1] as { kind: 'real'; data: Float64Array };
    expect(v.data[0]).toBeCloseTo(1.0, 6);
    expect(v.data[1]).toBeCloseTo(2.0, 6);
  });

  it("ASCII 复数 '1,bogus' → 解析失败（修复前虚部 NaN 静默进入比较层）", () => {
    const raw = [
      'Title: bogus', 'Command: ngspice-46 x', 'Plotname: AC Analysis', 'Flags: complex',
      'No. Variables: 2', 'No. Points: 1', 'Variables:',
      '\t0\tfrequency\tfrequency', '\t1\tv(out)\tvoltage', 'Values:',
      '0\t1,bogus', '', '',
    ].join('\n');
    expect(() => parseRaw(Buffer.from(raw, 'utf8'))).toThrow(/Invalid complex/i);
  });
});

describe('sweep 数字校验（审计 §6.7）', () => {
  it('lin points=2.5 → 明确报错（修复前外推出 [0,0.667,1.333] 越过 stop）', () => {
    expect(() => expandSweep({ param: 'X', kind: 'lin', start: 0, stop: 1, points: 2.5 as unknown as number }))
      .toThrow(/positive integer/);
  });

  it('log points 非整数 → 报错；正常参数保持原语义', () => {
    expect(() => expandSweep({ param: 'X', kind: 'log', start: 1, stop: 100, points: 1.5 as unknown as number }))
      .toThrow(/positive integer/);
    expect(expandSweep({ param: 'X', kind: 'lin', start: 0, stop: 1, points: 3 })).toEqual([0, 0.5, 1]);
  });
});

describe('plaintext decrypt 产物真实（审计 §6.8）', () => {
  it('明文输入 → ok:true 且 output 文件真实存在、内容一致（修复前虚构路径）', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'dec-'));
    const src = path.join(tmp, 'plain.lib');
    const content = '* plain model\n.model NMOS NMOS\n';
    await writeFile(src, content, 'utf8');
    const out = path.join(tmp, 'plain_out.lib');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { decryptCommand } = await import('../src/cli/decrypt.js');
      await decryptCommand(src, { out, json: true });
      const printed = logSpy.mock.calls.at(-1)?.[0] as string;
      const report = JSON.parse(printed) as { ok: boolean; output: string };
      expect(report.ok).toBe(true);
      expect(existsSync(report.output)).toBe(true);
      expect(await readFile(report.output, 'utf8')).toBe(content);
    } finally {
      logSpy.mockRestore();
    }
  });
});
