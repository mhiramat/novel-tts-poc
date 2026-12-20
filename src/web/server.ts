import fs from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  AUDIO_EXPORT_FORMATS,
  exportEpisodeAudio,
  mimeTypeForAudioExt,
  type AudioExportFormat,
} from "../audio/export.js";
import { JobBusyError, type JobManager } from "../jobs/manager.js";
import type { LocalLlmClient } from "../llm/client.js";
import { EpisodeFetchBusyError, type NovelPreprocessPipeline } from "../preprocess/pipeline.js";
import { applyReadingDict } from "../reading_dict.js";
import type { WorkStore } from "../store.js";
import type { ReadingDictScope } from "../types.js";

const FetchWorkBodySchema = z.object({
  input: z.string().min(1),
  sourceId: z.string().min(1).optional(),
});

const FetchMoreBodySchema = z.object({
  count: z.number().int().min(0).max(200).optional(),
});

const PreprocessBodySchema = z.object({
  step: z.enum(["prepare", "cast", "script", "synthesize"]).default("prepare"),
  model: z.string().optional(),
  castModel: z.string().optional(),
  scriptModel: z.string().optional(),
  initialSegmentLimit: z.number().int().positive().optional(),
  synthesizeAll: z.boolean().optional(),
  overwriteAudio: z.boolean().optional(),
  chunkSize: z.number().int().positive().max(50).optional(),
  autoApproveWorkDict: z.boolean().optional(),
});

const SynthesizeBodySchema = z.object({
  fromId: z.number().int().positive().optional(),
  toId: z.number().int().positive().optional(),
  segmentIds: z.array(z.number().int().positive()).optional(),
  overwrite: z.boolean().optional(),
});

const RegenerateSpeakerBodySchema = z.object({
  name: z.string().min(1).optional(),
  attributes: z.string().min(1).optional(),
  voiceCaption: z.string().min(1).optional(),
  defaultInstructions: z.string().min(1).optional(),
  sampleText: z.string().min(1).optional(),
});

const PatchSegmentBodySchema = z.object({
  speakerId: z.string().min(1).optional(),
  type: z.enum(["narration", "dialogue"]).optional(),
  ttsText: z.string().min(1).optional(),
  instructions: z.string().optional(),
  pauseAfterMs: z.number().int().min(0).max(5000).optional(),
  resynthesize: z.boolean().optional(),
});

const UpsertReadingDictBodySchema = z.object({
  scope: z.enum(["work", "author", "global"]),
  surface: z.string().min(1),
  reading: z.string().min(1),
  note: z.string().optional(),
  episodeId: z.string().min(1).optional(),
  reapplyToEpisode: z.boolean().optional(),
  resynthesizeAffected: z.boolean().optional(),
});

const DeleteReadingDictBodySchema = z.object({
  scope: z.enum(["work", "author", "global"]),
  surface: z.string().min(1),
});

const ApproveSuggestionBodySchema = z.object({
  surface: z.string().min(1),
  scope: z.enum(["work", "author", "global"]).default("work"),
  reading: z.string().optional(),
  note: z.string().optional(),
  episodeId: z.string().min(1).optional(),
  reapplyToEpisode: z.boolean().optional(),
  resynthesizeAffected: z.boolean().optional(),
});

const DismissSuggestionBodySchema = z.object({
  surface: z.string().min(1),
});

function errorStatusFor(err: unknown): 400 | 404 | 409 | 500 {
  if (err instanceof JobBusyError || err instanceof EpisodeFetchBusyError) return 409;
  if (err instanceof z.ZodError) return 400;
  return 500;
}

