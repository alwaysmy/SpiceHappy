import type { RawDialect, RawFile, RawPlot, RawVariable, Series } from './types.js';

/**
 * Parser for SPICE raw files (LTspice, ngspice, QSPICE dialects).
 *
 * Scans headers directly on raw Buffer bytes so large binary `.raw` files are
 * never decoded into V8 strings (avoiding 2-3x memory spikes and the ~512 MB
 * V8 string limit). Only header slices (and ASCII `Values:` bodies) are decoded.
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
  /** Byte offset of the first data byte immediately following the terminator newline. */
  dataStartByte: number;
}

/** Find the next newline byte offset in `buf` starting at `pos` (UTF-8 or UTF-16LE). */
function findLineEndByte(buf: Buffer, pos: number, encoding: 'utf8' | 'utf16le'): { eol: number; next: number } {
  if (encoding === 'utf8') {
    const idx = buf.indexOf(0x0a, pos);
    if (idx < 0) return { eol: buf.length, next: buf.length };
    return { eol: idx, next: idx + 1 };
  }
  // UTF-16LE: scan 2-byte code units for 0x000A (`\n`).
  const limit = buf.length - 1;
  for (let i = pos; i < limit; i += 2) {
    if (buf[i] === 0x0a && buf[i + 1] === 0x00) {
      return { eol: i, next: i + 2 };
    }
  }
  return { eol: buf.length, next: buf.length };
}

/** Locate the next `Title:` marker in `buf` at or after `fromByte`. */
function findTitleByte(buf: Buffer, fromByte: number, encoding: 'utf8' | 'utf16le'): number {
  const needle = encoding === 'utf16le' ? Buffer.from('Title:', 'utf16le') : Buffer.from('Title:', 'utf8');
  return buf.indexOf(needle, fromByte);
}

/** Parse a single raw header directly from `buf` starting at `fromByte`. */
function parseHeaderFromBuffer(buf: Buffer, fromByte: number, encoding: 'utf8' | 'utf16le'): ParsedHeader {
  const rawParams: Record<string, string> = {};
  const variables: RawVariable[] = [];
  let inVariables = false;

  let pos = fromByte;
  while (pos < buf.length) {
    const { eol, next } = findLineEndByte(buf, pos, encoding);
    const line = buf.subarray(pos, eol).toString(encoding).trim();
    const lower = line.toLowerCase();
    if (lower === 'binary:' || lower === 'values:') {
      return {
        rawParams,
        variables,
        terminator: lower as 'binary:' | 'values:',
        dataStartByte: next,
      };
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
    if (next <= pos) break;
    pos = next;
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

function plotFields(
  rawParams: Record<string, string>,
  plotname: string,
  flags: string[],
  variables: RawVariable[],
  nPoints: number,
  series: Series[],
): RawPlot {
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
): { plot: RawPlot; consumedBytes: number } {
  const { plotname, flags, nPoints } = parseCommon(rawParams, variables);
  const kind = resolveValueKind(dialect, flags, plotname);
  const recSize = recordSizeOf(kind, variables.length);
  const totalBytes = nPoints * recSize;
  if (dataBuf.length < totalBytes) {
    throw new RawParseError(
      `Raw file truncated: need ${nPoints} * ${recSize} bytes of data but only ${dataBuf.length} remain`,
    );
  }

  const axis = new Float64Array(nPoints);
  const axisIm = kind.complex ? new Float64Array(nPoints) : null;
  const nVals = variables.length - 1;
  const values: Series[] = new Array<Series>(nVals);
  for (let v = 0; v < nVals; v++) {
    values[v] = kind.complex
      ? { kind: 'complex', re: new Float64Array(nPoints), im: new Float64Array(nPoints) }
      : { kind: 'real', data: new Float64Array(nPoints) };
  }

  const view = new DataView(dataBuf.buffer, dataBuf.byteOffset, totalBytes);
  let off = 0;
  if (kind.complex) {
    const complexVals = values as Array<{ kind: 'complex'; re: Float64Array; im: Float64Array }>;
    for (let p = 0; p < nPoints; p++) {
      axis[p] = view.getFloat64(off, true);
      if (kind.axisBytes === 16) {
        axisIm![p] = view.getFloat64(off + 8, true);
        off += 16;
      } else {
        off += 8;
      }
      for (let v = 0; v < nVals; v++) {
        const s = complexVals[v]!;
        s.re[p] = view.getFloat64(off, true);
        s.im[p] = view.getFloat64(off + 8, true);
        off += 16;
      }
    }
  } else {
    const realVals = values as Array<{ kind: 'real'; data: Float64Array }>;
    const f32 = kind.valueBytes === 4;
    for (let p = 0; p < nPoints; p++) {
      axis[p] = kind.axisBytes === 4 ? view.getFloat32(off, true) : view.getFloat64(off, true);
      off += kind.axisBytes;
      if (f32) {
        for (let v = 0; v < nVals; v++) {
          realVals[v]!.data[p] = view.getFloat32(off, true);
          off += 4;
        }
      } else {
        for (let v = 0; v < nVals; v++) {
          realVals[v]!.data[p] = view.getFloat64(off, true);
          off += 8;
        }
      }
    }
  }

  const series: Series[] = [
    axisIm ? { kind: 'complex', re: axis, im: axisIm } : { kind: 'real', data: axis },
    ...values,
  ];
  return { plot: plotFields(rawParams, plotname, flags, variables, nPoints, series), consumedBytes: totalBytes };
}

function readAsciiPlot(
  buf: Buffer,
  startByte: number,
  encoding: 'utf8' | 'utf16le',
  rawParams: Record<string, string>,
  variables: RawVariable[],
  dialect: RawDialect,
): { plot: RawPlot; endByte: number } {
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

  let pos = startByte;
  const nextLine = (): string => {
    const { eol, next } = findLineEndByte(buf, pos, encoding);
    const line = buf.subarray(pos, eol).toString(encoding).trim();
    pos = next;
    return line;
  };

  for (let p = 0; p < nPoints; p++) {
    for (let v = 0; v < variables.length; v++) {
      let line = nextLine();
      while (line === '' && pos < buf.length) line = nextLine();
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
  return { plot: plotFields(rawParams, plotname, flags, variables, nPoints, series), endByte: pos };
}

/**
 * Parse a raw file buffer. `dialectHint` overrides auto-detection (needed for
 * old ngspice < 44 files without a Command: header).
 */
export function parseRaw(buf: Buffer, dialectHint?: RawDialect): RawFile {
  const encoding = detectEncoding(buf);
  const plots: RawPlot[] = [];
  let rawType: RawFile['rawType'] = 'binary';
  let cursorByte = 0;

  while (cursorByte < buf.length) {
    const titleByte = findTitleByte(buf, cursorByte, encoding);
    if (titleByte < 0) break;
    const header = parseHeaderFromBuffer(buf, titleByte, encoding);
    const dialect = dialectHint ?? detectDialect(header.rawParams);
    if (header.terminator === 'binary:') {
      const { plot, consumedBytes } = readBinaryPlot(
        buf.subarray(header.dataStartByte),
        header.rawParams,
        header.variables,
        dialect,
      );
      plots.push(plot);
      cursorByte = header.dataStartByte + consumedBytes;
      rawType = 'binary';
    } else {
      const { plot, endByte } = readAsciiPlot(
        buf,
        header.dataStartByte,
        encoding,
        header.rawParams,
        header.variables,
        dialect,
      );
      plots.push(plot);
      cursorByte = endByte;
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
