/**
 * 合成最小 .TSC 字节的测试夹具构造器。
 *
 * 用途：fail-closed 回归测试不依赖厂商样例（TINA 安装不随仓库分发，CI 上不存在）。
 * 只构造 `tsc-reader` / `tsc.ts` 能识别的记录子集：
 *   - OBSS 文件头 + 严格文本记录（版本字符串、内嵌模型文本、.LIB 引用）；
 *   - 组件记录（tag = typeId + 1，magic `02 42 00`，按记录版本 0x42 的固定
 *     字段偏移写 value / type57 模型名）；
 *   - type57 子电路的 pin 记录。
 *
 * 字段布局以 `src/core/tina/tsc-reader.ts` 的注释为准；这里不做真实电路校验，
 * 只保证扫描器能稳定解析出预期的组件/模型/文本，用于验证导出器的 fail-closed 行为。
 */

const VALUE_BLOCK_OFFSET = 0x36; // TSC_VALUE_FIELD_OFFSET[0x42]
const PIN_RECORD_LEN = 0x36;
const PIN_OFFSET_IN_RECORD = 0x1d;
const DEFAULT_SYMBOL_ID = 'T_0123456789ABCDEF';

export interface FixtureComponent {
  /** 组件类型；记录 tag = typeId + 1。 */
  typeId: number;
  name: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  f1?: number;
  flags?: number;
  flags2?: number;
  pinCount?: number;
  symbolId?: string;
  /** R/C/L/V/I 等数值字段（写在该记录版本固定偏移）。 */
  value?: number;
  /** type57 子电路的模型名。 */
  modelName?: string;
  /** type16 波形 payload。 */
  waveform?: FixtureWaveform;
  /** 属性块额外补零字节。 */
  blockPad?: number;
  /** 属性块额外文本（如 type64/87/88 的内嵌 `.MODEL ...` 文本），从块偏移 0x40 写入。 */
  blockText?: string;
}

export interface FixturePin {
  text: string;
  dx: number;
  dy: number;
}

/**
 * type16 波形 payload（写在 value 之后：`valueOffset+9` 是波形类型字节，
 * `valueOffset+10` 起是变体 payload）。
 */
export interface FixtureWaveform {
  /** 波形类型：2 PULSE / 3 六段 / 4 SIN / 5 方波 / 6 三角波 / 9 PWL */
  code: number;
  /** type9 PWL：每条记录内的点对（一条记录可含多对，TINA 两种打包变体都支持） */
  pwlRecords?: Array<string | string[]>;
  /** 其它类型的显式 payload（从 valueOffset+10 开始写） */
  payload?: Buffer;
}

/** 构造 PWL(type9) payload：u32 记录数 + 每条（u8 len + "t v ..." + NUL + 4B 尾）。 */
export function pwlPayload(records: Array<string | string[]>): Buffer {
  if (records.length === 0) throw new Error('pwlPayload needs at least one record');
  const parts: Buffer[] = [u32(records.length)];
  for (const record of records) {
    const pairs = Array.isArray(record) ? record : [record];
    if (pairs.length === 0) throw new Error('pwlPayload record must not be empty');
    const body = Buffer.concat([Buffer.from(`${pairs.join(' ')}\0`, 'latin1')]);
    if (body.length > 250) throw new Error(`PWL record too long: ${body.length} bytes`);
    parts.push(Buffer.from([body.length]), body, Buffer.alloc(4, 0));
  }
  return Buffer.concat(parts);
}

export interface TscFixtureOptions {
  /** 写入头部的 TINA 版本字符串（如 `TINA 7.0.26.22 SF-TI`）；不传则不写。 */
  tinaVersion?: string;
  /** 额外严格文本记录（内嵌 .SUBCKT 模型文本等）。 */
  textRecords?: string[];
  /** 组件记录（追加在文本记录之后）。 */
  components?: FixtureComponent[];
  /** type57 子电路的 pin 记录（追加在组件之后，需紧跟其宿主组件）。 */
  pins?: FixturePin[];
  /** 原始 .LIB 引用（写进一条文本记录，供 loadModelLibraries 探测缺失库）。 */
  libRefs?: string[];
}

function u16(value: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value);
  return b;
}

function i16(value: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeInt16LE(value);
  return b;
}

function u32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

/** 一条严格文本记录：4×NUL + u8 len + text + NUL（首条前面额外再补 1 个 NUL）。 */
function textRecord(text: string, first: boolean): Buffer {
  const body = Buffer.concat([Buffer.from(text, 'latin1'), Buffer.from([0])]);
  if (body.length > 250) throw new Error(`TSC text record too long: ${body.length} bytes`);
  return Buffer.concat([Buffer.alloc(first ? 5 : 4, 0), Buffer.from([body.length]), body]);
}

