/**
 * 请求参数校验共享层回归（2026-10-03 审计 §8，2026-10-08 落地）。
 *
 * 锁定契约：
 *  - parseSolverList：run/compare/sweep（及未来 HTTP/MCP）共用同一函数，
 *    显式 disabled solver 一律报错（修复前 compare 不查、HTTP /run 不查）
 *  - parseTimeoutMs / parsePositiveInt / parseSeed：Number() 强转点全部前置校验
 *  - parseTolerances：只 JSON.parse 不查类型的旧缺口（字符串值/负数/未知字段）
 *  - parseSweepSpec / parseMcSpec / parseDistribution：自 cli/sweep.ts 迁入后的行为等价
 */
import { describe, expect, it } from 'vitest';
import type { SpiceHappyConfig } from '../src/config.js';
import {
  MAX_MC_RUNS,
  MAX_SEED,
  MAX_TIMEOUT_MS,
  parseDistribution,
  parseMcSpec,
  parsePositiveInt,
  parseSeed,
  parseSolverId,
  parseSolverList,
  parseSweepSpec,
  parseTimeoutMs,
  parseTolerances,
} from '../src/core/validate/request.js';

const CFG: SpiceHappyConfig = {};
const DISABLE_QSPICE: SpiceHappyConfig = { solvers: { qspice: { enabled: false } } };
const ALL_DISABLED: SpiceHappyConfig = {
  solvers: { ltspice: { enabled: false }, ngspice: { enabled: false }, qspice: { enabled: false } },
};

describe('parseSolverList：solver 列表语义（run/compare/sweep 唯一来源）', () => {
  it('单个 id；大小写与空白宽容', () => {
    expect(parseSolverList('ltspice', CFG)).toEqual(['ltspice']);
    expect(parseSolverList(' LTspice , NgSpice ', CFG)).toEqual(['ltspice', 'ngspice']);
  });

  it('all = 所有 enabled 的求解器', () => {
    expect(parseSolverList('all', CFG)).toEqual(['ltspice', 'ngspice', 'qspice']);
    expect(parseSolverList('all', DISABLE_QSPICE)).toEqual(['ltspice', 'ngspice']);
  });

  it('重复项去重保序（all,ltspice 合法）', () => {
    expect(parseSolverList('ngspice,ngspice', CFG)).toEqual(['ngspice']);
    expect(parseSolverList('all,ltspice', CFG)).toEqual(['ltspice', 'ngspice', 'qspice']);
  });

  it('未知 id 报错并列出全部合法值', () => {
    expect(() => parseSolverList('ltspice,foo', CFG)).toThrow(/unknown solver 'foo'.*ltspice, ngspice, qspice, all/);
  });

  it('显式列出的 disabled solver 报错（审计 §8：与 run 对齐，不再静默）', () => {
    expect(() => parseSolverList('qspice', DISABLE_QSPICE)).toThrow(
      /solver 'qspice' is disabled in spicehappy\.json.*solvers\.qspice\.enabled/,
    );
  });

  it('all 展开后不含 disabled；全部 disabled 时报错', () => {
    expect(parseSolverList('all', DISABLE_QSPICE)).not.toContain('qspice');
    expect(() => parseSolverList('all', ALL_DISABLED)).toThrow(/resolved to 0 enabled solvers/);
  });

  it('空/未指定 → 明确报错', () => {
    expect(() => parseSolverList('', CFG)).toThrow(/no solvers requested/);
    expect(() => parseSolverList('  ', CFG)).toThrow(/no solvers requested/);
    expect(() => parseSolverList(undefined, CFG)).toThrow(/no solvers requested/);
  });

  it('context 前缀出现在错误消息里（定位是哪个请求）', () => {
    expect(() => parseSolverList('foo', CFG, { context: 'compare' })).toThrow(/^compare: /);
  });
});

