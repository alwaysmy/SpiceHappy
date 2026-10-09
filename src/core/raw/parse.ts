import type { RawDialect, RawFile, RawPlot, RawVariable, Series } from './types.js';

/**
 * Parser for SPICE raw files, ported from the layout documentation and reference
 * behavior of Python spicelib (RawRead), supporting LTspice and ngspice dialects:
 *
 * - Header: UTF-16LE (LTspice) or UTF-8 (ngspice), key/value lines, a
 *   `Variables:` block, terminated by a `Binary:` or `Values:` line.
 * - Binary data (per point, interleaved):
 *     LTspice TRAN/DC/OP: axis float64 + values float32
 *     LTspice with `double` flag: everything float64
 *     AC (complex): every entry is 2x float64 (re, im); QSPICE AC axis is float64
 *     ngspice: everything float64 (or complex) — never float32
 * - ASCII data (`Values:`): one line per value; the first line of each point is
 *   prefixed with the point index; complex values are `re,im`.
 * - Multiple plots (stepped runs) are concatenated headers+bodies; we loop.
 */

export class RawParseError extends Error {}

/** LTspice writes the header as UTF-16LE (null bytes interleaved); ngspice uses UTF-8. */
function detectEncoding(buf: Buffer): 'utf8' | 'utf16le' {
  const probe = buf.subarray(0, Math.min(256, buf.length));
  let zeros = 0;
  for (const b of probe) if (b === 0) zeros++;
  return zeros > probe.length / 8 ? 'utf16le' : 'utf8';
}

function detectDialect(rawParams: Record<string, string>): RawDialect {
  const command = (rawParams['Command'] ?? '').toLowerCase();
  if (command.includes('ltspice')) return 'ltspice';
  if (command.includes('qspice')) return 'qspice';
  if (command.includes('ngspice')) return 'ngspice';
  // Old ngspice (< 44) has no Command: line and cannot be auto-detected.
  throw new RawParseError(
    'Cannot detect raw file dialect (no recognizable Command: header). Pass an explicit dialect.',
  );
}

interface ParsedHeader {
  rawParams: Record<string, string>;
  variables: RawVariable[];
  terminator: 'binary:' | 'values:';
  /** Char offset of the data start, relative to `fromChar`. */
  dataOffsetChars: number;
}