function componentRecord(c: FixtureComponent): Buffer {
  const symbolId = c.symbolId ?? DEFAULT_SYMBOL_ID;
  const name = Buffer.from(`${c.name}\0`, 'latin1');
  const id = Buffer.from(symbolId, 'latin1');
  const pinCount = c.pinCount ?? 2;
  if (pinCount < 1 || pinCount > 64) throw new Error(`invalid pinCount ${pinCount}`);
  if (name.length > 64) throw new Error(`component name too long: ${c.name}`);

  const hasValue = c.value !== undefined;
  const hasModel = c.modelName !== undefined;
  const waveformPayload = c.waveform
    ? (c.waveform.code === 9
      ? pwlPayload(c.waveform.pwlRecords ?? [])
      : (c.waveform.payload ?? Buffer.alloc(0)))
    : null;
  // type9 的 payload 从 valueOffset+14 开始（+10..+13 是 4B 保留/计数字段），
  // 其它波形的变体参数字段从 valueOffset+10 开始（见 readGeneratorWaveform）。
  const waveformOffset = c.waveform?.code === 9 ? 14 : 10;
  let blockLen = 0;
  if (hasValue) blockLen = Math.max(blockLen, VALUE_BLOCK_OFFSET + 8);
  if (hasModel) blockLen = Math.max(blockLen, 5 + 1 + Buffer.byteLength(c.modelName!, 'latin1') + 1);
  if (waveformPayload) blockLen = Math.max(blockLen, VALUE_BLOCK_OFFSET + waveformOffset + waveformPayload.length);
  if (c.blockText !== undefined) blockLen = Math.max(blockLen, 0x40 + Buffer.byteLength(c.blockText, 'latin1') + 1);
  blockLen += c.blockPad ?? 0;
  const block = Buffer.alloc(blockLen, 0);
  if (hasValue) block.writeDoubleLE(c.value!, VALUE_BLOCK_OFFSET);
  if (c.blockText !== undefined) Buffer.from(c.blockText, 'latin1').copy(block, 0x40);
  if (hasModel) {
    const model = Buffer.from(`${c.modelName!}\0`, 'latin1');
    block[5] = model.length;
    model.copy(block, 6);
  }
  if (c.waveform) {
    block[VALUE_BLOCK_OFFSET + 9] = c.waveform.code;
    if (waveformPayload) waveformPayload.copy(block, VALUE_BLOCK_OFFSET + waveformOffset);
  }

  return Buffer.concat([
    Buffer.from([(c.typeId + 1) & 0xff]), // tag
    Buffer.from([0x02, 0x42, 0x00]), // 记录 magic（高字节 0x42 → value 偏移 +0x36）
    u32(c.x ?? 0),
    u16(c.y ?? 0),
    u16(c.w ?? 0),
    i16(c.h ?? 0),
    i16(c.f1 ?? 0),
    Buffer.from([c.flags ?? 0, name.length]),
    name,
    u16(c.flags2 ?? 0),
    u16(pinCount),
    u16(0), // reserved
    Buffer.from([id.length]),
    id,
    Buffer.from([1, 0]), // descLen=1 + NUL desc
    block,
  ]);
}

function pinRecord(pin: FixturePin): Buffer {
  const text = Buffer.from(`${pin.text}\0`, 'latin1');
  if (text.length < 1 || text.length > 8) throw new Error(`invalid pin text: ${pin.text}`);
  const b = Buffer.alloc(PIN_RECORD_LEN, 0);
  Buffer.from([0x03, 0x01, 0x00, 0x00, 0x2a, 0x00, 0x00, 0x00]).copy(b, 0);
  b[8] = text.length;
  text.copy(b, 9);
  b.writeInt16LE(pin.dx, PIN_OFFSET_IN_RECORD);
  b.writeInt16LE(pin.dy, PIN_OFFSET_IN_RECORD + 2);
  return b;
}

/** 构造一段最小可解析的 .TSC 字节。 */
export function buildTscFixture(opts: TscFixtureOptions = {}): Buffer {
  const parts: Buffer[] = [Buffer.from('OBSS\x1a\x01', 'latin1')];

  const texts: string[] = [];
  if (opts.tinaVersion) texts.push(opts.tinaVersion);
  for (const ref of opts.libRefs ?? []) texts.push(ref);
  for (const text of opts.textRecords ?? []) texts.push(text);

  texts.forEach((text, idx) => parts.push(textRecord(text, idx === 0)));

  for (const c of opts.components ?? []) parts.push(componentRecord(c));
  for (const pin of opts.pins ?? []) parts.push(pinRecord(pin));

  return Buffer.concat(parts);
}
