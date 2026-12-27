import crypto from "node:crypto";
import type { WorkStore } from "../store.js";
import type { JobPhase, JobStatus, QueuedJobInfo } from "../types.js";
import type { ProgressReporter } from "../preprocess/pipeline.js";

export class JobBusyError extends Error {
  constructor(public readonly activeJob: JobStatus) {
    super(`別のジョブが実行中です (${activeJob.kind}: ${activeJob.message})`);
    this.name = "JobBusyError";
  }
}

export interface StartJobMeta {
  kind: string;
  workKey?: string;
  episodeId?: string;
  initialPhase: JobPhase;
  initialMessage: string;
  /** キュー表示用の人間向けラベル（省略時は initialMessage） */
  label?: string;
  /** true の場合、他ジョブ実行中でも FIFO 待機キューへ積む */
  allowQueue?: boolean;
  /** 同一キーのジョブが既に実行中または待機中の場合に重複追加を防ぐキー */
  dedupeKey?: string;
}

export interface JobRunContext {
  signal: AbortSignal;
  report: ProgressReporter;
  setContext: (ctxPatch: { workKey?: string; episodeId?: string }) => void;
}

const MAX_QUEUE_SIZE = 100;

interface InternalQueuedEntry<T = unknown> {
  id: string;
  meta: StartJobMeta;
  label: string;
  enqueuedAt: string;
  runner: (ctx: JobRunContext) => Promise<T>;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export class JobManager {
  private currentJob: JobStatus | null = null;
  private currentDedupeKey: string | null = null;
  private activeAbortController: AbortController | null = null;
  private activePromise: Promise<unknown> | null = null;
  private queue: Array<InternalQueuedEntry<any>> = [];

  constructor(private readonly store: WorkStore) {}

  getCurrentJob(): JobStatus | null {
    return this.currentJob ? { ...this.currentJob } : null;
  }

  getQueue(): QueuedJobInfo[] {
    return this.queue.map((item) => ({
      id: item.id,
      kind: item.meta.kind,
      workKey: item.meta.workKey,
      episodeId: item.meta.episodeId,
      label: item.label,
      enqueuedAt: item.enqueuedAt,
    }));
  }

  isRunning(): boolean {
    return Boolean(this.currentJob?.running);
  }

  private emitQueueUpdate(): void {
    this.store.emitEvent({
      type: "job_queue_updated",
      queue: this.getQueue(),
    });
  }

  cancelCurrentJob(): { cancelled: boolean; job: JobStatus | null; queue: QueuedJobInfo[] } {
    if (!this.currentJob?.running || !this.activeAbortController) {
      return { cancelled: false, job: this.getCurrentJob(), queue: this.getQueue() };
    }
    this.activeAbortController.abort(new Error("ユーザーによりキャンセルされました"));
    this.updateJob({
      phase: "cancelled",
      message: "キャンセル要求を受け付けました...",
    });
    return { cancelled: true, job: this.getCurrentJob(), queue: this.getQueue() };
  }

  removeQueuedJob(jobId: string): { removed: boolean; queue: QueuedJobInfo[] } {
    const idx = this.queue.findIndex((item) => item.id === jobId);
    if (idx < 0) {
      return { removed: false, queue: this.getQueue() };
    }
    const [removed] = this.queue.splice(idx, 1);
    removed.reject(new Error("待機キューから取り消されました"));
    this.emitQueueUpdate();
    return { removed: true, queue: this.getQueue() };
  }

  clearQueue(): { removedCount: number; queue: QueuedJobInfo[] } {
    const removedCount = this.queue.length;
    if (removedCount === 0) {
      return { removedCount: 0, queue: [] };
    }
    const items = this.queue.splice(0, this.queue.length);
    for (const item of items) {
      item.reject(new Error("待機キューがクリアされました"));
    }
    this.emitQueueUpdate();
    return { removedCount, queue: [] };
  }

  private updateJob(patch: Partial<JobStatus>): void {
    if (!this.currentJob) return;
    this.currentJob = {
      ...this.currentJob,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.store.emitEvent({
      type: "job_updated",
      job: { ...this.currentJob },
      queue: this.getQueue(),
    });
  }

  private executeNow<T>(
    id: string,
    meta: StartJobMeta,
    runner: (ctx: JobRunContext) => Promise<T>,
  ): { job: JobStatus; promise: Promise<T> } {
    const now = new Date().toISOString();
    const controller = new AbortController();
    this.activeAbortController = controller;
    this.currentDedupeKey = meta.dedupeKey ?? null;

    this.currentJob = {
      id,
      kind: meta.kind,
      workKey: meta.workKey,
      episodeId: meta.episodeId,
      phase: meta.initialPhase,
      message: meta.initialMessage,
      completed: 0,
      total: 0,
      running: true,
      startedAt: now,
      updatedAt: now,
    };
    this.store.emitEvent({
      type: "job_updated",
      job: { ...this.currentJob },
      queue: this.getQueue(),
    });

    const report: ProgressReporter = (update) => {
      if (this.currentJob?.id !== id || this.activeAbortController !== controller) {
        return;
      }
      if (controller.signal.aborted) {
        return;
      }
      this.updateJob({
        phase: update.phase,
        message: update.message,
        completed: update.completed ?? this.currentJob?.completed ?? 0,
        total: update.total ?? this.currentJob?.total ?? 0,
      });
    };

    const setContext = (ctxPatch: { workKey?: string; episodeId?: string }) => {
      if (this.currentJob?.id !== id || this.activeAbortController !== controller) {
        return;
      }
      this.updateJob(ctxPatch);
    };

    const promise = (async () => {
      // runner が同期的に例外を投げた場合も activePromise 代入完了後に実行されるよう必ず非同期化する
      await Promise.resolve();
      try {
        const result = await runner({
          signal: controller.signal,
          report,
          setContext,
        });
        if (controller.signal.aborted) {
          this.updateJob({
            phase: "cancelled",
            running: false,
            message: "キャンセルされました",
          });
        } else {
          this.updateJob({
            phase: "done",
            running: false,
            message: "完了しました",
          });
        }
        return result;
      } catch (err: unknown) {
        const isCancelled = controller.signal.aborted;
        const msg = err instanceof Error ? err.message : String(err);
        this.updateJob({
          phase: isCancelled ? "cancelled" : "error",
          running: false,
          message: isCancelled ? "キャンセルされました" : `エラー: ${msg}`,
          error: isCancelled ? undefined : msg,
        });
        throw err;
      } finally {
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
          this.activePromise = null;
          this.currentDedupeKey = null;
        }
        queueMicrotask(() => this.drainNext());
      }
    })();

    this.activePromise = promise;
    // Web API 側で非同期起動（fire-and-forget）した場合の未処理拒否を防止
    promise.catch(() => {});

    return { job: { ...this.currentJob }, promise };
  }

  private drainNext(): void {
    if (this.currentJob?.running || this.queue.length === 0) return;
    const next = this.queue.shift()!;
    this.emitQueueUpdate();
    const { promise } = this.executeNow(next.id, next.meta, next.runner);
    promise.then(next.resolve, next.reject);
  }

  /**
   * 排他的に1つのジョブを実行する。
   * 既に別ジョブが実行中の場合、allowQueue=true なら FIFO 待機キューへ積み、false なら JobBusyError を送出する。
   */
  startJob<T>(
    meta: StartJobMeta,
    runner: (ctx: JobRunContext) => Promise<T>,
  ): {
    job: JobStatus;
    promise: Promise<T>;
    queued: boolean;
    queuePosition: number;
    queue: QueuedJobInfo[];
  } {
    if (this.currentJob?.running) {
      if (!meta.allowQueue) {
        throw new JobBusyError(this.currentJob);
      }

      // 同一キーが既に実行中または待機中なら重複追加を防ぐ
      if (meta.dedupeKey) {
        if (this.currentDedupeKey === meta.dedupeKey) {
          return {
            job: { ...this.currentJob },
            promise: (this.activePromise ?? Promise.resolve(undefined)) as Promise<T>,
            queued: false,
            queuePosition: 0,
            queue: this.getQueue(),
          };
        }
        const existingIdx = this.queue.findIndex((q) => q.meta.dedupeKey === meta.dedupeKey);
        if (existingIdx >= 0) {
          const existing = this.queue[existingIdx];
          return {
            job: {
              id: existing.id,
              kind: existing.meta.kind,
              workKey: existing.meta.workKey,
              episodeId: existing.meta.episodeId,
              phase: existing.meta.initialPhase,
              message: `待機キューに登録済み (#${existingIdx + 1}): ${existing.label}`,
              completed: 0,
              total: 0,
              running: false,
              startedAt: existing.enqueuedAt,
              updatedAt: existing.enqueuedAt,
            },
            promise: existing.promise as Promise<T>,
            queued: true,
            queuePosition: existingIdx + 1,
            queue: this.getQueue(),
          };
        }
      }

      if (this.queue.length >= MAX_QUEUE_SIZE) {
        throw new Error(`待機キューの上限（${MAX_QUEUE_SIZE}件）に達しているため追加できません。`);
      }

      const id = crypto.randomBytes(6).toString("hex");
      const enqueuedAt = new Date().toISOString();
      const label = meta.label?.trim() || meta.initialMessage;

      let resolveFn!: (value: T) => void;
      let rejectFn!: (err: unknown) => void;
      const promise = new Promise<T>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });
      promise.catch(() => {});

      this.queue.push({
        id,
        meta,
        label,
        enqueuedAt,
        runner,
        promise,
        resolve: resolveFn,
        reject: rejectFn,
      });

      const queuePosition = this.queue.length;
      const queueSnapshot = this.getQueue();
      this.emitQueueUpdate();

      const queuedJobStatus: JobStatus = {
        id,
        kind: meta.kind,
        workKey: meta.workKey,
        episodeId: meta.episodeId,
        phase: meta.initialPhase,
        message: `待機キューに追加しました (#${queuePosition}): ${label}`,
        completed: 0,
        total: 0,
        running: false,
        startedAt: enqueuedAt,
        updatedAt: enqueuedAt,
      };

      return {
        job: queuedJobStatus,
        promise,
        queued: true,
        queuePosition,
        queue: queueSnapshot,
      };
    }

    const id = crypto.randomBytes(6).toString("hex");
    const started = this.executeNow(id, meta, runner);
    return {
      ...started,
      queued: false,
      queuePosition: 0,
      queue: this.getQueue(),
    };
  }
}