describe('parseSolverId：--ref 等单值字段', () => {
  it('合法 id 归一化；未指定 → undefined', () => {
    expect(parseSolverId(' LTspice ')).toBe('ltspice');
    expect(parseSolverId(undefined)).toBeUndefined();
    expect(parseSolverId('')).toBeUndefined();
  });

  it('未知 id 报错', () => {
    expect(() => parseSolverId('foo', { flag: '--ref' })).toThrow(/--ref: unknown solver 'foo'/);
  });
});

describe('parseTimeoutMs：超时毫秒（替代 Number() 强转）', () => {
  it('接受 string 与 number；未指定/空串 → undefined', () => {
    expect(parseTimeoutMs('120000')).toBe(120_000);
    expect(parseTimeoutMs(120_000)).toBe(120_000);
    expect(parseTimeoutMs(undefined)).toBeUndefined();
    expect(parseTimeoutMs('')).toBeUndefined();
  });

  it('非数字 / NaN / 非正数 / 非有限值全部拒绝（修复前静默放行）', () => {
    expect(() => parseTimeoutMs('abc')).toThrow(/finite positive number of milliseconds.*abc/);
    expect(() => parseTimeoutMs('0')).toThrow(/finite positive/);
    expect(() => parseTimeoutMs('-5')).toThrow(/finite positive/);
    expect(() => parseTimeoutMs('1e999')).toThrow(/finite positive/); // Number('1e999')=Infinity
    expect(() => parseTimeoutMs(Number.NaN)).toThrow(/finite positive/);
  });

  it('上限 24h：恰好 24h 通过，超 1ms 拒绝', () => {
    expect(parseTimeoutMs(String(MAX_TIMEOUT_MS))).toBe(MAX_TIMEOUT_MS);
    expect(() => parseTimeoutMs(String(MAX_TIMEOUT_MS + 1))).toThrow(/exceeds the \d+ ms \(24h\) cap/);
  });
});

describe('parsePositiveInt / parseSeed：MC 数值字段', () => {
  it('runs：正整数，可带上限', () => {
    expect(parsePositiveInt('20', { flag: '--runs' })).toBe(20);
    expect(parsePositiveInt(undefined)).toBeUndefined();
    expect(() => parsePositiveInt('2.5', { flag: '--runs' })).toThrow(/--runs must be a positive integer/);
    expect(() => parsePositiveInt('0', { flag: '--runs' })).toThrow(/positive integer/);
    expect(() => parsePositiveInt('abc', { flag: '--runs' })).toThrow(/positive integer/);
    expect(() => parsePositiveInt(String(MAX_MC_RUNS + 1), { flag: '--runs', max: MAX_MC_RUNS })).toThrow(/exceeds the cap/);
  });

  it('seed：[0, 2^32] 整数（LCG 状态字宽）', () => {
    expect(parseSeed('42', { flag: '--seed' })).toBe(42);
    expect(parseSeed('0', { flag: '--seed' })).toBe(0);
    expect(parseSeed(String(MAX_SEED), { flag: '--seed' })).toBe(MAX_SEED);
    expect(() => parseSeed('-1', { flag: '--seed' })).toThrow(/integer in \[0, \d+\]/);
    expect(() => parseSeed('1.5', { flag: '--seed' })).toThrow(/integer in \[0, \d+\]/);
    expect(() => parseSeed(String(MAX_SEED + 1), { flag: '--seed' })).toThrow(/integer in \[0, \d+\]/);
  });
});

