import type { RawFile, RawPlot } from '../raw/types.js';

export interface OpRailInfo {
  vMin: number;
  vMax: number;
  span: number;
}

export interface ClampedNodeDiag {
  node: string;
  voltage: number;
  rail: 'high' | 'low';
  marginV: number;
}

export interface NearZeroBranchDiag {
  branch: string;
  current: number;
}

export type DiodeRegion = 'FORWARD' | 'REVERSE' | 'BREAKDOWN' | 'ZERO';
export type BjtRegion = 'CUTOFF' | 'ACTIVE' | 'SAT' | 'REVERSE_ACTIVE';
export type MosRegion = 'CUTOFF' | 'LINEAR' | 'SAT';

export type DeviceOpDiag =
  | {
      kind: 'D';
      name: string;
      region: DiodeRegion;
      vd: number;
      id: number;
    }
  | {
      kind: 'Q';
      name: string;
      polarity: 'NPN' | 'PNP';
      region: BjtRegion;
      vbe: number;
      vbc: number;
      vce: number;
      ic: number;
      ib: number;
    }
  | {
      kind: 'M';
      name: string;
      polarity: 'NMOS' | 'PMOS';
      region: MosRegion;
      vgs: number;
      vds: number;
      vth: number;
      vov: number;
      id: number;
    };

export interface OpDiagnostics {
  plotname: string;
  rails: OpRailInfo | null;
  clampedNodes: ClampedNodeDiag[];
  nearZeroBranches: NearZeroBranchDiag[];
  nonFinite: string[];
  /** Exact per-device operating regions (populated by the native engine). */
  devices?: DeviceOpDiag[];
  summary: {
    nodeCount: number;
    branchCount: number;
    clampedCount: number;
    nearZeroBranchCount: number;
    nonFiniteCount: number;
    deviceCount?: number;
    deviceRegionCounts?: Record<string, number>;
  };
}

/** Attach per-device operating-point region diagnostics onto an OpDiagnostics report. */
export function attachDeviceDiagnostics(base: OpDiagnostics, devices: DeviceOpDiag[]): OpDiagnostics {
  const counts: Record<string, number> = {};
  for (const d of devices) {
    const key = `${d.kind}:${d.region}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return {
    ...base,
    devices,
    summary: {
      ...base.summary,
      deviceCount: devices.length,
      deviceRegionCounts: counts,
    },
  };
}

export interface OpDiagOptions {
  /** Margin from min/max rail to consider a node rail-clamped (default 50 mV). */
  clampThresholdV?: number;
  /** Current magnitude below which a branch is flagged as near-zero (default 1 nA). */
  zeroCurrentThresholdA?: number;
}

const SUPPLY_NAME_RE =
  /^v\((?:0|gnd!?|ground|(?:[adp]?v(?:dd|cc|ee|ss)|vpos|vneg|vsup|vbatt?|vin)(?:[_a-z0-9]*)?)\)$/i;
const CAP_CURRENT_RE = /^i\(c[^)]*\)$/i;

function pickOpPlot(raw: RawFile): RawPlot | null {
  for (const p of raw.plots) {
    if (/operating\s*point/i.test(p.plotname)) return p;
  }
  return null;
}

/**
 * Extract structured operating-point diagnostics from a parsed raw file:
 * - detected voltage rail span (`vMin` .. `vMax`)
 * - non-supply nodes clamped near rails (catches saturated/stuck amplifier stages)
 * - near-zero branch currents (catches zero-current startup deadlocks)
 * - non-finite values
 */
export function diagnoseOperatingPoint(raw: RawFile, opts: OpDiagOptions = {}): OpDiagnostics | null {
  const plot = pickOpPlot(raw);
  if (!plot || plot.nPoints < 1) return null;

  const clampThresholdV = opts.clampThresholdV ?? 0.05;
  const zeroCurrentThresholdA = opts.zeroCurrentThresholdA ?? 1e-9;

  const voltages: Array<{ name: string; value: number }> = [];
  const branches: Array<{ name: string; value: number }> = [];
  const nonFinite: string[] = [];

  for (let i = 0; i < plot.variables.length; i++) {
    const v = plot.variables[i]!;
    const s = plot.series[i];
    if (!s || s.kind !== 'real' || s.data.length === 0) continue;
    const val = s.data[0]!;
    if (!Number.isFinite(val)) {
      nonFinite.push(v.name);
      continue;
    }
    const lower = v.name.toLowerCase();
    const isVoltage = v.type.toLowerCase() === 'voltage' || lower.startsWith('v(');
    const isCurrent = v.type.toLowerCase() === 'current' || lower.startsWith('i(') || lower.endsWith('#branch');
    if (isVoltage) voltages.push({ name: v.name, value: val });
    else if (isCurrent) branches.push({ name: v.name, value: val });
  }

  let rails: OpRailInfo | null = null;
  const clampedNodes: ClampedNodeDiag[] = [];
  if (voltages.length > 0) {
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const { value } of voltages) {
      if (value < vMin) vMin = value;
      if (value > vMax) vMax = value;
    }
    // SPICE raw files omit ground node 0; include 0 V as the implicit reference rail
    // for single-polarity supplies so healthy mid-rail nodes (e.g. 2.5 V in a 0..5 V
    // divider) are not misclassified as low-rail clamped.
    if (vMin > 0) vMin = 0;
    if (vMax < 0) vMax = 0;
    const span = vMax - vMin;
    rails = { vMin, vMax, span };
    if (span > 0.5) {
      for (const { name, value } of voltages) {
        if (SUPPLY_NAME_RE.test(name)) continue;
        const distHigh = Math.abs(vMax - value);
        const distLow = Math.abs(value - vMin);
        if (distHigh <= clampThresholdV) {
          clampedNodes.push({ node: name, voltage: value, rail: 'high', marginV: distHigh });
        } else if (distLow <= clampThresholdV) {
          clampedNodes.push({ node: name, voltage: value, rail: 'low', marginV: distLow });
        }
      }
    }
  }

  const nearZeroBranches: NearZeroBranchDiag[] = [];
  for (const { name, value } of branches) {
    // Capacitors are physically open at DC operating point (I(C*) === 0).
    if (CAP_CURRENT_RE.test(name)) continue;
    if (Math.abs(value) <= zeroCurrentThresholdA) {
      nearZeroBranches.push({ branch: name, current: value });
    }
  }

  return {
    plotname: plot.plotname,
    rails,
    clampedNodes,
    nearZeroBranches,
    nonFinite,
    summary: {
      nodeCount: voltages.length,
      branchCount: branches.length,
      clampedCount: clampedNodes.length,
      nearZeroBranchCount: nearZeroBranches.length,
      nonFiniteCount: nonFinite.length,
    },
  };
}