function parseHeader(text: string, fromChar: number): ParsedHeader {
  const rawParams: Record<string, string> = {};
  const variables: RawVariable[] = [];
  let inVariables = false;

  // Scan line by line with exact char offsets (handles \n and \r\n endings).
  let pos = fromChar;
  for (;;) {
    let eol = text.indexOf('\n', pos);
    if (eol < 0) eol = text.length;
    const line = text.slice(pos, eol).trim();
    const lower = line.toLowerCase();
    if (lower === 'binary:' || lower === 'values:') {
      return { rawParams, variables, terminator: lower as 'binary:' | 'values:', dataOffsetChars: eol + 1 - fromChar };
    }
    if (inVariables) {
      if (line !== '') {
        const parts = line.split('\t').filter((p) => p !== '');
        // ngspice appends e.g. `grid=3` after the type; take the first three fields.
        if (parts.length >= 3) variables.push({ name: parts[1]!, type: parts[2]! });
      }
    } else if (lower.startsWith('variables:')) {
      inVariables = true;
    } else {
      const colon = line.indexOf(':');
      if (colon > 0) rawParams[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
    if (eol >= text.length) break;
    pos = eol + 1;
  }
  throw new RawParseError('Raw header not terminated by Binary:/Values: line');
}

interface ValueKind {
  axisBytes: 4 | 8 | 16;
  valueBytes: 4 | 8 | 16;
  complex: boolean;
}

/** Per spicelib: LTspice uses float32 values (float64 axis); ngspice/qspice always 8-byte. */
function resolveValueKind(dialect: RawDialect, flags: string[], plotname: string): ValueKind {
  const complex = flags.includes('complex') || plotname.toLowerCase() === 'ac analysis';
  if (complex) {
    return { axisBytes: dialect === 'qspice' ? 8 : 16, valueBytes: 16, complex: true };
  }
  if (dialect === 'ltspice') {
    const double = flags.includes('double');
    return { axisBytes: 8, valueBytes: double ? 8 : 4, complex: false };
  }
  return { axisBytes: 8, valueBytes: 8, complex: false };
}

function recordSizeOf(kind: ValueKind, nVariables: number): number {
  return kind.axisBytes + kind.valueBytes * (nVariables - 1);
}

function parseCommon(rawParams: Record<string, string>, variables: RawVariable[]) {
  const plotname = rawParams['Plotname'] ?? '';
  const flags = (rawParams['Flags'] ?? '').split(/\s+/).filter(Boolean);
  const nPoints = Number.parseInt(rawParams['No. Points'] ?? '', 10);
  if (!Number.isFinite(nPoints) || nPoints <= 0) {
    throw new RawParseError(`Invalid No. Points: ${rawParams['No. Points']}`);
  }
  if (variables.length === 0) throw new RawParseError('Raw header has no variables');
  return { plotname, flags, nPoints };
}

function plotFields(rawParams: Record<string, string>, plotname: string, flags: string[], variables: RawVariable[], nPoints: number, series: Series[]): RawPlot {
  return {
    title: rawParams['Title'] ?? '',
    plotname,
    ...(rawParams['Date'] ? { date: rawParams['Date'] } : {}),
    ...(rawParams['Command'] ? { command: rawParams['Command'] } : {}),
    flags,
    rawParams,
    variables,
    nPoints,
    series,
  };
}

function readBinaryPlot(
  dataBuf: Buffer,
  rawParams: Record<string, string>,
  variables: RawVariable[],
  dialect: RawDialect,
): RawPlot {
  const { plotname, flags, nPoints } = parseCommon(rawParams, variables);
  const kind = resolveValueKind(dialect, flags, plotname);
  const recSize = recordSizeOf(kind, variables.length);
  if (dataBuf.length < nPoints * recSize) {
    throw new RawParseError(
      `Raw file truncated: need ${nPoints} * ${recSize} bytes of data but only ${dataBuf.length} remain`,
    );
  }

  const axis = new Float64Array(nPoints);
  const axisIm = kind.complex ? new Float64Array(nPoints) : null;
  const values: Series[] = [];
  for (let v = 1; v < variables.length; v++) {
    values.push(
      kind.complex
        ? { kind: 'complex', re: new Float64Array(nPoints), im: new Float64Array(nPoints) }
        : { kind: 'real', data: new Float64Array(nPoints) },
    );
  }

  const view = new DataView(dataBuf.buffer, dataBuf.byteOffset, dataBuf.byteLength);
  let off = 0;
  for (let p = 0; p < nPoints; p++) {
    if (kind.axisBytes === 16) {
      axis[p] = view.getFloat64(off, true);
      axisIm![p] = view.getFloat64(off + 8, true);
      off += 16;
    } else {
      axis[p] = kind.axisBytes === 4 ? view.getFloat32(off, true) : view.getFloat64(off, true);
      off += kind.axisBytes;
    }
    for (let v = 1; v < variables.length; v++) {
      const s = values[v - 1]!;
      if (s.kind === 'complex') {
        s.re[p] = view.getFloat64(off, true);
        s.im[p] = view.getFloat64(off + 8, true);
        off += 16;
      } else if (kind.valueBytes === 4) {
        s.data[p] = view.getFloat32(off, true);
        off += 4;
      } else {
        s.data[p] = view.getFloat64(off, true);
        off += 8;
      }
    }
  }

  const series: Series[] = [
    axisIm ? { kind: 'complex', re: axis, im: axisIm } : { kind: 'real', data: axis },
    ...values,
  ];
  return plotFields(rawParams, plotname, flags, variables, nPoints, series);
}

function readAsciiPlot(
  text: string,
  startChar: number,
  rawParams: Record<string, string>,
  variables: RawVariable[],
  dialect: RawDialect,
): { plot: RawPlot; endChar: number } {
  const { plotname, flags, nPoints } = parseCommon(rawParams, variables);
  const kind = resolveValueKind(dialect, flags, plotname);
  const isComplex = kind.complex;

  const axis = new Float64Array(nPoints);
  const axisIm = isComplex ? new Float64Array(nPoints) : null;
  const values: Series[] = [];
  for (let v = 1; v < variables.length; v++) {
    values.push(
      isComplex
        ? { kind: 'complex', re: new Float64Array(nPoints), im: new Float64Array(nPoints) }
        : { kind: 'real', data: new Float64Array(nPoints) },
    );
  }

  let pos = startChar;
  const nextLine = (): string => {
    let eol = text.indexOf('\n', pos);
    if (eol < 0) eol = text.length;
    const line = text.slice(pos, eol).trim();
    pos = eol + 1;
    return line;
  };

  for (let p = 0; p < nPoints; p++) {
    for (let v = 0; v < variables.length; v++) {
      let line = nextLine();
      while (line === '' && pos < text.length) line = nextLine();
      if (line === '') throw new RawParseError(`Unexpected end of ASCII raw data at point ${p}, variable ${v}`);
      if (v === 0) {
        const tab = line.indexOf('\t');
        const idx = Number.parseInt(tab >= 0 ? line.slice(0, tab) : line, 10);
        if (idx !== p) throw new RawParseError(`ASCII raw data out of sequence: expected point ${p}, got ${idx}`);
        if (tab >= 0) line = line.slice(tab + 1).trim();
      }
      if (isComplex) {
        const comma = line.indexOf(',');
        const re = Number.parseFloat(comma >= 0 ? line.slice(0, comma) : line);
        const im = comma >= 0 ? Number.parseFloat(line.slice(comma + 1)) : 0;
        // 审计 §6: 实部与虚部都必须是有限数——'1,bogus' 不得静默变成 NaN 虚部
        if (!Number.isFinite(re) || !Number.isFinite(im)) {
          throw new RawParseError(`Invalid complex value "${line}" at point ${p}`);
        }
        if (v === 0) {
          axis[p] = re;
          axisIm![p] = im;
        } else {
          const s = values[v - 1] as { kind: 'complex'; re: Float64Array; im: Float64Array };
          s.re[p] = re;
          s.im[p] = im;
        }
      } else {
        const val = Number.parseFloat(line);
        if (!Number.isFinite(val)) throw new RawParseError(`Invalid value "${line}" at point ${p}`);
        if (v === 0) axis[p] = val;
        else (values[v - 1] as { kind: 'real'; data: Float64Array }).data[p] = val;
      }
    }
  }

  const series: Series[] = [
    axisIm ? { kind: 'complex', re: axis, im: axisIm } : { kind: 'real', data: axis },
    ...values,
  ];
  return { plot: plotFields(rawParams, plotname, flags, variables, nPoints, series), endChar: pos };
}

/**
 * Parse a raw file buffer. `dialectHint` overrides auto-detection (needed for
 * old ngspice < 44 files without a Command: header).
 */
export function parseRaw(buf: Buffer, dialectHint?: RawDialect): RawFile {
  const encoding = detectEncoding(buf);
  const bytesPerChar = encoding === 'utf16le' ? 2 : 1;
  const text = encoding === 'utf16le' ? buf.toString('utf16le') : buf.toString('utf8');

  const plots: RawPlot[] = [];
  let rawType: RawFile['rawType'] = 'binary';
  let cursorChar = 0;

  // 字符位置 ↔ 字节位置换算：UTF-8 头部含多字节字符（如中文 Title）时二者不相等，
  // 二进制数据起点必须按【字节】计算（审计 §6：旧实现 dataChar * 1 当字节用，
  // 头部每多一个多字节字符数据就错位 1+ 字节）。
  const charToByte = (c: number): number =>
    encoding === 'utf16le' ? c * 2 : Buffer.byteLength(text.slice(0, c), 'utf8');
  const byteToChar = (b: number): number =>
    encoding === 'utf16le' ? b / 2 : buf.toString('utf8', 0, b).length;

  for (;;) {
    const titleChar = text.indexOf('Title:', cursorChar);
    if (titleChar < 0) break;
    const header = parseHeader(text, titleChar);
    const dialect = dialectHint ?? detectDialect(header.rawParams);
    const dataChar = titleChar + header.dataOffsetChars;
    if (header.terminator === 'binary:') {
      const dataByte = charToByte(dataChar);
      const plot = readBinaryPlot(buf.subarray(dataByte), header.rawParams, header.variables, dialect);
      plots.push(plot);
      const kind = resolveValueKind(dialect, plot.flags, plot.plotname);
      cursorChar = byteToChar(dataByte + plot.nPoints * recordSizeOf(kind, plot.variables.length));
      rawType = 'binary';
    } else {
      const { plot, endChar } = readAsciiPlot(text, dataChar, header.rawParams, header.variables, dialect);
      plots.push(plot);
      cursorChar = endChar;
      rawType = 'ascii';
    }
  }

  if (plots.length === 0) throw new RawParseError('No plots found in raw file');
  return {
    dialect: dialectHint ?? detectDialect(plots[0]!.rawParams),
    encoding,
    rawType,
    plots,
  };
}
