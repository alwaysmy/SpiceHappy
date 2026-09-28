/** Parsed waveform data from a SPICE raw file (LTspice / ngspice dialects). */

export type Series =
  | { kind: 'real'; data: Float64Array }
  | { kind: 'complex'; re: Float64Array; im: Float64Array };

export interface RawVariable {
  name: string;
  type: string;
}

export interface RawPlot {
  title: string;
  plotname: string;
  date?: string;
  command?: string;
  flags: string[];
  /** All header key/value pairs as written (keys title-cased). */
  rawParams: Record<string, string>;
  variables: RawVariable[];
  nPoints: number;
  /** Parallel to `variables`. */
  series: Series[];
}

export type RawDialect = 'ltspice' | 'ngspice' | 'qspice';

export interface RawFile {
  dialect: RawDialect;
  encoding: 'utf8' | 'utf16le';
  /** 'binary' interleaved records or 'ascii' text values section. */
  rawType: 'binary' | 'ascii';
  plots: RawPlot[];
}
