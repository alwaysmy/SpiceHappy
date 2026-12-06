/**
 * MCP 异步任务表（`jobs_run` / `jobs_status` / `jobs_wait` / `jobs_cancel` / `jobs_list`）。
 *
 * 状态机：queued → running → completed | failed | cancelled（终态不可再变）。
 * 受 `maxActiveJobs` 并发上限约束，超出的任务进入 queued 队列并按 FIFO 调度。
 */

import { randomUUID } from 'node:crypto';
import { simulate } from '../core/sim/execute.js';
import { loadConfig } from '../config.js';
import type { SimRequest, SimResult } from '../core/sim/contract.js';
import type { SweepProgress } from '../core/sweep/run-sweep.js';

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
  /** 批量扫描等长任务的实时进度。 */
  progress?: SweepProgress;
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
  progress?: SweepProgress;
  result?: SimResult;
  error?: string;
  cancelRequested: boolean;
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
  exec: () => Promise<void>;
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
  private readonly queue: InternalJob[] = [];
  private activeCount = 0;

  constructor(
    private readonly runner: JobRunner = async (request, opts) =>
      simulate(request, { signal: opts.signal, config: await loadConfig() }),
    private readonly maxJobs = 50,
    private readonly maxActiveJobs = 2,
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
      ...(job.progress ? { progress: job.progress } : {}),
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
    job.resolveDone();
  }

  private launch(job: InternalJob): void {
    if (job.state !== 'queued') return;
    job.state = 'running';
    job.startedAt = Date.now();
    this.activeCount++;
    void job.exec().finally(() => {
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.drainQueue();
    });
  }

  private drainQueue(): void {
    while (this.activeCount < this.maxActiveJobs && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.state === 'queued') {
        this.launch(next);
      }
    }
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

  /** 起一个异步仿真任务，立即返回 job handle（超出并发上限时进入 queued）。 */
  start(request: SimRequest): JobSummary {
    const id = `job_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const controller = new AbortController();
    const job: InternalJob = {
      id,
      state: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      request: summarizeRequest(request),
      cancelRequested: false,
      controller,
      done,
      resolveDone,
      exec: async () => {
        try {
          const result = await this.runner(request, { signal: controller.signal });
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
      },
    };
    this.jobs.set(id, job);
    this.evict();
    if (this.activeCount < this.maxActiveJobs) {
      this.launch(job);
    } else {
      this.queue.push(job);
    }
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
    const wasQueued = job.state === 'queued';
    job.cancelRequested = true;
    job.controller.abort();
    if (wasQueued) {
      const idx = this.queue.indexOf(job);
      if (idx >= 0) this.queue.splice(idx, 1);
    }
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