describe('parseTolerances：容差对象（修复"只 parse 不校验"）', () => {
  it('JSON 字符串与对象两种输入都接受', () => {
    expect(parseTolerances('{"gainDbAbs":0.5,"freqRelPct":5}')).toEqual({ gainDbAbs: 0.5, freqRelPct: 5 });
    expect(parseTolerances({ noiseRelPct: 3 })).toEqual({ noiseRelPct: 3 });
    expect(parseTolerances(undefined)).toBeUndefined();
  });

  it('非 JSON 字符串报错并给出示例形态', () => {
    expect(() => parseTolerances('{gainDbAbs:0.5}', { flag: '--tolerances' })).toThrow(/--tolerances must be JSON/);
  });

  it('非对象（数组/null/数字）报错', () => {
    expect(() => parseTolerances('[1,2]')).toThrow(/must be a JSON object/);
    expect(() => parseTolerances('null')).toThrow(/must be a JSON object/);
    expect(() => parseTolerances('5')).toThrow(/must be a JSON object/);
  });

  it('未知字段报错并列出合法字段', () => {
    expect(() => parseTolerances('{"gainDbAbs":0.5,"bogus":1}')).toThrow(/unknown field\(s\): bogus.*gainDbAbs, phaseAbsDeg/);
  });

  it('逐字段必须有限正数（字符串值/0/负数/Infinity 全拒）', () => {
    expect(() => parseTolerances('{"gainDbAbs":"0.5"}')).toThrow(/gainDbAbs must be a finite positive number.*"0\.5"/);
    expect(() => parseTolerances('{"gainDbAbs":0}')).toThrow(/gainDbAbs must be a finite positive number/);
    expect(() => parseTolerances('{"freqRelPct":-5}')).toThrow(/freqRelPct must be a finite positive number/);
    expect(() => parseTolerances('{"valueAbs":1e999}')).toThrow(/valueAbs must be a finite positive number/);
  });

  it('全部六个容差字段均可覆盖', () => {
    const out = parseTolerances('{"gainDbAbs":1,"phaseAbsDeg":2,"freqRelPct":3,"valueRelPct":4,"valueAbs":5,"noiseRelPct":6}');
    expect(out).toEqual({ gainDbAbs: 1, phaseAbsDeg: 2, freqRelPct: 3, valueRelPct: 4, valueAbs: 5, noiseRelPct: 6 });
  });
});

describe('parseSweepSpec / parseMcSpec / parseDistribution（自 cli/sweep.ts 迁入）', () => {
  it('lin/log/list 三种规格解析（SPICE 后缀生效）', () => {
    expect(parseSweepSpec('R=lin:1k:100k:11')).toMatchObject({ param: 'R', kind: 'lin', start: 1000, stop: 100_000, points: 11 });
    expect(parseSweepSpec('R=log:1k:100k:3')).toMatchObject({ kind: 'log', start: 1000, stop: 100_000, points: 3 });
    expect(parseSweepSpec('R=list:1k,10k,100k')).toMatchObject({ kind: 'list', values: [1000, 10_000, 100_000] });
  });

  it('规格错误：缺 =、未知 kind、lin 缺点数、list 非数字', () => {
    expect(() => parseSweepSpec('nokin')).toThrow(/must be Name=kind/);
    expect(() => parseSweepSpec('R=exp:1:2:3')).toThrow(/unknown sweep kind 'exp'/);
    expect(() => parseSweepSpec('R=lin:1:100')).toThrow(/lin needs start:stop:points/);
    expect(() => parseSweepSpec('R=list:1k,abc')).toThrow(/invalid SPICE value: abc/);
  });

  it('mc 规格：多参数、分布透传；tol >= 0（新增校验）', () => {
    const mc = parseMcSpec('R:1k:0.05,C:1u:0.1', 20, 42, 'normal');
    expect(mc.runs).toBe(20);
    expect(mc.seed).toBe(42);
    expect(mc.params).toHaveLength(2);
    expect(mc.params[0]).toMatchObject({ param: 'R', nominal: 1000, tol: 0.05, distribution: 'normal' });
    expect(() => parseMcSpec('R:1k:-0.05', 20, 1, 'uniform')).toThrow(/tol must be finite and >= 0/);
    expect(() => parseMcSpec('R:1k', 20, 1, 'uniform')).toThrow(/must be Name:nominal:tol/);
    expect(() => parseMcSpec('R:xx:0.05', 20, 1, 'uniform')).toThrow(/invalid SPICE value: xx/);
  });

  it('distribution：默认 uniform；未知值报错（修复前静默按 uniform）', () => {
    expect(parseDistribution(undefined)).toBe('uniform');
    expect(parseDistribution('NORMAL')).toBe('normal');
    expect(() => parseDistribution('gauss', { flag: '--distribution' })).toThrow(/--distribution must be 'uniform' or 'normal'/);
  });
});