function errorMessageFor(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

export function createWebApp(deps: {
  store: WorkStore;
  publicDir: string;
  llm?: LocalLlmClient;
  pipeline?: NovelPreprocessPipeline;
  jobs?: JobManager;
}) {
  const { store, publicDir, llm, pipeline, jobs } = deps;
  const app = new Hono();

  /**
   * 最新のカスタム読み辞書を対象エピソードの台本へ再適用し、変更があったセグメントIDを返す。
   */
  async function reapplyDictToEpisode(workKey: string, episodeId: string): Promise<number[]> {
    const resolved = await store.loadScopedReadingDicts({ workKey });
    if (resolved.merged.length === 0) return [];
    let segments;
    try {
      segments = await store.loadScript(workKey, episodeId);
    } catch {
      return [];
    }

    const affectedIds: number[] = [];
    for (const seg of segments) {
      const applied = applyReadingDict(seg.ttsText, resolved.merged);
      if (applied.text !== seg.ttsText) {
        seg.ttsText = applied.text;
        seg.audioUrl = undefined;
        affectedIds.push(seg.id);
      }
    }

    if (affectedIds.length > 0) {
      await store.saveScript(workKey, episodeId, segments, true);
    }
    return affectedIds;
  }

  // メインUI (public/index.html)
  app.get("/", async (c) => {
    const html = await fs.readFile(path.join(publicDir, "index.html"), "utf-8");
    return c.html(html);
  });

  // ローカルLLM設定・利用可能モデル一覧API
  app.get("/api/llm/config", (c) => {
    if (!llm) {
      return c.json({ enabled: false });
    }
    return c.json({ enabled: true, config: llm.getPublicConfig() });
  });

  app.get("/api/llm/models", async (c) => {
    if (!llm) {
      return c.json({ reachable: false, backend: "ollama", models: [], error: "LLM未初期化" });
    }
    const result = await llm.listModels();
    return c.json(result);
  });

  // 現在のジョブ状態取得・キャンセルAPI
  app.get("/api/jobs/current", (c) => {
    return c.json({ job: jobs?.getCurrentJob() ?? null });
  });

  app.post("/api/jobs/cancel", (c) => {
    if (!jobs) {
      return c.json({ cancelled: false, job: null });
    }
    return c.json(jobs.cancelCurrentJob());
  });

  // 保存済み作品一覧API
  app.get("/api/works", async (c) => {
    const works = await store.listWorks();
    return c.json({ works });
  });

  // 作品取得API（青空文庫URLまたはローカルファイルパス）
  app.post("/api/works/fetch", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    try {
      const body = FetchWorkBodySchema.parse(await c.req.json());
      const work = await pipeline.fetchWork(body.input.trim(), body.sourceId);
      return c.json({
        workKey: work.workKey,
        sourceId: work.sourceId,
        title: work.title,
        author: work.author,
        episodeId: work.episodes[0]?.episodeId ?? "ep_001",
        totalEpisodes: work.episodes.length,
        totalRemoteEpisodes: work.totalRemoteEpisodes ?? null,
        canFetchMore: pipeline.canFetchMoreEpisodes(work),
        episodes: work.episodes.map((e) => ({ episodeId: e.episodeId, title: e.title })),
      });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 既存作品の続きエピソード追加ダウンロード起動・中止API（LLM/TTSジョブ稼働中でも並行実行可）
  app.post("/api/works/:workKey/fetch-more", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey } = c.req.param();
    try {
      const body = FetchMoreBodySchema.parse(await c.req.json().catch(() => ({})));
      const { status, promise } = await pipeline.startFetchMoreEpisodes({
        workKey,
        count: body.count,
      });
      promise.catch((err) => {
        console.error(`[web] fetch-more (${workKey}) failed:`, err);
      });
      return c.json({ status: "started", episodeFetch: status }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  app.post("/api/works/:workKey/fetch-more/cancel", (c) => {
    if (!pipeline) {
      return c.json({ cancelled: false, status: null });
    }
    const { workKey } = c.req.param();
    return c.json(pipeline.cancelEpisodeFetch(workKey));
  });

  // 作品・キャスト・エピソード台本・辞書・辞書候補取得API
  app.get("/api/works/:workKey/episodes/:epId", async (c) => {
    const { workKey, epId } = c.req.param();
    try {
      const work = await store.loadWork(workKey);
      const speakers = await store.loadSpeakers(workKey);
      const segments = await store.loadScript(workKey, epId).catch(() => []);
      const readingDict = await store.loadScopedReadingDicts({
        workKey: work.workKey,
        author: work.author,
      });
      const readingSuggestions = await store.loadReadingSuggestions(work.workKey);
      const currentEpisode = work.episodes.find((e) => e.episodeId === epId);

      return c.json({
        workKey: work.workKey,
        sourceId: work.sourceId,
        sourceUrl: work.sourceUrl,
        title: work.title,
        author: work.author,
        episodeId: epId,
        episodeTitle: currentEpisode?.title ?? epId,
        totalEpisodes: work.episodes.length,
        totalRemoteEpisodes: work.totalRemoteEpisodes ?? null,
        canFetchMore: pipeline ? pipeline.canFetchMoreEpisodes(work) : false,
        episodes: work.episodes.map((e) => ({
          episodeId: e.episodeId,
          title: e.title,
        })),
        speakers,
        segments,
        readingDict: {
          merged: readingDict.merged,
          scoped: readingDict.scoped,
        },
        readingSuggestions,
        currentJob: jobs?.getCurrentJob() ?? null,
        episodeFetchStatus: pipeline?.getActiveEpisodeFetch(work.workKey) ?? null,
      });
    } catch {
      return c.json({ error: "Work not found" }, 404);
    }
  });

  // ローカルLLM前処理（段階実行／一括実行）ジョブ起動API
  app.post("/api/works/:workKey/episodes/:epId/preprocess", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, epId } = c.req.param();
    try {
      const body = PreprocessBodySchema.parse(await c.req.json().catch(() => ({})));
      const { job } = jobs.startJob(
        {
          kind: `preprocess:${body.step}`,
          workKey,
          episodeId: epId,
          initialPhase: body.step === "synthesize" ? "synthesize" : "cast",
          initialMessage: `ローカルLLM処理を開始 (${body.step})`,
        },
        ({ signal, report }) =>
          pipeline.run({
            workKey,
            episodeId: epId,
            step: body.step,
            model: body.model,
            castModel: body.castModel,
            scriptModel: body.scriptModel,
            initialSegmentLimit: body.initialSegmentLimit,
            synthesizeAll: body.synthesizeAll,
            overwriteAudio: body.overwriteAudio,
            chunkSize: body.chunkSize,
            autoApproveWorkDict: body.autoApproveWorkDict,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 台本セグメント音声合成ジョブ起動API（範囲指定・単体指定・残り全件）
  app.post("/api/works/:workKey/episodes/:epId/synthesize", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, epId } = c.req.param();
    try {
      const body = SynthesizeBodySchema.parse(await c.req.json().catch(() => ({})));
      const { job } = jobs.startJob(
        {
          kind: "synthesize",
          workKey,
          episodeId: epId,
          initialPhase: "synthesize",
          initialMessage: "音声合成を開始します",
        },
        ({ signal, report }) =>
          pipeline.synthesizeRange({
            workKey,
            episodeId: epId,
            fromId: body.fromId,
            toId: body.toId,
            segmentIds: body.segmentIds,
            overwrite: body.overwrite ?? false,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 人間による個別セグメントの台本・演出インライン編集（＋任意で即単体再合成）API
  app.patch("/api/works/:workKey/episodes/:epId/segments/:segId", async (c) => {
    const { workKey, epId, segId: segIdRaw } = c.req.param();
    const segId = Number(segIdRaw);
    if (!Number.isInteger(segId) || segId <= 0) {
      return c.json({ error: "Invalid segment ID" }, 400);
    }

    try {
      const body = PatchSegmentBodySchema.parse(await c.req.json());
      const segments = await store.loadScript(workKey, epId);
      const target = segments.find((s) => s.id === segId);
      if (!target) {
        return c.json({ error: `Segment #${segId} not found` }, 404);
      }

      if (body.speakerId !== undefined) {
        const speakers = await store.loadSpeakers(workKey);
        if (!speakers.some((s) => s.id === body.speakerId)) {
          return c.json({ error: `未登録の speakerId: "${body.speakerId}"` }, 400);
        }
      }

      const prevKey = `${target.speakerId}\0${target.ttsText}\0${target.instructions ?? ""}`;
      if (body.speakerId !== undefined) target.speakerId = body.speakerId;
      if (body.type !== undefined) target.type = body.type;
      if (body.ttsText !== undefined) target.ttsText = body.ttsText.trim();
      if (body.instructions !== undefined) {
        target.instructions = body.instructions.trim() || undefined;
      }
      if (body.pauseAfterMs !== undefined) target.pauseAfterMs = body.pauseAfterMs;

      const nextKey = `${target.speakerId}\0${target.ttsText}\0${target.instructions ?? ""}`;
      if (prevKey !== nextKey || body.resynthesize) {
        target.audioUrl = undefined;
      }

      await store.saveScript(workKey, epId, segments, true);

      let startedJob = null;
      if (body.resynthesize && pipeline && jobs) {
        const { job } = jobs.startJob(
          {
            kind: `synthesize:seg_${segId}`,
            workKey,
            episodeId: epId,
            initialPhase: "synthesize",
            initialMessage: `セグメント #${segId} を再合成中`,
          },
          ({ signal, report }) =>
            pipeline.synthesizeRange({
              workKey,
              episodeId: epId,
              segmentIds: [segId],
              overwrite: true,
              signal,
              onProgress: report,
            }),
        );
        startedJob = job;
      }

      return c.json({ status: "updated", segment: target, job: startedJob });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャスト声質編集＆再生成API
  app.post("/api/works/:workKey/speakers/:speakerId/regenerate", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, speakerId } = c.req.param();
    try {
      const body = RegenerateSpeakerBodySchema.parse(await c.req.json().catch(() => ({})));
      const { job } = jobs.startJob(
        {
          kind: `speaker_regenerate:${speakerId}`,
          workKey,
          initialPhase: "speaker_regenerate",
          initialMessage: `話者 ${speakerId} の声モデルを再生成中`,
        },
        ({ signal, report }) =>
          pipeline.regenerateSpeaker({
            workKey,
            speakerId,
            name: body.name,
            attributes: body.attributes,
            voiceCaption: body.voiceCaption,
            defaultInstructions: body.defaultInstructions,
            sampleText: body.sampleText,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 作品の適用済みカスタム読み辞書取得API
  app.get("/api/works/:workKey/reading-dict", async (c) => {
    const { workKey } = c.req.param();
    try {
      const work = await store.loadWork(workKey);
      const dict = await store.loadScopedReadingDicts({
        workKey: work.workKey,
        author: work.author,
      });
      return c.json({
        workKey: work.workKey,
        author: work.author,
        merged: dict.merged,
        scoped: dict.scoped,
      });
    } catch {
      return c.json({ error: "Work not found" }, 404);
    }
  });

  // 人間によるカスタム読み辞書の手動追加・更新API（任意で台本再適用＋影響セグメント再合成）
  app.post("/api/works/:workKey/reading-dict", async (c) => {
    const { workKey } = c.req.param();
    try {
      const body = UpsertReadingDictBodySchema.parse(await c.req.json());
      let author: string | undefined;
      if (body.scope === "author") {
        const work = await store.loadWork(workKey);
        author = work.author?.trim();
        if (!author) {
          return c.json({ error: "作品に作者名が設定されていないため author 辞書へ登録できません。" }, 400);
        }
      }

      const entries = await store.upsertReadingDict({
        scope: body.scope as ReadingDictScope,
        workKey: body.scope === "work" ? workKey : undefined,
        author,
        entries: [
          {
            surface: body.surface.trim(),
            reading: body.reading.trim(),
            note: body.note?.trim() || undefined,
          },
        ],
      });

      // 同じ表記の未承認候補があれば自動で解消する
      await store.removeReadingSuggestions(workKey, [body.surface.trim()]).catch(() => {});

      let affectedSegmentIds: number[] = [];
      let startedJob = null;
      if (body.reapplyToEpisode && body.episodeId) {
        affectedSegmentIds = await reapplyDictToEpisode(workKey, body.episodeId);
        if (body.resynthesizeAffected && affectedSegmentIds.length > 0 && pipeline && jobs) {
          const { job } = jobs.startJob(
            {
              kind: "synthesize:dict_reapply",
              workKey,
              episodeId: body.episodeId,
              initialPhase: "synthesize",
              initialMessage: `辞書反映した ${affectedSegmentIds.length} セグメントを再合成中`,
            },
            ({ signal, report }) =>
              pipeline.synthesizeRange({
                workKey,
                episodeId: body.episodeId!,
                segmentIds: affectedSegmentIds,
                overwrite: true,
                signal,
                onProgress: report,
              }),
          );
          startedJob = job;
        }
      }

      return c.json({
        status: "updated",
        scope: body.scope,
        count: entries.length,
        affectedSegmentIds,
        job: startedJob,
      });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 人間によるカスタム読み辞書のエントリ削除API
  app.delete("/api/works/:workKey/reading-dict", async (c) => {
    const { workKey } = c.req.param();
    try {
      const body = DeleteReadingDictBodySchema.parse(await c.req.json());
      let author: string | undefined;
      if (body.scope === "author") {
        const work = await store.loadWork(workKey);
        author = work.author?.trim();
      }
      const res = await store.deleteReadingDictEntries({
        scope: body.scope as ReadingDictScope,
        workKey: body.scope === "work" ? workKey : undefined,
        author,
        surfaces: [body.surface.trim()],
      });
      return c.json({
        status: "deleted",
        removedCount: res.removedCount,
        remainingCount: res.entries.length,
      });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // ローカルLLM抽出の読み辞書候補取得・承認・却下API
  app.get("/api/works/:workKey/reading-suggestions", async (c) => {
    const { workKey } = c.req.param();
    const suggestions = await store.loadReadingSuggestions(workKey);
    return c.json({ workKey, suggestions });
  });

  app.post("/api/works/:workKey/reading-suggestions/approve", async (c) => {
    const { workKey } = c.req.param();
    try {
      const body = ApproveSuggestionBodySchema.parse(await c.req.json());
      const res = await store.approveReadingSuggestion({
        workKey,
        surface: body.surface.trim(),
        scope: body.scope as ReadingDictScope,
        reading: body.reading?.trim() || undefined,
        note: body.note?.trim() || undefined,
      });

      let affectedSegmentIds: number[] = [];
      let startedJob = null;
      if (body.reapplyToEpisode && body.episodeId) {
        affectedSegmentIds = await reapplyDictToEpisode(workKey, body.episodeId);
        if (body.resynthesizeAffected && affectedSegmentIds.length > 0 && pipeline && jobs) {
          const { job } = jobs.startJob(
            {
              kind: "synthesize:dict_approve",
              workKey,
              episodeId: body.episodeId,
              initialPhase: "synthesize",
              initialMessage: `承認した辞書を反映した ${affectedSegmentIds.length} セグメントを再合成中`,
            },
            ({ signal, report }) =>
              pipeline.synthesizeRange({
                workKey,
                episodeId: body.episodeId!,
                segmentIds: affectedSegmentIds,
                overwrite: true,
                signal,
                onProgress: report,
              }),
          );
          startedJob = job;
        }
      }

      return c.json({
        status: "approved",
        approved: res.approved,
        remainingSuggestions: res.remainingSuggestions,
        affectedSegmentIds,
        job: startedJob,
      });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  app.post("/api/works/:workKey/reading-suggestions/dismiss", async (c) => {
    const { workKey } = c.req.param();
    try {
      const body = DismissSuggestionBodySchema.parse(await c.req.json());
      const res = await store.removeReadingSuggestions(workKey, [body.surface.trim()]);
      return c.json({
        status: "dismissed",
        removedCount: res.removedCount,
        remainingSuggestions: res.suggestions,
      });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // エピソード連結＆形式変換エクスポート / ダウンロードAPI
  app.get("/api/works/:workKey/episodes/:epId/export", async (c) => {
    const { workKey, epId } = c.req.param();
    const formatRaw = (c.req.query("format") ?? "mp3").toLowerCase();
    if (!(AUDIO_EXPORT_FORMATS as readonly string[]).includes(formatRaw)) {
      return c.json(
        { error: `Unsupported format "${formatRaw}". Use one of: ${AUDIO_EXPORT_FORMATS.join(", ")}` },
        400,
      );
    }
    const fromIdRaw = c.req.query("fromId");
    const toIdRaw = c.req.query("toId");
    const fromId = fromIdRaw ? Number(fromIdRaw) : undefined;
    const toId = toIdRaw ? Number(toIdRaw) : undefined;
    const download = c.req.query("download") === "1" || c.req.query("download") === "true";

    try {
      const exported = await exportEpisodeAudio({
        store,
        workKey,
        episodeId: epId,
        format: formatRaw as AudioExportFormat,
        fromId: Number.isFinite(fromId) ? fromId : undefined,
        toId: Number.isFinite(toId) ? toId : undefined,
      });

      if (download) {
        const buf = await fs.readFile(exported.filePath);
        return new Response(buf, {
          status: 200,
          headers: {
            "Content-Type": exported.mimeType,
            "Content-Disposition": `attachment; filename="${exported.fileName}"`,
            "Cache-Control": "no-store",
          },
        });
      }

      return c.json(exported);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 生成済み音声ファイル配信（WAV / MP3 / Opus / Ogg / FLAC、キャッシュ無効化で再生成を即時反映）
  app.get("/media/*", async (c) => {
    const relPath = decodeURIComponent(c.req.path.replace(/^\/media\//, ""));
    const dataRootAbs = path.resolve(store.dataRoot);
    const absPath = path.resolve(dataRootAbs, relPath);

    if (!absPath.startsWith(dataRootAbs + path.sep)) {
      return c.text("Forbidden", 403);
    }

    try {
      const buf = await fs.readFile(absPath);
      const mime = mimeTypeForAudioExt(path.extname(absPath));
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return c.text("Not Found", 404);
    }
  });

  // リアルタイム更新通知 (Server-Sent Events)
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      const unsubscribe = store.onEvent((event) => {
        if (closed) return;
        stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {
          closed = true;
        });
      });

      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });

      await stream.writeSSE({
        event: "connected",
        data: JSON.stringify({ status: "connected" }),
      });

      while (!closed) {
        await stream.sleep(15000);
        if (closed) break;
        try {
          await stream.writeSSE({ event: "ping", data: "ok" });
        } catch {
          closed = true;
        }
      }
      unsubscribe();
    }),
  );

  return app;
}
