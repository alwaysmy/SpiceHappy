/**
 * DC operating point (`.op`) and DC sweep (`.dc`) solver for NativeCircuit:
 *  - Stage 1: Direct damped Newton (with singular-matrix regularization)
 *  - Stage 2: Gmin stepping (1e-2 -> 1e-12 -> 0) with state continuation
 *  - Stage 3: Adaptive Source stepping (0 -> 1) with state continuation
 *  - Stage 4: Pseudo-Transient Continuation (PTC) for stiff/multistable circuits
 */

import { denseLuFactorInPlace, denseLuSolveInPlace, denseRealSolveInPlace } from './dense-fast.js';
import type { DcResult } from './devices.js';
import type { NativeCircuit, SourceOverride } from './circuit.js';

export function solveDcSweep(
  this: NativeCircuit,
  sourceName: string,
  values: ArrayLike<number>,
  fixedOverride?: { name: string; value: number },
): { voltages: Record<string, Float64Array>; branchCurrents: Record<string, Float64Array> } {
  const target = this.elements.find((e) => (e.kind === 'V' || e.kind === 'I') && e.name === sourceName);
  if (!target) {
    throw new Error(
      `native .dc sweep requires an existing independent V or I source (or TEMP); '${sourceName}' not found`,
    );
  }
  if (fixedOverride) {
    const fixedTarget = this.elements.find((e) => (e.kind === 'V' || e.kind === 'I') && e.name === fixedOverride.name);
    if (!fixedTarget) {
      throw new Error(
        `native .dc sweep requires an existing independent V or I source (or TEMP); '${fixedOverride.name}' not found`,
      );
    }
  }
  const overrideMap = fixedOverride ? new Map<string, number>([[fixedOverride.name, fixedOverride.value]]) : undefined;
  const makeOverride = (val: number): SourceOverride => {
    if (overrideMap) {
      overrideMap.set(sourceName, val);
      return overrideMap;
    }
    return { name: sourceName, value: val };
  };
  const points = values.length;
  const n = this.nodes.length;
  const branches = this.branchList('dc');
  const nb = branches.length;
  const size = n + nb;
  const nodeSamples = this.nodes.map(() => new Float64Array(points));
  const branchSamples = branches.map(() => new Float64Array(points));
  const hasNonlinear = this.hasAnyNonlinear;

  if (size > 0 && size <= this.denseFastThreshold) {
    const { baseA, bidx } = this.buildDenseLinearBase('dc', size, 0, 'be');
    const workA = new Float64Array(size * size);
    const baseZ = new Float64Array(size);
    const workZ = new Float64Array(size);
    const ipiv = !hasNonlinear ? new Int32Array(size) : undefined;
    let luReady = false;
    if (!hasNonlinear) {
      workA.set(baseA);
      luReady = denseLuFactorInPlace(workA, size, ipiv!);
    }
    let curVd: Float64Array = new Float64Array(this.diodes.length);
    this.compiledDiodes.forEach((d, idx) => { if (d.bv > 0) curVd[idx] = -d.bv; });
    let curVb: Float64Array = new Float64Array(this.bjts.length * 2);
    let curVm: Float64Array = new Float64Array(this.mosfets.length * 5);
    let curVj: Float64Array = new Float64Array(this.compiledJfets.length * 2);
    let nxtVd: Float64Array = new Float64Array(curVd.length);
    let nxtVb: Float64Array = new Float64Array(curVb.length);
    let nxtVm: Float64Array = new Float64Array(curVm.length);
    let nxtVj: Float64Array = new Float64Array(curVj.length);
    const sweepPrevX = new Float64Array(size);
    if (this.nodeset.size > 0) {
      const guess = (name: string): number => (name === '' ? 0 : (this.nodeset.get(name) ?? 0));
      const touched = (names: string[]): boolean => names.some((nm) => nm !== '' && this.nodeset.has(nm));
      for (const [nodeName, val] of this.nodeset) {
        const idx = this.index.get(nodeName);
        if (idx !== undefined) sweepPrevX[idx] = val;
      }
      this.diodes.forEach((e, d) => {
        const [i, j] = e.nodes as [string, string];
        if (touched([i, j])) curVd[d] = guess(i) - guess(j);
      });
      this.bjts.forEach((e, q) => {
        const [c, b, em] = e.nodes as [string, string, string];
        const pol = this.compiledBjts[q]!.pol;
        if (touched([c, b, em])) {
          curVb[2 * q] = pol * (guess(b) - guess(em));
          curVb[2 * q + 1] = pol * (guess(b) - guess(c));
        }
      });
      this.mosfets.forEach((e, m) => {
        const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
        const pol = this.compiledMos[m]!.pol;
        if (touched([d, gate, s, bulk])) {
          curVm[5 * m] = pol * (guess(gate) - guess(s));
          curVm[5 * m + 1] = pol * (guess(d) - guess(s));
          curVm[5 * m + 2] = pol * (guess(s) - guess(bulk));
          curVm[5 * m + 3] = pol * (guess(bulk) - guess(d));
          curVm[5 * m + 4] = pol * (guess(bulk) - guess(s));
        }
      });
      if (curVj.length > 0) {
        const jfetEls = this.elements.filter((e) => e.kind === 'J' || e.kind === 'Z');
        jfetEls.forEach((e, ji) => {
          const [d, gate, s] = e.nodes as [string, string, string];
          const pol = this.compiledJfets[ji]!.pol;
          if (touched([d, gate, s])) {
            curVj[2 * ji] = pol * (guess(gate) - guess(s));
            curVj[2 * ji + 1] = pol * (guess(gate) - guess(d));
          }
        });
      }
    }

    for (let pt = 0; pt < points; pt++) {
      const val = values[pt]!;
      const override = makeOverride(val);
      this.fillDenseLinearRhs('dc', baseZ, bidx, n, 0, 'be', 0, undefined, undefined, undefined, undefined, override);
      if (!hasNonlinear && luReady) {
        workZ.set(baseZ);
        denseLuSolveInPlace(workA, size, ipiv!, workZ);
        for (let i = 0; i < n; i++) nodeSamples[i]![pt] = workZ[i]!;
        for (let b = 0; b < nb; b++) branchSamples[b]![pt] = workZ[n + b]!;
        continue;
      }
      let ok = false;
      const maxWarmIters = pt === 0 ? this.maxNewton : 40;
      for (let iter = 0; iter < maxWarmIters; iter++) {
        workA.set(baseA);
        workZ.set(baseZ);
        if (hasNonlinear) {
          this.stampNonlinearDense(workA, workZ, size, n, curVd, curVb, curVm, 0, 0, undefined, sweepPrevX, bidx, undefined, undefined, 'be', undefined, curVj);
        }
        if (!denseRealSolveInPlace(workA, size, workZ)) break;
        const v = workZ.subarray(0, n);
        let delta = this.updateNonlinearState(v, curVd, curVb, curVm, nxtVd, nxtVb, nxtVm, false);
        if (curVj.length > 0) {
          const jDelta = this.updateJfetState(v, curVj, nxtVj, false);
          if (jDelta > delta) delta = jDelta;
        }
        if (this.hasBehavioralOrSwitch) {
          for (let k = 0; k < size; k++) {
            const diff = Math.abs(workZ[k]! - sweepPrevX[k]!) / (1 + Math.abs(workZ[k]!));
            if (diff > delta) delta = diff;
          }
        }
        sweepPrevX.set(workZ);
        const tVd = curVd; curVd = nxtVd; nxtVd = tVd;
        const tVb = curVb; curVb = nxtVb; nxtVb = tVb;
        const tVm = curVm; curVm = nxtVm; nxtVm = tVm;
        const tVj = curVj; curVj = nxtVj; nxtVj = tVj;
        if (delta < 1e-8) {
          ok = true;
          break;
        }
      }
      if (ok) {
        for (let i = 0; i < n; i++) nodeSamples[i]![pt] = workZ[i]!;
        for (let b = 0; b < nb; b++) branchSamples[b]![pt] = workZ[n + b]!;
      } else {
        const dc = this.solveDc(override);
        for (let i = 0; i < n; i++) {
          const vi = dc.voltages[this.nodes[i]!]!;
          nodeSamples[i]![pt] = vi;
          workZ[i] = vi;
        }
        for (let b = 0; b < nb; b++) {
          const ib = dc.branchCurrents[branches[b]!.name] ?? 0;
          branchSamples[b]![pt] = ib;
          workZ[n + b] = ib;
        }
        sweepPrevX.set(workZ);
        // Refresh warm-start junction state from the converged solution
        const v = workZ.subarray(0, n);
        for (let d = 0; d < this.compiledDiodes.length; d++) {
          const dev = this.compiledDiodes[d]!;
          curVd[d] = (dev.a >= 0 ? v[dev.a]! : 0) - (dev.c >= 0 ? v[dev.c]! : 0);
        }
        for (let q = 0; q < this.compiledBjts.length; q++) {
          const dev = this.compiledBjts[q]!;
          const vbVal = dev.b >= 0 ? v[dev.b]! : 0;
          curVb[2 * q] = dev.pol * (vbVal - (dev.e >= 0 ? v[dev.e]! : 0));
          curVb[2 * q + 1] = dev.pol * (vbVal - (dev.c >= 0 ? v[dev.c]! : 0));
        }
        for (let m = 0; m < this.compiledMos.length; m++) {
          const dev = this.compiledMos[m]!;
          const vsVal = dev.s >= 0 ? v[dev.s]! : 0;
          const vdVal = dev.d >= 0 ? v[dev.d]! : 0;
          const vbVal = dev.b >= 0 ? v[dev.b]! : 0;
          curVm[5 * m] = dev.pol * ((dev.g >= 0 ? v[dev.g]! : 0) - vsVal);
          curVm[5 * m + 1] = dev.pol * (vdVal - vsVal);
          curVm[5 * m + 2] = dev.pol * (vsVal - vbVal);
          curVm[5 * m + 3] = dev.pol * (vbVal - vdVal);
          curVm[5 * m + 4] = dev.pol * (vbVal - vsVal);
        }
        if (curVj.length > 0) this.initJfetState(v, curVj);
      }
    }
  } else {
    for (let pt = 0; pt < points; pt++) {
      const dc = this.solveDc(makeOverride(values[pt]!));
      for (let i = 0; i < n; i++) nodeSamples[i]![pt] = dc.voltages[this.nodes[i]!]!;
      for (let b = 0; b < nb; b++) branchSamples[b]![pt] = dc.branchCurrents[branches[b]!.name] ?? 0;
    }
  }

  const voltages: Record<string, Float64Array> = {};
  this.nodes.forEach((name, i) => (voltages[name] = nodeSamples[i]!));
  const branchCurrents: Record<string, Float64Array> = {};
  branches.forEach((e, b) => (branchCurrents[e.name] = branchSamples[b]!));
  return { voltages, branchCurrents };
}

