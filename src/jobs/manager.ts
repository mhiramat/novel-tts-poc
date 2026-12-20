import crypto from "node:crypto";
import type { WorkStore } from "../store.js";
import type { JobPhase, JobStatus } from "../types.js";
import type { ProgressReporter } from "../preprocess/pipeline.js";

export class JobBusyError extends Error {
  constructor(public readonly activeJob: JobStatus) {
    super(`別のジョブが実行中です (${activeJob.kind}: ${activeJob.message})`);
    this.name = "JobBusyError";
  }
}

export class JobManager {
  private currentJob: JobStatus | null = null;
  private activeAbortController: AbortController | null = null;
  private activePromise: Promise<unknown> | null = null;

  constructor(private readonly store: WorkStore) {}

  getCurrentJob(): JobStatus | null {
    return this.currentJob ? { ...this.currentJob } : null;
  }

  isRunning(): boolean {
    return Boolean(this.currentJob?.running);
  }

  cancelCurrentJob(): { cancelled: boolean; job: JobStatus | null } {
    if (!this.currentJob?.running || !this.activeAbortController) {
      return { cancelled: false, job: this.getCurrentJob() };
    }
    this.activeAbortController.abort(new Error("ユーザーによりキャンセルされました"));
    this.updateJob({
      phase: "cancelled",
      message: "キャンセル要求を受け付けました...",
    });
    return { cancelled: true, job: this.getCurrentJob() };
  }

  private updateJob(patch: Partial<JobStatus>): void {
    if (!this.currentJob) return;
    this.currentJob = {
      ...this.currentJob,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.store.emitEvent({ type: "job_updated", job: { ...this.currentJob } });
  }

  /**
   * 排他的に1つのバックグラウンド／同期ジョブを実行する。
   * 既に別のジョブが実行中の場合は JobBusyError を送出する。
   */
  startJob<T>(
    meta: {
      kind: string;
      workKey?: string;
      episodeId?: string;
      initialPhase: JobPhase;
      initialMessage: string;
    },
    runner: (ctx: {
      signal: AbortSignal;
      report: ProgressReporter;
      setContext: (ctxPatch: { workKey?: string; episodeId?: string }) => void;
    }) => Promise<T>,
  ): { job: JobStatus; promise: Promise<T> } {
    if (this.currentJob?.running) {
      throw new JobBusyError(this.currentJob);
    }

    const now = new Date().toISOString();
    const controller = new AbortController();
    this.activeAbortController = controller;

    this.currentJob = {
      id: crypto.randomBytes(6).toString("hex"),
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
    this.store.emitEvent({ type: "job_updated", job: { ...this.currentJob } });

    const report: ProgressReporter = (update) => {
      this.updateJob({
        phase: update.phase,
        message: update.message,
        completed: update.completed ?? this.currentJob?.completed ?? 0,
        total: update.total ?? this.currentJob?.total ?? 0,
      });
    };

    const setContext = (ctxPatch: { workKey?: string; episodeId?: string }) => {
      this.updateJob(ctxPatch);
    };

    const promise = (async () => {
      try {
        const result = await runner({
          signal: controller.signal,
          report,
          setContext,
        });
        this.updateJob({
          phase: "done",
          running: false,
          message: "完了しました",
        });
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
        }
      }
    })();

    this.activePromise = promise;
    // Web API 側で非同期起動（fire-and-forget）した場合の未処理拒否を防止
    promise.catch(() => {});

    return { job: { ...this.currentJob }, promise };
  }
}
