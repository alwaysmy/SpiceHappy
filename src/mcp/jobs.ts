/**
 * MCP 异步任务表（`jobs_run` / `jobs_status` / `jobs_wait` / `jobs_cancel` / `jobs_list`）。
 *
 * 设计（docs/mcp-design.md §2.7/§2.8）：
 *  - 只做执行控制面：起任务、查状态、等结果、取消、列表；结果读取走 `result` 字段。
 *  - 状态机：queued → running → completed | failed | cancelled（终态不可再变）。
 *  - 与 CLI/HTTP 同一 `simulate()` 契约：`SimResult.status === 'fail'` 是**正常领域结果**
 *    （job state = completed），只有 runner 抛异常才是 `failed`。
 *  - 任务表在 MCP 进程内存里；进程退出即消失（不承诺跨 session 持久化）。
 *  - `runner` 可注入：测试用假 runner 覆盖取消/超时语义，不需要真跑仿真。
 */

import { randomUUID } from 'node:crypto';
import { simulate } from '../core/sim/execute.js';
import { loadConfig } from '../config.js';
import type { SimRequest, SimResult } from '../core/sim/contract.js';

export type JobState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type JobRunner = (request: SimRequest, opts: { signal: AbortSignal }) => Promise<SimResult>;

export interface JobRequestSummary {
  circuit: { kind: 'netlist-path' | 'netlist-text'; name: string };
  solvers: string[];
}

export interface JobSummary {
  jobId: string;
  state: JobState;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  request: JobRequestSummary;
  /** 任务完成后的 `SimResult`（cancelled/failed 时不存在）。 */
  result?: SimResult;
  error?: string;
  /** 取消请求是否已发出（终态为 completed 时为 false）。 */
  cancelRequested: boolean;
}

export interface JobWaitResult extends JobSummary {
  waitedMs: number;
  /** 等待超时则 true（任务本身可能仍在跑）。 */
  timedOut: boolean;
}

interface InternalJob {
  id: string;
  state: JobState;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  request: JobRequestSummary;
  result?: SimResult;
  error?: string;
  cancelRequested: boolean;
  controller: AbortController;
  done: Promise<void>;
}

const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 600_000;
const JOB_ID_RE = /^job_[0-9a-f]{8,}$/;

function summarizeRequest(request: SimRequest): JobRequestSummary {
  const circuit =
    request.circuit.kind === 'netlist-path'
      ? { kind: 'netlist-path' as const, name: request.circuit.path }
      : { kind: 'netlist-text' as const, name: request.circuit.name ?? 'inline-netlist' };
  return { circuit, solvers: [...request.solvers] };
}

function iso(ms: number | null): string | undefined {
  return ms === null ? undefined : new Date(ms).toISOString();
}

export class JobManager {
  private readonly jobs = new Map<string, InternalJob>();

  constructor(
    private readonly runner: JobRunner = async (request, opts) =>
      simulate(request, { signal: opts.signal, config: await loadConfig() }),
    private readonly maxJobs = 50,
  ) {}

  private summary(job: InternalJob): JobSummary {
    const durationMs =
      job.startedAt === null ? undefined : (job.finishedAt ?? Date.now()) - job.startedAt;
    const startedAt = iso(job.startedAt);
    const finishedAt = iso(job.finishedAt);
    return {
      jobId: job.id,
      state: job.state,
      createdAt: new Date(job.createdAt).toISOString(),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      request: job.request,
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
      cancelRequested: job.cancelRequested,
    };
  }

  private get(id: string): InternalJob {
    if (!JOB_ID_RE.test(id)) throw new Error(`invalid jobId '${id}' (expected job_<hex>)`);
    const job = this.jobs.get(id);
    if (!job) throw new Error(`unknown jobId '${id}'`);
    return job;
  }

  private finish(job: InternalJob, state: JobState): void {
    if (job.state !== 'running' && job.state !== 'queued') return; // 终态不可覆盖（取消优先）
    job.state = state;
    job.finishedAt = Date.now();
  }

  /** 淘汰最老的终态任务，避免内存无限增长。 */
  private evict(): void {
    if (this.jobs.size <= this.maxJobs) return;
    const terminal = [...this.jobs.values()]
      .filter((j) => j.state !== 'running' && j.state !== 'queued')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const job of terminal) {
      if (this.jobs.size <= this.maxJobs) break;
      this.jobs.delete(job.id);
    }
  }

  /** 起一个异步仿真任务，立即返回 job handle。 */
  start(request: SimRequest): JobSummary {
    const id = `job_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const job: InternalJob = {
      id,
      state: 'running',
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
      request: summarizeRequest(request),
      cancelRequested: false,
      controller: new AbortController(),
      done: Promise.resolve(),
    };
    job.done = (async () => {
      try {
        const result = await this.runner(request, { signal: job.controller.signal });
        if (job.state !== 'cancelled') {
          job.result = result;
          this.finish(job, 'completed');
        }
      } catch (err) {
        if (job.state !== 'cancelled') {
          job.error = (err as Error).message;
          this.finish(job, 'failed');
        }
      }
    })();
    this.jobs.set(id, job);
    this.evict();
    return this.summary(job);
  }

  status(id: string): JobSummary {
    return this.summary(this.get(id));
  }

  /** 等任务到终态；超时返回当前状态（timedOut:true），不取消任务。 */
  async wait(id: string, timeoutMs?: number): Promise<JobWaitResult> {
    const job = this.get(id);
    const started = Date.now();
    const limit = Math.min(Math.max(timeoutMs ?? DEFAULT_WAIT_MS, 1), MAX_WAIT_MS);
    if (job.state === 'running' || job.state === 'queued') {
      const timer = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, limit);
        if (typeof t.unref === 'function') t.unref();
      });
      await Promise.race([job.done, timer]);
    }
    const waitedMs = Date.now() - started;
    const timedOut = job.state === 'running' || job.state === 'queued';
    return { ...this.summary(job), waitedMs, timedOut };
  }

  /** 取消任务（终态任务返回原状态，不报错——便于客户端幂等重试）。 */
  cancel(id: string): JobSummary {
    const job = this.get(id);
    if (job.state !== 'running' && job.state !== 'queued') return this.summary(job);
    job.cancelRequested = true;
    job.controller.abort();
    this.finish(job, 'cancelled');
    return this.summary(job);
  }

  /** 最近的任务（新→旧），不含 result，避免列表响应过大。 */
  list(limit = 20): Array<Omit<JobSummary, 'result'>> {
    const bounded = Math.min(Math.max(limit, 1), this.maxJobs);
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, bounded)
      .map((job) => {
        const { result: _result, ...rest } = this.summary(job);
        return rest;
      });
  }
}

/** MCP server 进程内的默认任务表。 */
export const jobs = new JobManager();