/**
 * DC operating point (`mode: 'dc'`, sources use their DC value) or the
 * consistent UIC initial state (`mode: 'init'`, capacitors pinned to their
 * 0 V initial condition, inductors open, sources evaluated at t=0).
 */
export function solveOperatingPoint(this: NativeCircuit, mode: 'dc' | 'init', override?: SourceOverride): DcResult {
  const n = this.nodes.length;
  let vd = new Float64Array(this.diodes.length);
  // Zener/avalanche diodes need a reverse-bias starting point; starting at 0 V
  // makes damped Newton crawl through the exponential knee (or oscillate).
  if (mode === 'dc') {
    this.diodes.forEach((e, d) => {
      const bv = this.paramsOf(e)['bv'];
      if (bv !== undefined && bv > 0) vd[d] = -bv;
    });
  }
  let vb = new Float64Array(this.bjts.length * 2);
  let vm = new Float64Array(this.mosfets.length * 5);
  // SPICE3 `.ic v(node)=x` without UIC: during transient DC OP (`tranDcInit`),
  // clamp each specified node via a 1 mΩ Norton source (G_ic = 1e3 S) and seed
  // junction guesses, then release the clamp at t > 0.
  const icClamps: Array<{ idx: number; val: number }> = [];
  if (mode === 'dc' && this.tranDcInit && this.ic.nodeVoltages.size > 0) {
    for (const [nodeName, val] of this.ic.nodeVoltages) {
      const idx = this.index.get(nodeName);
      if (idx !== undefined) icClamps.push({ idx, val });
    }
  }
  const hasIcClamp = icClamps.length > 0;
  const IC_CLAMP_G = 1e3;

  const vj = new Float64Array(this.compiledJfets.length * 2);
  // `.nodeset v(node)=x` (and `.ic v(node)=x` during tranDcInit)：DC 工作点 Newton 的初值猜测
  if (mode === 'dc' && (this.nodeset.size > 0 || hasIcClamp)) {
    const guessMap = new Map<string, number>(this.nodeset);
    if (hasIcClamp) {
      for (const [nodeName, val] of this.ic.nodeVoltages) guessMap.set(nodeName, val);
    }
    const guess = (name: string): number => (name === '' ? 0 : (guessMap.get(name) ?? 0));
    const touched = (names: string[]): boolean => names.some((n) => n !== '' && guessMap.has(n));
    this.diodes.forEach((e, d) => {
      const [i, j] = e.nodes as [string, string];
      if (touched([i, j])) vd[d] = guess(i) - guess(j);
    });
    this.bjts.forEach((e, q) => {
      const [c, b, em] = e.nodes as [string, string, string];
      const pol = this.compiledBjts[q]!.pol;
      if (touched([c, b, em])) {
        vb[2 * q] = pol * (guess(b) - guess(em));
        vb[2 * q + 1] = pol * (guess(b) - guess(c));
      }
    });
    this.mosfets.forEach((e, m) => {
      const [d, gate, s, bulk] = e.nodes as [string, string, string, string];
      const pol = this.compiledMos[m]!.pol;
      if (touched([d, gate, s, bulk])) {
        vm[5 * m] = pol * (guess(gate) - guess(s));
        vm[5 * m + 1] = pol * (guess(d) - guess(s));
        vm[5 * m + 2] = pol * (guess(s) - guess(bulk));
        vm[5 * m + 3] = pol * (guess(bulk) - guess(d));
        vm[5 * m + 4] = pol * (guess(bulk) - guess(s));
      }
    });
    if (vj.length > 0) {
      const jfetEls = this.elements.filter((e) => e.kind === 'J' || e.kind === 'Z');
      jfetEls.forEach((e, ji) => {
        const [d, gate, s] = e.nodes as [string, string, string];
        const pol = this.compiledJfets[ji]!.pol;
        if (touched([d, gate, s])) {
          vj[2 * ji] = pol * (guess(gate) - guess(s));
          vj[2 * ji + 1] = pol * (guess(gate) - guess(d));
        }
      });
    }
  }
  const hasNonlinear = this.hasAnyNonlinear;
  const branches = this.branchList(mode);
  const size = n + branches.length;
  const useDense = size > 0 && size <= this.denseFastThreshold;
  let denseBaseA: Float64Array | undefined;
  let denseBidx: Map<string, number> | undefined;
  let denseWorkA: Float64Array | undefined;
  let denseBaseZ: Float64Array | undefined;
  let denseWorkZ: Float64Array | undefined;
  if (useDense) {
    const built = this.buildDenseLinearBase(mode, size, 0, 'be');
    denseBaseA = built.baseA;
    denseBidx = built.bidx;
    denseWorkA = new Float64Array(size * size);
    denseBaseZ = new Float64Array(size);
    denseWorkZ = new Float64Array(size);
    this.lastBranches = branches;
  }

  // Sparse WASM resident NR fast path for DC OP (alpha = 0): reuses KLU symbolic pattern
  // across direct Newton, Gmin stepping, source stepping, and subsequent transient solve.
  const canUseWasmDcSemi =
    mode === 'dc' &&
    !useDense &&
    hasNonlinear &&
    !this.hasBehavioralOrSwitch &&
    this.compiledCouplings.length === 0 &&
    this.compiledTlines.length === 0 &&
    this.compiledJfets.length === 0 &&
    (this.compiledDiodes.length > 0 || this.compiledBjts.length > 0 || this.mosSoa.count > 0) &&
    (this.mosSoa.count === 0 || this.mosSoa.allSimpleLevel1) &&
    !process.env['SPICEHAPPY_NATIVE_DEBUG'];
  let dcSparsePlan: ReturnType<NativeCircuit['buildSparseTranPattern']> | undefined;
  let dcStepZ: Float64Array | undefined;
  let dcSolVec: Float64Array | undefined;
  let dcZeroDCap: Float64Array | null = null;
  let dcZeroBCap: Float64Array | null = null;
  let dcZeroMCap: Float64Array | null = null;
  let dcStepDataUploaded = false;
  let dcUploadedIndRser = -1;
  if (canUseWasmDcSemi) {
    const sp = this.getOrBuildSparsePlan(size);
    if (this.ensureRealSymbolicForPattern(sp)) {
      const rc = this.realCache;
      if (
        rc !== undefined &&
        rc.solver.supportsNrSemiStepKernel === true &&
        rc.solver.setupNrSemi !== undefined &&
        rc.solver.setNrSemiState !== undefined &&
        rc.solver.solveNrSemiStep !== undefined
      ) {
        let semiReady = rc.solver.nrSemiPatternToken === this.realSymbolicToken;
        if (!semiReady) {
          const packed = this.packWasmNrSemiParams(sp);
          semiReady = rc.solver.setupNrSemi({
            nNodes: n,
            nSize: size,
            nDiodes: this.compiledDiodes.length,
            nBjts: this.compiledBjts.length,
            nMos: this.mosSoa.count,
            dInt: packed.dInt,
            dDbl: packed.dDbl,
            bInt: packed.bInt,
            bDbl: packed.bDbl,
            mInt: packed.mInt,
            mDbl: packed.mDbl,
            diagSlots: sp.diagSlots,
          });
        }
        if (semiReady) {
          dcSparsePlan = sp;
          dcStepZ = new Float64Array(size);
          dcSolVec = new Float64Array(size);
          dcZeroDCap = this.compiledDiodes.length > 0 ? new Float64Array(this.compiledDiodes.length * 3) : null;
          dcZeroBCap = this.compiledBjts.length > 0 ? new Float64Array(this.compiledBjts.length * 6) : null;
          dcZeroMCap = this.mosSoa.count > 0 ? new Float64Array(this.mosSoa.count * 18) : null;
          this.lastBranches = branches;
        }
      }
    }
  }

  const runNewton = (
    initVd: Float64Array,
    initVb: Float64Array,
    initVm: Float64Array,
    maxIters: number,
    gmin?: number,
    sourceScale?: number,
    indRser = 0,
    initX?: Float64Array,
    initVj?: Float64Array,
  ): { ok: boolean; x: Float64Array; vd: Float64Array; vb: Float64Array; vm: Float64Array; iterations: number } => {
    let curVd: Float64Array = initVd.slice();
    let curVb: Float64Array = initVb.slice();
    let curVm: Float64Array = initVm.slice();
    let curVj: Float64Array = new Float64Array(this.compiledJfets.length * 2);
    if (curVj.length > 0) {
      if (initVj && initVj.length === curVj.length) {
        curVj.set(initVj);
      } else if (initX && initX.length >= n) {
        this.initJfetState(initX.subarray(0, n), curVj);
      }
    }
    let nxtVd: Float64Array = new Float64Array(curVd.length);
    let nxtVb: Float64Array = new Float64Array(curVb.length);
    let nxtVm: Float64Array = new Float64Array(curVm.length);
    let nxtVj: Float64Array = new Float64Array(curVj.length);
    let curX: Float64Array = new Float64Array(size);
    let iters = 0;

    if (useDense) {
      this.fillDenseLinearRhs(
        mode,
        denseBaseZ!,
        denseBidx!,
        n,
        0,
        'be',
        0,
        undefined,
        undefined,
        undefined,
        undefined,
        override,
        sourceScale,
      );
    }

    const gminVal = gmin ?? 0;
    const prevX = initX && initX.length === size ? initX.slice() : new Float64Array(size);

    if (dcSparsePlan !== undefined) {
      const rc = this.realCache;
      if (
        rc !== undefined &&
        this.realSymbolicToken > 0 &&
        rc.solver.realPatternToken === this.realSymbolicToken &&
        rc.solver.nrSemiPatternToken === this.realSymbolicToken &&
        rc.solver.setNrSemiState !== undefined &&
        rc.solver.solveNrSemiStep !== undefined
      ) {
        const needUpload = !dcStepDataUploaded || indRser !== dcUploadedIndRser;
        if (needUpload) {
          dcSparsePlan.pattern.stepData.set(dcSparsePlan.pattern.baseData);
          if (indRser > 0) {
            for (let l = 0; l < dcSparsePlan.indSlots.length; l++) {
              const sl = dcSparsePlan.indSlots[l]!;
              if (sl >= 0) dcSparsePlan.pattern.stepData[sl]! -= indRser;
            }
          }
          if (hasIcClamp) {
            for (let ci = 0; ci < icClamps.length; ci++) {
              const sl = dcSparsePlan.diagSlots[icClamps[ci]!.idx]!;
              if (sl >= 0) dcSparsePlan.pattern.stepData[sl]! += IC_CLAMP_G;
            }
          }
        }
        this.fillDenseLinearRhs(
          'dc',
          dcStepZ!,
          dcSparsePlan.bidx,
          n,
          0,
          'be',
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          override,
          sourceScale,
        );
        if (hasIcClamp) {
          const clampScale = sourceScale ?? 1;
          for (let ci = 0; ci < icClamps.length; ci++) {
            const cl = icClamps[ci]!;
            dcStepZ![cl.idx]! += IC_CLAMP_G * cl.val * clampScale;
          }
        }
        const seeded = rc.solver.setNrSemiState(
          this.compiledDiodes.length > 0 ? initVd : null,
          this.compiledBjts.length > 0 ? initVb : null,
          this.mosSoa.count > 0 ? initVm : null,
          dcZeroDCap,
          dcZeroBCap,
          dcZeroMCap,
        );
        if (seeded) {
          const nrRes = rc.solver.solveNrSemiStep(
            needUpload ? dcSparsePlan.pattern.stepData : null,
            dcStepZ!,
            prevX,
            null,
            gminVal,
            maxIters,
            false,
            0,
            0,
            0,
            0,
            dcSolVec!,
            1e-8,
          );
          if (nrRes !== null) {
            dcStepDataUploaded = true;
            dcUploadedIndRser = indRser;
            if (nrRes.converged) {
              const outX = dcSolVec!.slice();
              const outVd = new Float64Array(this.compiledDiodes.length);
              for (let d = 0; d < this.compiledDiodes.length; d++) {
                const dev = this.compiledDiodes[d]!;
                outVd[d] = (dev.a >= 0 ? outX[dev.a]! : 0) - (dev.c >= 0 ? outX[dev.c]! : 0);
              }
              const outVb = new Float64Array(this.compiledBjts.length * 2);
              for (let q = 0; q < this.compiledBjts.length; q++) {
                const dev = this.compiledBjts[q]!;
                const vbNode = dev.b >= 0 ? outX[dev.b]! : 0;
                outVb[2 * q] = dev.pol * (vbNode - (dev.e >= 0 ? outX[dev.e]! : 0));
                outVb[2 * q + 1] = dev.pol * (vbNode - (dev.c >= 0 ? outX[dev.c]! : 0));
              }
              const outVm = new Float64Array(this.mosSoa.count * 5);
              const ms = this.mosSoa;
              for (let m = 0, baseM = 0; m < ms.count; m++, baseM += 5) {
                const vdVal = ms.d[m]! >= 0 ? outX[ms.d[m]!]! : 0;
                const vgVal = ms.g[m]! >= 0 ? outX[ms.g[m]!]! : 0;
                const vsVal = ms.s[m]! >= 0 ? outX[ms.s[m]!]! : 0;
                const vbVal = ms.b[m]! >= 0 ? outX[ms.b[m]!]! : 0;
                const pol = ms.pol[m]!;
                outVm[baseM] = pol * (vgVal - vsVal);
                outVm[baseM + 1] = pol * (vdVal - vsVal);
                outVm[baseM + 2] = pol * (vsVal - vbVal);
                outVm[baseM + 3] = pol * (vbVal - vdVal);
                outVm[baseM + 4] = pol * (vbVal - vsVal);
              }
              return { ok: true, x: outX, vd: outVd, vb: outVb, vm: outVm, iterations: nrRes.iters };
            }
            if (nrRes.singular) {
              throw new Error('matrix factorization failed: singular matrix');
            }
            return { ok: false, x: curX, vd: curVd, vb: curVb, vm: curVm, iterations: nrRes.iters };
          }
          dcStepDataUploaded = false;
        }
      }
    }

    const hasBeh = this.hasBehavioralOrSwitch;
    for (let iter = 0; iter < maxIters; iter++) {
      iters = iter + 1;
      if (useDense) {
        if (indRser > 0 && mode === 'dc') {
          denseWorkA!.set(this.buildDenseLinearBase(mode, size, 0, 'be', indRser).baseA);
        } else {
          denseWorkA!.set(denseBaseA!);
        }
        denseWorkZ!.set(denseBaseZ!);
        if (hasIcClamp) {
          const clampScale = sourceScale ?? 1;
          for (let ci = 0; ci < icClamps.length; ci++) {
            const cl = icClamps[ci]!;
            denseWorkA![cl.idx * size + cl.idx]! += IC_CLAMP_G;
            denseWorkZ![cl.idx]! += IC_CLAMP_G * cl.val * clampScale;
          }
        }
        if (hasNonlinear || gminVal > 0) {
          this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, curVd, curVb, curVm, gminVal, 0, undefined, prevX, denseBidx, undefined, undefined, 'be', undefined, curVj);
        }
        if (!denseRealSolveInPlace(denseWorkA!, size, denseWorkZ!)) {
          throw new Error('matrix factorization failed: singular matrix');
        }
        curX.set(denseWorkZ!);
      } else {
        const { A, z } = this.assembleReal(mode, {
          vd: curVd,
          prevVd: initVd,
          vb: curVb,
          vm: curVm,
          vj: curVj,
          curX: prevX,
          ...(override ? { sourceOverride: override } : {}),
          ...(gmin !== undefined ? { gmin } : {}),
          ...(sourceScale !== undefined ? { sourceScale } : {}),
          ...(indRser > 0 ? { indRser } : {}),
        });
        if (hasIcClamp) {
          const clampScale = sourceScale ?? 1;
          for (let ci = 0; ci < icClamps.length; ci++) {
            const cl = icClamps[ci]!;
            A.add(cl.idx, cl.idx, IC_CLAMP_G);
            z[cl.idx]! += IC_CLAMP_G * cl.val * clampScale;
          }
        }
        curX = this.solveReal(A, z, hasNonlinear);
      }
      const v = curX.subarray(0, n);
      let delta = this.updateNonlinearState(v, curVd, curVb, curVm, nxtVd, nxtVb, nxtVm, false);
      if (curVj.length > 0) {
        const jDelta = this.updateJfetState(v, curVj, nxtVj, false);
        if (jDelta > delta) delta = jDelta;
      }
      if (hasBeh) {
        let maxDiff = 0;
        for (let k = 0; k < size; k++) {
          const diff = Math.abs(curX[k]! - prevX[k]!);
          const scaled = diff / (1 + Math.abs(curX[k]!));
          if (scaled > maxDiff) maxDiff = scaled;
        }
        if (iter === 0 && maxDiff === 0) {
          maxDiff = 1e-6;
        }
        if (maxDiff > delta) delta = maxDiff;
        if ((maxDiff > 5 && iter > 2) || (iter >= 8 && maxDiff > 1e-4)) {
          const alpha = iter >= 28 ? 0.25 : 0.5;
          for (let k = 0; k < size; k++) prevX[k] = prevX[k]! + alpha * (curX[k]! - prevX[k]!);
        } else {
          prevX.set(curX);
        }
      } else {
        prevX.set(curX);
      }
      if (process.env['SPICEHAPPY_NATIVE_DEBUG']) {
        console.error('ITER', iter, 'delta', delta, 'vd', Array.from(curVd), 'nvd', Array.from(nxtVd), 'x', Array.from(v).slice(0, 3));
      }
      const tmpVd = curVd; curVd = nxtVd; nxtVd = tmpVd;
      const tmpVb = curVb; curVb = nxtVb; nxtVb = tmpVb;
      const tmpVm = curVm; curVm = nxtVm; nxtVm = tmpVm;
      const tmpVj = curVj; curVj = nxtVj; nxtVj = tmpVj;
      if (delta < 1e-8) {
        return { ok: true, x: curX, vd: curVd, vb: curVb, vm: curVm, iterations: iters };
      }
    }
    return { ok: false, x: curX, vd: curVd, vb: curVb, vm: curVm, iterations: iters };
  };

  // Stage 1: Direct damped Newton.
  let x: Float64Array = new Float64Array(n);
  let converged = false;
  let iterations = 0;
  try {
    const direct = runNewton(vd, vb, vm, this.maxNewton, undefined, undefined, 0, undefined, vj);
    iterations += direct.iterations;
    if (direct.ok) {
      x = direct.x;
      converged = true;
    }
  } catch (err) {
    if (mode !== 'dc') throw err;
    // Topological singularity fallback (e.g., floating capacitor divider nodes
    // with no DC path to ground, or parallel ideal inductor DC loops): retry
    // with SPICE-standard tiny float conductance (1e-12 S) and inductor rser (1e-9 Ohm).
    const isSingular = /singular/i.test(err instanceof Error ? err.message : String(err));
    if (isSingular) {
      try {
        const reg = runNewton(vd, vb, vm, this.maxNewton, 1e-12, undefined, 1e-9, undefined, vj);
        iterations += reg.iterations;
        if (reg.ok) {
          x = reg.x;
          converged = true;
          if (hasNonlinear) {
            try {
              const polish = runNewton(reg.vd, reg.vb, reg.vm, this.maxNewton, 0, undefined, 0, reg.x);
              iterations += polish.iterations;
              if (polish.ok) x = polish.x;
            } catch {
              // Keep regularized solution if exact zero-gmin/zero-rser matrix is topologically singular
            }
          }
        }
      } catch {
        if (!hasNonlinear) throw err;
      }
    } else if (!hasNonlinear) {
      throw err;
    }
  }

  // Stage 2: Gmin stepping (1e-2 -> 1e-12 -> 0) for stiff nonlinear DC circuits.
  if (!converged && hasNonlinear && mode === 'dc') {
    let gVd: Float64Array = vd.slice();
    let gVb: Float64Array = vb.slice();
    let gVm: Float64Array = vm.slice();
    let gX: Float64Array | undefined;
    let chainOk = true;
    for (const gmin of [1e-2, 1e-4, 1e-6, 1e-8, 1e-10, 1e-12, 0]) {
      try {
        const stepRes = runNewton(gVd, gVb, gVm, this.maxNewton, gmin, undefined, 0, gX, gX === undefined ? vj : undefined);
        iterations += stepRes.iterations;
        if (!stepRes.ok) {
          chainOk = false;
          break;
        }
        gVd = stepRes.vd;
        gVb = stepRes.vb;
        gVm = stepRes.vm;
        gX = stepRes.x;
        x = stepRes.x;
      } catch (err) {
        if (gmin === 0 && gX !== undefined && /singular/i.test(err instanceof Error ? err.message : String(err))) {
          // Keep converged gmin=1e-12 solution when exact zero-gmin matrix is topologically singular
          x = gX;
          break;
        }
        chainOk = false;
        break;
      }
    }
    if (chainOk) converged = true;
  }

  // Stage 3: Source stepping (0 -> 1 with adaptive halving) fallback.
  if (!converged && hasNonlinear && mode === 'dc') {
    let sVd: Float64Array = new Float64Array(this.diodes.length);
    let sVb: Float64Array = new Float64Array(this.bjts.length * 2);
    let sVm: Float64Array = new Float64Array(this.mosfets.length * 5);
    let sX: Float64Array | undefined;
    let scale = 0;
    let step = 0.1;
    let rampOk = true;
    let guard = 0;
    while (scale < 1 - 1e-12 && guard < 64) {
      guard++;
      const nextScale = Math.min(1, scale + step);
      try {
        const stepRes = runNewton(sVd, sVb, sVm, this.maxNewton, 1e-12, nextScale, 0, sX);
        iterations += stepRes.iterations;
        if (stepRes.ok) {
          sVd = stepRes.vd;
          sVb = stepRes.vb;
          sVm = stepRes.vm;
          sX = stepRes.x;
          x = stepRes.x;
          scale = nextScale;
          step = Math.min(0.25, step * 1.5);
          continue;
        }
      } catch {
        // fall through to step halving
      }
      step *= 0.5;
      if (step < 1e-4) {
        rampOk = false;
        break;
      }
    }
    if (rampOk && scale >= 1 - 1e-12 && sX !== undefined) {
      try {
        const polish = runNewton(sVd, sVb, sVm, this.maxNewton, 0, 1, 0, sX);
        iterations += polish.iterations;
        if (polish.ok) {
          x = polish.x;
          converged = true;
        }
      } catch (err) {
        if (/singular/i.test(err instanceof Error ? err.message : String(err))) {
          // Keep converged scale=1, gmin=1e-12 solution when zero-gmin matrix is topologically singular
          x = sX;
          converged = true;
        }
      }
    }
  }

  // Stage 4: Pseudo-Transient Continuation (PTC) for severely stiff / multistable DC circuits.
  // Adds virtual node-to-ground capacitors C_p = 1e-6 F and marches pseudo-time tau -> inf,
  // then polishes with C_p = 0. Supports both dense and sparse paths.
  if (!converged && hasNonlinear && mode === 'dc') {
    const cPseudo = 1e-6;
    const pX = new Float64Array(size);
    const iterX = new Float64Array(size);
    let pVd: Float64Array = vd.slice();
    let pVb: Float64Array = vb.slice();
    let pVm: Float64Array = vm.slice();
    let pVj: Float64Array = vj.slice();
    let nVd: Float64Array = new Float64Array(pVd.length);
    let nVb: Float64Array = new Float64Array(pVb.length);
    let nVm: Float64Array = new Float64Array(pVm.length);
    let nVj: Float64Array = new Float64Array(pVj.length);
    if (useDense) {
      this.fillDenseLinearRhs('dc', denseBaseZ!, denseBidx!, n, 0, 'be', 0, undefined, undefined, undefined, undefined, override);
    }
    let tau = 1e-6;
    let ptcOk = false;
    for (let step = 0; step < 240; step++) {
      const gp = cPseudo / tau;
      let stepOk = false;
      let curVd = pVd.slice();
      let curVb = pVb.slice();
      let curVm = pVm.slice();
      let curVj = pVj.slice();
      iterX.set(pX);
      for (let iter = 0; iter < 40; iter++) {
        iterations++;
        let sol: Float64Array;
        if (useDense) {
          denseWorkA!.set(denseBaseA!);
          denseWorkZ!.set(denseBaseZ!);
          for (let ni = 0; ni < n; ni++) {
            denseWorkA![ni * size + ni]! += gp + 1e-12;
            denseWorkZ![ni]! += gp * pX[ni]!;
          }
          if (hasIcClamp) {
            for (let ci = 0; ci < icClamps.length; ci++) {
              const cl = icClamps[ci]!;
              denseWorkA![cl.idx * size + cl.idx]! += IC_CLAMP_G;
              denseWorkZ![cl.idx]! += IC_CLAMP_G * cl.val;
            }
          }
          this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, curVd, curVb, curVm, 0, 0, undefined, iterX, denseBidx, undefined, undefined, 'be', undefined, curVj);
          if (!denseRealSolveInPlace(denseWorkA!, size, denseWorkZ!)) break;
          sol = denseWorkZ!;
        } else {
          try {
            const { A, z } = this.assembleReal('dc', {
              vd: curVd,
              prevVd: vd,
              vb: curVb,
              vm: curVm,
              vj: curVj,
              curX: iterX,
              gmin: gp + 1e-12,
              ...(override ? { sourceOverride: override } : {}),
            });
            for (let ni = 0; ni < n; ni++) z[ni]! += gp * pX[ni]!;
            if (hasIcClamp) {
              for (let ci = 0; ci < icClamps.length; ci++) {
                const cl = icClamps[ci]!;
                A.add(cl.idx, cl.idx, IC_CLAMP_G);
                z[cl.idx]! += IC_CLAMP_G * cl.val;
              }
            }
            sol = this.solveReal(A, z, true);
          } catch {
            break;
          }
        }
        const v = sol.subarray(0, n);
        let delta = this.updateNonlinearState(v, curVd, curVb, curVm, nVd, nVb, nVm, false);
        if (curVj.length > 0) {
          const jDelta = this.updateJfetState(v, curVj, nVj, false);
          if (jDelta > delta) delta = jDelta;
        }
        if (this.hasBehavioralOrSwitch) {
          let maxDiff = 0;
          for (let k = 0; k < size; k++) {
            const diff = Math.abs(sol[k]! - iterX[k]!) / (1 + Math.abs(sol[k]!));
            if (diff > maxDiff) maxDiff = diff;
          }
          if (maxDiff > delta) delta = maxDiff;
          if (iter >= 8 && maxDiff > 1e-4) {
            const alpha = iter >= 20 ? 0.25 : 0.5;
            for (let k = 0; k < size; k++) iterX[k] = iterX[k]! + alpha * (sol[k]! - iterX[k]!);
          } else {
            iterX.set(sol);
          }
        } else {
          iterX.set(sol);
        }
        curVd.set(nVd);
        curVb.set(nVb);
        curVm.set(nVm);
        curVj.set(nVj);
        if (delta < 1e-7) {
          stepOk = true;
          break;
        }
      }
      if (stepOk) {
        let maxDv = 0;
        let allFinite = true;
        for (let ni = 0; ni < size; ni++) {
          if (!Number.isFinite(iterX[ni]!)) { allFinite = false; break; }
          if (ni < n) {
            const d = Math.abs(iterX[ni]! - pX[ni]!);
            if (d > maxDv) maxDv = d;
          }
        }
        if (!allFinite) {
          tau *= 0.25;
          if (tau < 1e-12) break;
          continue;
        }
        pX.set(iterX);
        pVd = curVd;
        pVb = curVb;
        pVm = curVm;
        pVj = curVj;
        if (tau >= 1e3 && maxDv < 1e-7) {
          ptcOk = true;
          break;
        }
        tau = Math.min(1e6, tau * 2.0);
      } else {
        tau *= 0.25;
        if (tau < 1e-12) break;
      }
    }
    if (ptcOk) {
      const verifyUnregularizedResidual = (): boolean => {
        for (let i = 0; i < size; i++) {
          if (!Number.isFinite(pX[i]!)) return false;
        }
        const checkRow = (r: number, ax: number, rhs: number): boolean => {
          const res = Math.abs(ax - rhs);
          if (!Number.isFinite(res)) return false;
          const rowScale = Math.max(Math.abs(ax), Math.abs(rhs));
          // Separate current-row KCL tolerance (r < n) from voltage-row KVL tolerance (r >= n)
          const absTol = r < n ? 1e-8 : 1e-5;
          return res <= absTol + 1e-5 * rowScale;
        };
        if (useDense) {
          denseWorkA!.set(denseBaseA!);
          denseWorkZ!.set(denseBaseZ!);
          if (hasIcClamp) {
            for (let ci = 0; ci < icClamps.length; ci++) {
              const cl = icClamps[ci]!;
              denseWorkA![cl.idx * size + cl.idx]! += IC_CLAMP_G;
              denseWorkZ![cl.idx]! += IC_CLAMP_G * cl.val;
            }
          }
          this.stampNonlinearDense(denseWorkA!, denseWorkZ!, size, n, pVd, pVb, pVm, 0, 0, undefined, pX, denseBidx);
          for (let r = 0; r < size; r++) {
            let ax = 0;
            const rowOff = r * size;
            for (let c = 0; c < size; c++) ax += denseWorkA![rowOff + c]! * pX[c]!;
            if (!checkRow(r, ax, denseWorkZ![r]!)) return false;
          }
        } else {
          const { A, z } = this.assembleReal('dc', {
            vd: pVd,
            prevVd: vd,
            vb: pVb,
            vm: pVm,
            curX: pX,
            gmin: 0,
            ...(override ? { sourceOverride: override } : {}),
          });
          if (hasIcClamp) {
            for (let ci = 0; ci < icClamps.length; ci++) {
              const cl = icClamps[ci]!;
              A.add(cl.idx, cl.idx, IC_CLAMP_G);
              z[cl.idx]! += IC_CLAMP_G * cl.val;
            }
          }
          const csc = A.build();
          const acc = new Float64Array(size);
          for (let c = 0; c < size; c++) {
            const xc = pX[c]!;
            for (let k = csc.indptr[c]!; k < csc.indptr[c + 1]!; k++) {
              acc[csc.indices[k]!]! += csc.data[k]! * xc;
            }
          }
          for (let r = 0; r < size; r++) {
            if (!checkRow(r, acc[r]!, z[r]!)) return false;
          }
        }
        return true;
      };
      try {
        const polish = runNewton(pVd, pVb, pVm, this.maxNewton, 0, 1, 0, pX);
        iterations += polish.iterations;
        if (polish.ok) {
          x = polish.x;
          converged = true;
        } else if (verifyUnregularizedResidual()) {
          // PTC converged to a verified true DC operating point (polish only stalled on discontinuous IF())
          x = pX;
          converged = true;
        }
      } catch {
        if (verifyUnregularizedResidual()) {
          x = pX;
          converged = true;
        }
      }
    }
  }

  if (!converged) throw new Error(`${mode === 'init' ? 'UIC initial-condition' : 'DC'} Newton did not converge`);

  const voltages: Record<string, number> = {};
  this.nodes.forEach((name, i) => (voltages[name] = x[i]!));
  const branchCurrents: Record<string, number> = {};
  this.lastBranches.forEach((e, i) => (branchCurrents[e.name] = x[n + i]!));
  return { voltages, branchCurrents, nodeOrder: [...this.nodes], iterations };
}

/**
 * 一致性 UIC 初值（t=0 采样）。
 *
 * 电容按其初值（0 V）钉成理想电压源、电感开路（0 A），独立源按 t=0 求值，
 * 其余器件按 DC 求解——这是真实 SPICE 在 UIC 瞬态起点给出的状态：初值生效，
 * 但网络的代数约束（KCL/源约束）依然成立。直接输出全零状态会让 5 V 源节点的
 * `v(in)=0`，污染 min/mean/rise-time 并让跨求解器比较误判（审计 P1-2）。
 *
 * 钉住方程可能奇异：电容与理想源矛盾（如电源两端直接并去耦电容）、或电容约束
 * 冗余（同节点并联电容）。这类电路的 t=0+ 由脉冲电荷转移决定，退化为"极短步长
 * BE 首步的极限"（源值胜出、电容保持初值附近），并记录 warning。
 */
