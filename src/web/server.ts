import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  AUDIO_EXPORT_FORMATS,
  compressExistingDataToOpus,
  exportEpisodeAudio,
  exportEpisodesAudio,
  mimeTypeForAudioExt,
  type AudioExportFormat,
} from "../audio/export.js";
import {
  DELIVERY_STATES,
  EMOTION_INTENSITIES,
  EMOTION_TYPES,
  MAX_DELIVERY_STATES,
  getDirectionPresetsCatalog,
  normalizeSpeechDirection,
} from "../direction/presets.js";
import { resolveEffectiveSpeechForSynthesis } from "../direction/resolver.js";
import { JobBusyError, type JobManager } from "../jobs/manager.js";
import type { LocalLlmClient } from "../llm/client.js";
import {
  EpisodeFetchBusyError,
  resolveDefaultAnnotationMode,
  type NovelPreprocessPipeline,
} from "../preprocess/pipeline.js";
import { applyReadingDict } from "../reading_dict.js";
import { parseMarkdownNovel } from "../plugins/local_file.js";
import type { WorkStore } from "../store.js";
import { getVoiceBuilderCatalog } from "../tts/voice_builder.js";
import type { ReadingDictScope } from "../types.js";

const FetchWorkBodySchema = z.object({
  input: z.string().min(1),
  sourceId: z.string().min(1).optional(),
});

const FetchMoreBodySchema = z.object({
  count: z.number().int().min(0).max(200).optional(),
});

const DirectionSchema = z.object({
  emotion: z.enum(EMOTION_TYPES).optional(),
  intensity: z.enum(EMOTION_INTENSITIES).optional(),
  states: z.array(z.enum(DELIVERY_STATES)).max(MAX_DELIVERY_STATES).optional(),
});

const PreprocessBodySchema = z.object({
  step: z.enum(["prepare", "cast", "script", "synthesize"]).default("prepare"),
  annotationMode: z.enum(["speaker_only", "expressive"]).optional(),
  model: z.string().optional(),
  castModel: z.string().optional(),
  scriptModel: z.string().optional(),
  initialSegmentLimit: z.number().int().positive().optional(),
  synthesizeAll: z.boolean().optional(),
  overwriteAudio: z.boolean().optional(),
  chunkSize: z.number().int().positive().max(50).optional(),
  autoApproveWorkDict: z.boolean().optional(),
  useCastLibrary: z.boolean().optional(),
  narratorLibraryCastId: z.string().min(1).optional(),
  libraryCastMode: z.enum(["link", "copy"]).optional(),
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
  episodeId: z.string().min(1).optional(),
  resynthesizeSegments: z.boolean().default(true),
});

const PatchSpeakerBodySchema = z.object({
  name: z.string().min(1).optional(),
  aliases: z.array(z.string()).optional(),
  attributes: z.string().min(1).optional(),
  defaultInstructions: z.string().min(1).optional(),
  keepOldNameAsAlias: z.boolean().optional(),
});

const UpsertVariantBodySchema = z.object({
  variantId: z
    .string()
    .regex(/^[a-z0-9_-]+$/, "variantIdは半角小文字英数字・ハイフン・アンダースコアのみ"),
  label: z.string().min(1),
  kind: z.enum(["persona", "evolution"]),
  aliases: z.array(z.string()).optional(),
  attributes: z.string().min(1),
  defaultDirection: DirectionSchema.nullable().optional(),
  voiceCaption: z.string().optional(),
  defaultInstructions: z.string().optional(),
  sampleText: z.string().optional(),
  episodeId: z.string().min(1).optional(),
  resynthesizeSegments: z.boolean().default(true),
});

const MergeSpeakerBodySchema = z.object({
  targetSpeakerId: z.string().min(1),
});

const CreateSpeakerBodySchema = z.object({
  speakerId: z
    .string()
    .regex(/^[a-z0-9_-]+$/, "speakerIdは半角小文字英数字・ハイフン・アンダースコアのみ")
    .optional(),
  name: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  attributes: z.string().min(1),
  voiceCaption: z.string().optional(),
  defaultInstructions: z.string().optional(),
  sampleText: z.string().optional(),
  libraryCastId: z.string().min(1).optional(),
  libraryLinkMode: z.enum(["link", "copy"]).default("link"),
});

const ApplyCastLibraryBodySchema = z.object({
  castId: z.string().min(1),
  mode: z.enum(["link", "copy"]).default("link"),
  variantId: z.string().min(1).optional(),
  episodeId: z.string().min(1).optional(),
  resynthesizeSegments: z.boolean().default(true),
});

const DetachCastLibraryBodySchema = z.object({
  variantId: z.string().min(1).optional(),
});

const SaveSpeakerToCastLibraryBodySchema = z.object({
  workKey: z.string().min(1),
  speakerId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  castId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, "castIdは半角英数字・ハイフン・アンダースコアのみ")
    .optional(),
  name: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
  overwrite: z.boolean().optional(),
});

const CreateCastLibraryBodySchema = z.object({
  castId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, "castIdは半角英数字・ハイフン・アンダースコアのみ")
    .optional(),
  name: z.string().min(1),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
  voiceCaption: z.string().min(1),
  defaultInstructions: z.string().optional(),
  sampleText: z.string().optional(),
  seed: z.number().int().min(0).optional(),
});

const PatchCastLibraryBodySchema = z.object({
  name: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
  defaultInstructions: z.string().min(1).optional(),
});

const RegenerateCastLibraryBodySchema = z.object({
  name: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
  voiceCaption: z.string().min(1).optional(),
  defaultInstructions: z.string().min(1).optional(),
  sampleText: z.string().min(1).optional(),
  seed: z.number().int().min(0).optional(),
});

const DeriveCastLibraryBodySchema = z.object({
  castId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, "castIdは半角英数字・ハイフン・アンダースコアのみ")
    .optional(),
  name: z.string().min(1),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
  actingInstructions: z.string().min(1),
  sampleText: z.string().optional(),
  seed: z.number().int().min(0).optional(),
});

const GenerateCastLibraryCandidatesBodySchema = z.object({
  castId: z.string().min(1).optional(),
  parentCastId: z.string().min(1).optional(),
  voiceCaption: z.string().optional(),
  defaultInstructions: z.string().optional(),
  actingInstructions: z.string().optional(),
  sampleText: z.string().optional(),
  count: z.number().int().min(1).max(8).default(4),
  seeds: z.array(z.number().int().min(0)).optional(),
});

const AdoptCastLibraryCandidateBodySchema = z.object({
  candidateId: z.string().min(1),
  createNew: z.boolean().optional(),
  castId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/, "castIdは半角英数字・ハイフン・アンダースコアのみ")
    .optional(),
  parentCastId: z.string().min(1).optional(),
  actingInstructions: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
  voiceCaption: z.string().min(1).optional(),
  defaultInstructions: z.string().optional(),
});

const ImportCastLibraryBodySchema = z.object({
  bundle: z.unknown(),
  conflictMode: z.enum(["rename", "overwrite", "skip"]).default("rename"),
});

const DeleteSpeakerBodySchema = z.object({
  fallbackSpeakerId: z.string().min(1).optional(),
});

const LinkSpeakerAliasBodySchema = z.object({
  targetSpeakerId: z.string().min(1).nullable(),
});

const GenerateVoiceCandidatesBodySchema = z.object({
  speakerId: z.string().min(1).optional(),
  variantId: z.string().min(1).optional(),
  voiceCaption: z.string().min(1),
  defaultInstructions: z.string().optional(),
  sampleText: z.string().optional(),
  count: z.number().int().min(1).max(8).default(4),
  seeds: z.array(z.number().int().min(0)).optional(),
});

const AdoptVoiceCandidateBodySchema = z.object({
  candidateId: z.string().min(1),
  createNew: z.boolean().optional(),
  speakerId: z
    .string()
    .regex(/^[a-z0-9_-]+$/, "speakerIdは半角小文字英数字・ハイフン・アンダースコアのみ")
    .optional(),
  variantId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  aliases: z.array(z.string()).optional(),
  attributes: z.string().min(1).optional(),
  voiceCaption: z.string().min(1).optional(),
  defaultInstructions: z.string().optional(),
  episodeId: z.string().min(1).optional(),
  resynthesizeSegments: z.boolean().default(true),
});

const PutEpisodeCastBodySchema = z.object({
  speakers: z.array(
    z.object({
      speakerId: z.string().min(1),
      variantId: z.string().nullable().optional(),
      defaultDirection: DirectionSchema.nullable().optional(),
      note: z.string().optional(),
    }),
  ),
});

const PatchSegmentBodySchema = z.object({
  speakerId: z.string().min(1).optional(),
  variantId: z.string().nullable().optional(),
  type: z.enum(["narration", "dialogue"]).optional(),
  ttsText: z.string().min(1).optional(),
  direction: DirectionSchema.nullable().optional(),
  customInstructions: z.string().nullable().optional(),
  /** @deprecated 後方互換用 */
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

const MultiEpisodeExportBodySchema = z.object({
  episodeIds: z.array(z.string().min(1)).min(1),
  format: z.enum(["wav", "mp3", "opus", "ogg", "flac"]).default("mp3"),
  mode: z.enum(["merged", "zip"]).default("merged"),
  episodePauseMs: z.number().int().min(0).max(10000).default(1500),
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

  // 構造化演出プリセットマスタ取得API
  app.get("/api/direction-presets", (c) => {
    return c.json({
      defaultAnnotationMode: resolveDefaultAnnotationMode(),
      ...getDirectionPresetsCatalog(),
    });
  });

  // 声質ビルダー（Voice Caption Builder）マスタ取得API
  app.get("/api/voice-builder-presets", (c) => {
    return c.json(getVoiceBuilderCatalog());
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

  // 現在のジョブ状態・待機キュー取得・キャンセル・キュー管理API
  app.get("/api/jobs/current", (c) => {
    return c.json({
      job: jobs?.getCurrentJob() ?? null,
      queue: jobs?.getQueue() ?? [],
    });
  });

  app.post("/api/jobs/cancel", (c) => {
    if (!jobs) {
      return c.json({ cancelled: false, job: null, queue: [] });
    }
    return c.json(jobs.cancelCurrentJob());
  });

  app.delete("/api/jobs/queue/:jobId", (c) => {
    if (!jobs) {
      return c.json({ removed: false, queue: [] });
    }
    const { jobId } = c.req.param();
    return c.json(jobs.removeQueuedJob(jobId));
  });

  app.delete("/api/jobs/queue", (c) => {
    if (!jobs) {
      return c.json({ removedCount: 0, queue: [] });
    }
    return c.json(jobs.clearQueue());
  });

  // ローカル保存容量（data/ 内訳・生成WAV容量・ディスク空き容量）取得API
  app.get("/api/storage/usage", async (c) => {
    try {
      const forceRefresh = c.req.query("refresh") === "1";
      const usage = await store.getStorageUsage({ forceRefresh });
      return c.json(usage);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 既存 WAV ファイルの Opus 一括圧縮＆重複 Export WAV 削除ジョブ起動API
  app.post("/api/storage/compress", async (c) => {
    if (!jobs) {
      return c.json({ error: "JobManager is not configured" }, 503);
    }
    try {
      const { job } = jobs.startJob(
        {
          kind: "storage:compress_opus",
          workKey: "_storage",
          initialPhase: "synthesize",
          initialMessage: "既存WAVファイルのOpus圧縮対象を走査中...",
        },
        ({ signal, report }) =>
          compressExistingDataToOpus({
            store,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 保存済み作品一覧API
  app.get("/api/works", async (c) => {
    const works = await store.listWorks();
    return c.json({ works });
  });

  // 作品取得API（青空文庫/カクヨム/なろうURL またはローカルファイルパス）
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

  // ローカル小説ファイルアップロード取り込みAPI（Markdown .md/.markdown / テキスト .txt / なろう縦書きPDF .pdf）
  const MAX_TEXT_UPLOAD_BYTES = 20 * 1024 * 1024;
  app.post("/api/works/upload-file", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    let tmpDir: string | null = null;
    try {
      const formData = await c.req.formData();
      const uploaded = formData.get("file");
      if (!(uploaded instanceof File)) {
        return c.json({ error: "ファイル（fileフィールド）を指定してください。" }, 400);
      }

      const originalName = path.basename(uploaded.name || "novel.md");
      if (uploaded.size === 0) {
        return c.json({ error: "ファイルが空です。" }, 400);
      }

      if (/\.pdf$/i.test(originalName)) {
        if (uploaded.size > MAX_PDF_UPLOAD_BYTES) {
          return c.json({ error: "PDFファイルサイズが上限（50MB）を超えています。" }, 400);
        }
        const buf = Buffer.from(await uploaded.arrayBuffer());
        if (buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
          return c.json({ error: "有効なPDFファイルではありません。" }, 400);
        }
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "novel-tts-pdf-"));
        const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload.pdf";
        const tmpPdfPath = path.join(
          tmpDir,
          safeName.endsWith(".pdf") ? safeName : `${safeName}.pdf`,
        );
        await fs.writeFile(tmpPdfPath, buf);

        const work = await pipeline.fetchWork(tmpPdfPath, "narou_pdf");
        if (work.sourceUrl === tmpPdfPath) {
          work.sourceUrl = `uploaded:${originalName}`;
          await store.saveWork(work);
        }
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
      }

      if (/\.(md|markdown|txt)$/i.test(originalName)) {
        if (uploaded.size > MAX_TEXT_UPLOAD_BYTES) {
          return c.json({ error: "テキスト/Markdownファイルサイズが上限（20MB）を超えています。" }, 400);
        }
        const rawText = await uploaded.text();
        const work = parseMarkdownNovel(rawText, {
          fileName: originalName,
          sourceUrl: `uploaded:${originalName}`,
          sourceId: "local_file",
          hashSeed: `uploaded:${originalName}`,
        });
        await store.saveWork(work);
        return c.json({
          workKey: work.workKey,
          sourceId: work.sourceId,
          title: work.title,
          author: work.author,
          episodeId: work.episodes[0]?.episodeId ?? "ep_001",
          totalEpisodes: work.episodes.length,
          totalRemoteEpisodes: null,
          canFetchMore: false,
          episodes: work.episodes.map((e) => ({ episodeId: e.episodeId, title: e.title })),
        });
      }

      return c.json(
        { error: "対応ファイル形式は .md / .markdown / .txt / .pdf です。" },
        400,
      );
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    } finally {
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  // 縦書きPDFアップロード取り込みAPI（OS一時領域で解析し、完了・エラー問わず即座に自動削除）
  const MAX_PDF_UPLOAD_BYTES = 50 * 1024 * 1024;
  app.post("/api/works/upload-pdf", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    let tmpDir: string | null = null;
    try {
      const formData = await c.req.formData();
      const uploaded = formData.get("file");
      if (!(uploaded instanceof File)) {
        return c.json({ error: "PDFファイル（fileフィールド）を指定してください。" }, 400);
      }

      const originalName = path.basename(uploaded.name || "upload.pdf");
      if (!/\.pdf$/i.test(originalName)) {
        return c.json({ error: "拡張子が .pdf のファイルを選択してください。" }, 400);
      }
      if (uploaded.size === 0) {
        return c.json({ error: "PDFファイルが空です。" }, 400);
      }
      if (uploaded.size > MAX_PDF_UPLOAD_BYTES) {
        return c.json({ error: "PDFファイルサイズが上限（50MB）を超えています。" }, 400);
      }

      const buf = Buffer.from(await uploaded.arrayBuffer());
      if (buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        return c.json({ error: "有効なPDFファイルではありません。" }, 400);
      }

      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "novel-tts-pdf-"));
      const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload.pdf";
      const tmpPdfPath = path.join(tmpDir, safeName.endsWith(".pdf") ? safeName : `${safeName}.pdf`);
      await fs.writeFile(tmpPdfPath, buf);

      const work = await pipeline.fetchWork(tmpPdfPath, "narou_pdf");
      // 削除済み一時パスが work.json に残らないよう置き換える
      if (work.sourceUrl === tmpPdfPath) {
        work.sourceUrl = `uploaded:${originalName}`;
        await store.saveWork(work);
      }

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
    } finally {
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {
          // ignore cleanup failure
        });
      }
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
      const episodeCast = await store.loadEpisodeCast(workKey, epId);
      const segments = await store.loadScript(workKey, epId).catch(() => []);
      const readingDict = await store.loadScopedReadingDicts({
        workKey: work.workKey,
        author: work.author,
      });
      const readingSuggestions = await store.loadReadingSuggestions(work.workKey);
      const currentEpisode = work.episodes.find((e) => e.episodeId === epId);
      const episodesSummary = await Promise.all(
        work.episodes.map(async (e) => {
          const epSegs =
            e.episodeId === epId
              ? segments
              : await store.loadScript(workKey, e.episodeId).catch(() => []);
          const readySegments = epSegs.filter((s) => Boolean(s.audioUrl)).length;
          return {
            episodeId: e.episodeId,
            title: e.title,
            readySegments,
            totalSegments: epSegs.length,
          };
        }),
      );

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
        episodes: episodesSummary,
        speakers,
        episodeCast,
        segments,
        readingDict: {
          merged: readingDict.merged,
          scoped: readingDict.scoped,
        },
        readingSuggestions,
        currentJob: jobs?.getCurrentJob() ?? null,
        jobQueue: jobs?.getQueue() ?? [],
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
            annotationMode: body.annotationMode,
            model: body.model,
            castModel: body.castModel,
            scriptModel: body.scriptModel,
            initialSegmentLimit: body.initialSegmentLimit,
            synthesizeAll: body.synthesizeAll,
            overwriteAudio: body.overwriteAudio,
            chunkSize: body.chunkSize,
            autoApproveWorkDict: body.autoApproveWorkDict,
            useCastLibrary: body.useCastLibrary,
            narratorLibraryCastId: body.narratorLibraryCastId,
            libraryCastMode: body.libraryCastMode,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 台本セグメント音声合成ジョブ起動API（範囲指定・単体指定・残り全件 / 実行中はFIFOキューへ追加）
  app.post("/api/works/:workKey/episodes/:epId/synthesize", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, epId } = c.req.param();
    try {
      const body = SynthesizeBodySchema.parse(await c.req.json().catch(() => ({})));
      let epLabel = epId;
      try {
        const work = await store.loadWork(workKey);
        const ep = work.episodes.find((e) => e.episodeId === epId);
        if (ep?.title) epLabel = `${epId} ${ep.title}`;
      } catch {
        // ignore
      }
      const rangeSuffix =
        body.segmentIds && body.segmentIds.length > 0
          ? ` (${body.segmentIds.length}件指定)`
          : body.fromId != null || body.toId != null
            ? ` (#${body.fromId ?? 1}〜#${body.toId ?? "末尾"})`
            : body.overwrite
              ? " (全件再合成)"
              : " (未生成すべて)";
      const isFullUnready =
        !body.segmentIds && body.fromId == null && body.toId == null && !body.overwrite;

      const { job, queued, queuePosition, queue } = jobs.startJob(
        {
          kind: "synthesize",
          workKey,
          episodeId: epId,
          initialPhase: "synthesize",
          initialMessage: `音声合成を開始します (${epLabel})`,
          label: `音声合成: ${epLabel}${rangeSuffix}`,
          allowQueue: true,
          dedupeKey: isFullUnready ? `synthesize:${workKey}:${epId}:all_unready` : undefined,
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
      return c.json(
        {
          status: queued ? "queued" : "started",
          queued,
          queuePosition,
          job,
          queue,
        },
        202,
      );
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // エピソード（＝1シーン）単位の話者デフォルト設定更新API
  app.put("/api/works/:workKey/episodes/:epId/cast", async (c) => {
    const { workKey, epId } = c.req.param();
    try {
      const body = PutEpisodeCastBodySchema.parse(await c.req.json());
      const speakers = await store.loadSpeakers(workKey);
      const speakerMap = new Map(speakers.map((s) => [s.id, s]));

      for (const entry of body.speakers) {
        const sp = speakerMap.get(entry.speakerId);
        if (!sp) {
          return c.json({ error: `未登録の speakerId: "${entry.speakerId}"` }, 400);
        }
        if (entry.variantId && !sp.variants?.some((v) => v.id === entry.variantId)) {
          return c.json(
            { error: `話者 "${entry.speakerId}" に未登録の variantId: "${entry.variantId}"` },
            400,
          );
        }
      }

      const prevCast = await store.loadEpisodeCast(workKey, epId);
      const nextCast = await store.saveEpisodeCast(workKey, epId, {
        episodeId: epId,
        speakers: body.speakers.map((s) => ({
          speakerId: s.speakerId,
          variantId: s.variantId?.trim() || undefined,
          defaultDirection: normalizeSpeechDirection(s.defaultDirection),
          note: s.note?.trim() || undefined,
        })),
        updatedAt: new Date().toISOString(),
      });

      // 実効合成署名が変わったセグメントの audioUrl を無効化
      let invalidatedCount = 0;
      try {
        const segments = await store.loadScript(workKey, epId);
        let changed = false;
        for (const seg of segments) {
          if (!seg.audioUrl) continue;
          try {
            const prevSig =
              seg.synthesizedSig ??
              resolveEffectiveSpeechForSynthesis({
                segment: seg,
                speakers,
                episodeCast: prevCast,
              }).synthesizedSig;
            const nextSig = resolveEffectiveSpeechForSynthesis({
              segment: seg,
              speakers,
              episodeCast: nextCast,
            }).synthesizedSig;
            if (prevSig !== nextSig) {
              seg.audioUrl = undefined;
              seg.synthesizedSig = undefined;
              changed = true;
              invalidatedCount++;
            }
          } catch {
            // ignore
          }
        }
        if (changed) {
          await store.saveScript(workKey, epId, segments, true);
        }
      } catch {
        // script.json 未作成時は無視
      }

      return c.json({ status: "updated", episodeCast: nextCast, invalidatedCount });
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
      const speakers = await store.loadSpeakers(workKey);
      const episodeCast = await store.loadEpisodeCast(workKey, epId);
      const segments = await store.loadScript(workKey, epId);
      const target = segments.find((s) => s.id === segId);
      if (!target) {
        return c.json({ error: `Segment #${segId} not found` }, 404);
      }

      const nextSpeakerId = body.speakerId ?? target.speakerId;
      const nextSpeaker = speakers.find((s) => s.id === nextSpeakerId);
      if (!nextSpeaker) {
        return c.json({ error: `未登録の speakerId: "${nextSpeakerId}"` }, 400);
      }

      let prevSig: string | undefined;
      try {
        prevSig =
          target.synthesizedSig ??
          resolveEffectiveSpeechForSynthesis({
            segment: target,
            speakers,
            episodeCast,
          }).synthesizedSig;
      } catch {
        prevSig = undefined;
      }

      if (body.speakerId !== undefined) {
        if (body.speakerId !== target.speakerId && body.variantId === undefined) {
          // 話者変更時は旧話者に紐づく variantId を自動クリア
          target.variantId = undefined;
        }
        target.speakerId = body.speakerId;
      }
      if (body.variantId !== undefined) {
        const cleanVid = body.variantId?.trim() || undefined;
        if (cleanVid && !nextSpeaker.variants?.some((v) => v.id === cleanVid)) {
          return c.json(
            { error: `話者 "${nextSpeaker.id}" に未登録の variantId: "${cleanVid}"` },
            400,
          );
        }
        target.variantId = cleanVid;
      }
      if (body.type !== undefined) target.type = body.type;
      if (body.ttsText !== undefined) target.ttsText = body.ttsText.trim();
      if (body.direction !== undefined) {
        target.direction = normalizeSpeechDirection(body.direction);
      }
      if (body.customInstructions !== undefined) {
        target.customInstructions = body.customInstructions?.trim() || undefined;
      } else if (body.instructions !== undefined) {
        target.customInstructions = body.instructions.trim() || undefined;
      }
      if (body.pauseAfterMs !== undefined) target.pauseAfterMs = body.pauseAfterMs;

      const nextSig = resolveEffectiveSpeechForSynthesis({
        segment: target,
        speakers,
        episodeCast,
      }).synthesizedSig;

      if (prevSig !== nextSig || body.resynthesize) {
        target.audioUrl = undefined;
        target.synthesizedSig = undefined;
      }

      await store.saveScript(workKey, epId, segments, true);

      let startedJob = null;
      let queued = false;
      let queuePosition = 0;
      let queue = jobs?.getQueue() ?? [];
      if (body.resynthesize && pipeline && jobs) {
        const res = jobs.startJob(
          {
            kind: `synthesize:seg_${segId}`,
            workKey,
            episodeId: epId,
            initialPhase: "synthesize",
            initialMessage: `セグメント #${segId} を再合成中`,
            label: `単体再合成: ${epId} #${segId}`,
            allowQueue: true,
            dedupeKey: `synthesize:${workKey}:${epId}:seg_${segId}`,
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
        startedJob = res.job;
        queued = res.queued;
        queuePosition = res.queuePosition;
        queue = res.queue;
      }

      return c.json({
        status: "updated",
        segment: target,
        job: startedJob,
        queued,
        queuePosition,
        queue,
      });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャスト基本情報・エイリアス軽量編集API（声モデル再生成なし）
  app.patch("/api/works/:workKey/speakers/:speakerId", async (c) => {
    const { workKey, speakerId } = c.req.param();
    try {
      const body = PatchSpeakerBodySchema.parse(await c.req.json());
      const updated = await store.updateSpeakerMetadata(workKey, speakerId, {
        name: body.name,
        aliases: body.aliases,
        attributes: body.attributes,
        defaultInstructions: body.defaultInstructions,
        keepOldNameAsAlias: body.keepOldNameAsAlias,
      });
      return c.json({ status: "updated", speaker: updated });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャスト多面性(persona)／発展形(evolution)バリアント追加・更新API
  app.post("/api/works/:workKey/speakers/:speakerId/variants", async (c) => {
    const { workKey, speakerId } = c.req.param();
    try {
      const body = UpsertVariantBodySchema.parse(await c.req.json());
      const normalizedDir = normalizeSpeechDirection(body.defaultDirection);

      if (body.kind === "evolution" && body.voiceCaption?.trim()) {
        if (!pipeline || !jobs) {
          return c.json({ error: "Preprocess pipeline is not configured" }, 503);
        }
        const { job } = jobs.startJob(
          {
            kind: `variant_voice:${speakerId}:${body.variantId}`,
            workKey,
            episodeId: body.episodeId,
            initialPhase: "speaker_regenerate",
            initialMessage: `発展形バリアント声モデル生成中 (${speakerId}:${body.variantId})`,
          },
          async ({ signal, report }) => {
            const updatedSpeaker = await pipeline.upsertSpeakerVariantWithVoice({
              workKey,
              speakerId,
              variantId: body.variantId,
              label: body.label,
              kind: "evolution",
              aliases: body.aliases,
              attributes: body.attributes,
              defaultDirection: normalizedDir,
              voiceCaption: body.voiceCaption,
              defaultInstructions: body.defaultInstructions,
              sampleText: body.sampleText,
              signal,
              onProgress: report,
            });
            const savedVar = updatedSpeaker.variants?.find((v) => v.id === body.variantId);
            if (body.resynthesizeSegments && savedVar?.voiceFile) {
              await pipeline.resynthesizeAffectedByVoiceFile({
                workKey,
                voiceFile: savedVar.voiceFile,
                preferredEpisodeId: body.episodeId,
                signal,
                onProgress: report,
              });
            }
            return updatedSpeaker;
          },
        );
        return c.json({ status: "started", job }, 202);
      }

      const speaker = await store.upsertSpeakerVariant(workKey, speakerId, {
        id: body.variantId,
        label: body.label,
        kind: body.kind,
        aliases: body.aliases,
        attributes: body.attributes,
        defaultDirection: normalizedDir,
        updatedAt: new Date().toISOString(),
      });
      return c.json({ status: "updated", speaker });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストバリアント削除API
  app.delete("/api/works/:workKey/speakers/:speakerId/variants/:variantId", async (c) => {
    const { workKey, speakerId, variantId } = c.req.param();
    try {
      const speaker = await store.deleteSpeakerVariant(workKey, speakerId, variantId);
      return c.json({ status: "deleted", speaker });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 重複話者の統合（マージ）API
  app.post("/api/works/:workKey/speakers/:speakerId/merge", async (c) => {
    const { workKey, speakerId } = c.req.param();
    try {
      const body = MergeSpeakerBodySchema.parse(await c.req.json());
      const res = await store.mergeSpeakers({
        workKey,
        sourceSpeakerId: speakerId,
        targetSpeakerId: body.targetSpeakerId,
      });
      return c.json({ status: "merged", ...res });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 話者の手動新規作成（削除後の作り直し・キャストライブラリからの即時登録含む）API
  app.post("/api/works/:workKey/speakers", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey } = c.req.param();
    try {
      const body = CreateSpeakerBodySchema.parse(await c.req.json());

      // キャストライブラリから新規話者を即時登録する場合（TTS再生成不要）
      if (body.libraryCastId) {
        const speaker = await pipeline.createSpeakerFromCastLibrary({
          workKey,
          speakerId: body.speakerId,
          name: body.name,
          aliases: body.aliases,
          attributes: body.attributes,
          castId: body.libraryCastId,
          mode: body.libraryLinkMode,
        });
        return c.json({ status: "created", speakerId: speaker.id, speaker });
      }

      const voiceCaption = body.voiceCaption?.trim();
      if (!voiceCaption) {
        return c.json(
          { error: "voiceCaption または libraryCastId のいずれかを指定してください。" },
          400,
        );
      }

      const existing = await store.loadSpeakers(workKey);
      const usedIds = new Set(existing.map((s) => s.id));

      let speakerId = body.speakerId?.trim().toLowerCase();
      if (!speakerId) {
        let idx = existing.length + 1;
        do {
          speakerId = `char_${idx++}`;
        } while (usedIds.has(speakerId));
      } else if (usedIds.has(speakerId)) {
        return c.json(
          { error: `speakerId "${speakerId}" は既に登録されています。別のIDを指定するか既存を削除してください。` },
          409,
        );
      }

      const designed = {
        speakerId,
        name: body.name.trim(),
        aliases: body.aliases?.map((a) => a.trim()).filter(Boolean),
        attributes: body.attributes.trim(),
        voiceCaption,
        defaultInstructions:
          body.defaultInstructions?.trim() || "自然な抑揚と明瞭な発音で落ち着いて話す。",
        sampleText:
          body.sampleText?.trim() || `こんにちは、${body.name.trim()}です。よろしくお願いします。`,
      };

      const { job } = jobs.startJob(
        {
          kind: `speaker_create:${speakerId}`,
          workKey,
          initialPhase: "cast",
          initialMessage: `新規話者の声モデルを作成中: ${designed.name} (${speakerId})`,
        },
        async ({ signal, report }) => {
          await llm?.unloadModel();
          const created = await pipeline.materializeSpeakers({
            workKey,
            designed: [designed],
            signal,
            onProgress: report,
          });
          return created[0];
        },
      );
      return c.json({ status: "started", speakerId, job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 既存話者（または発展形バリアント）へキャストライブラリを適用（link / copy）API
  app.post("/api/works/:workKey/speakers/:speakerId/apply-cast-library", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, speakerId } = c.req.param();
    try {
      const body = ApplyCastLibraryBodySchema.parse(await c.req.json());
      const applied = await pipeline.applyCastLibraryToSpeaker({
        workKey,
        speakerId,
        variantId: body.variantId,
        castId: body.castId,
        mode: body.mode,
      });

      let startedJob = null;
      if (body.resynthesizeSegments && applied.appliedVoiceFile && jobs) {
        const targetLabel = body.variantId
          ? `${applied.speaker.name} (${body.variantId})`
          : applied.speaker.name;
        const { job } = jobs.startJob(
          {
            kind: body.variantId
              ? `variant_resynth:${speakerId}:${body.variantId}`
              : `speaker_resynth:${speakerId}`,
            workKey,
            episodeId: body.episodeId,
            initialPhase: "synthesize",
            initialMessage: `${targetLabel} へキャストライブラリ適用に伴い発言フレーズを再合成中...`,
          },
          ({ signal, report }) =>
            pipeline.resynthesizeAffectedByVoiceFile({
              workKey,
              voiceFile: applied.appliedVoiceFile,
              onlySpeakerId: speakerId,
              onlyVariantId: body.variantId,
              preferredEpisodeId: body.episodeId,
              signal,
              onProgress: report,
            }),
        );
        startedJob = job;
      }

      return c.json({ status: "applied", speaker: applied.speaker, job: startedJob });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリへのリンク参照を解除して作品ローカルへ独立コピーするAPI
  app.post("/api/works/:workKey/speakers/:speakerId/detach-cast-library", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, speakerId } = c.req.param();
    try {
      const body = DetachCastLibraryBodySchema.parse(await c.req.json().catch(() => ({})));
      const speaker = await pipeline.detachSpeakerFromCastLibrary({
        workKey,
        speakerId,
        variantId: body.variantId,
      });
      return c.json({ status: "detached", speaker });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 話者の削除API（声ファイル削除＋既存台本の参照先付け替え）
  app.delete("/api/works/:workKey/speakers/:speakerId", async (c) => {
    const { workKey, speakerId } = c.req.param();
    try {
      const queryFallback = c.req.query("fallbackSpeakerId");
      const rawBody = await c.req.json().catch(() => ({}));
      const parsed = DeleteSpeakerBodySchema.parse(rawBody);
      const fallbackSpeakerId = parsed.fallbackSpeakerId ?? queryFallback ?? undefined;

      const res = await store.deleteSpeaker({
        workKey,
        speakerId,
        fallbackSpeakerId,
      });
      return c.json({ status: "deleted", ...res });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 既存話者同士の別名リンク設定／解除API（非破壊・解除可）
  app.put("/api/works/:workKey/speakers/:speakerId/alias-link", async (c) => {
    const { workKey, speakerId } = c.req.param();
    try {
      const body = LinkSpeakerAliasBodySchema.parse(await c.req.json());
      const res = await store.linkSpeakerAlias({
        workKey,
        speakerId,
        targetSpeakerId: body.targetSpeakerId,
      });
      return c.json({ status: "updated", ...res });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 声質複数候補生成（シードガチャ・聴き比べ）ジョブ起動API
  app.post("/api/works/:workKey/voice-candidates", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey } = c.req.param();
    try {
      const body = GenerateVoiceCandidatesBodySchema.parse(await c.req.json());
      const batchId = `vb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const { job } = jobs.startJob(
        {
          kind: `voice_candidates:${batchId}`,
          workKey,
          initialPhase: "speaker_regenerate",
          initialMessage: `声候補を ${body.count} 件生成中...`,
        },
        ({ signal, report }) =>
          pipeline.generateVoiceCandidates({
            workKey,
            batchId,
            speakerId: body.speakerId,
            variantId: body.variantId,
            voiceCaption: body.voiceCaption,
            defaultInstructions: body.defaultInstructions,
            sampleText: body.sampleText,
            count: body.count,
            seeds: body.seeds,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", batchId, job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 生成済み（または生成中）の声候補一覧取得API
  app.get("/api/works/:workKey/voice-candidates/:batchId", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, batchId } = c.req.param();
    try {
      const batch = await pipeline.loadVoiceCandidateBatch(workKey, batchId);
      if (!batch) {
        return c.json({ error: "Candidate batch not found" }, 404);
      }
      return c.json({ batch });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 聴き比べ候補の1つを採用して .voice.gguf 化＆話者更新/作成API（既存話者更新時は発言フレーズを自動再合成）
  app.post("/api/works/:workKey/voice-candidates/:batchId/adopt", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { workKey, batchId } = c.req.param();
    try {
      const body = AdoptVoiceCandidateBodySchema.parse(await c.req.json());
      const speaker = await pipeline.adoptVoiceCandidate({
        workKey,
        batchId,
        candidateId: body.candidateId,
        createNew: body.createNew,
        speakerId: body.speakerId,
        variantId: body.variantId,
        name: body.name,
        aliases: body.aliases,
        attributes: body.attributes,
        voiceCaption: body.voiceCaption,
        defaultInstructions: body.defaultInstructions,
      });

      const targetVariant = body.variantId
        ? speaker.variants?.find((v) => v.id === body.variantId)
        : undefined;
      const targetVoiceFile = targetVariant?.voiceFile ?? speaker.voiceFile;
      const targetLabel = targetVariant
        ? `${speaker.name}（${targetVariant.label}）`
        : speaker.name;

      let startedJob = null;
      if (!body.createNew && body.resynthesizeSegments && targetVoiceFile && jobs) {
        const { job } = jobs.startJob(
          {
            kind: targetVariant
              ? `variant_resynth:${speaker.id}:${targetVariant.id}`
              : `speaker_resynth:${speaker.id}`,
            workKey,
            episodeId: body.episodeId,
            initialPhase: "synthesize",
            initialMessage: `${targetLabel} の声質変更に伴い発言フレーズを再合成中...`,
          },
          ({ signal, report }) =>
            pipeline.resynthesizeAffectedByVoiceFile({
              workKey,
              voiceFile: targetVoiceFile,
              preferredEpisodeId: body.episodeId,
              signal,
              onProgress: report,
            }),
        );
        startedJob = job;
      }

      return c.json({ status: "adopted", speaker, job: startedJob });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャスト声質編集＆再生成API（再生成後、対象話者の生成済みフレーズを自動再合成）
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
          episodeId: body.episodeId,
          initialPhase: "speaker_regenerate",
          initialMessage: `話者 ${speakerId} の声モデルを再生成中`,
        },
        async ({ signal, report }) => {
          const updated = await pipeline.regenerateSpeaker({
            workKey,
            speakerId,
            name: body.name,
            attributes: body.attributes,
            voiceCaption: body.voiceCaption,
            defaultInstructions: body.defaultInstructions,
            sampleText: body.sampleText,
            signal,
            onProgress: report,
          });
          if (body.resynthesizeSegments) {
            await pipeline.resynthesizeAffectedByVoiceFile({
              workKey,
              voiceFile: updated.voiceFile,
              preferredEpisodeId: body.episodeId,
              signal,
              onProgress: report,
            });
          }
          return updated;
        },
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // ========== キャストライブラリ API ==========

  // キャストライブラリ一覧と作品別利用状況取得API
  app.get("/api/cast-library", async (c) => {
    try {
      const [entries, usage] = await Promise.all([
        store.loadCastLibrary(),
        store.listCastLibraryUsage(),
      ]);
      return c.json({ entries, usage });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 既存作品の話者（または発展形バリアント）をキャストライブラリへ明示的に保存API
  app.post("/api/cast-library/from-speaker", async (c) => {
    try {
      const body = SaveSpeakerToCastLibraryBodySchema.parse(await c.req.json());
      const entry = await store.saveSpeakerToCastLibrary({
        workKey: body.workKey,
        speakerId: body.speakerId,
        variantId: body.variantId,
        castId: body.castId,
        name: body.name,
        tags: body.tags,
        description: body.description,
        overwrite: body.overwrite,
      });
      return c.json({ status: "saved", entry });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリへ単体で新規キャストを声モデル生成して登録API
  app.post("/api/cast-library", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    try {
      const body = CreateCastLibraryBodySchema.parse(await c.req.json());
      const { job } = jobs.startJob(
        {
          kind: `cast_library_create:${body.castId ?? "new"}`,
          initialPhase: "speaker_regenerate",
          initialMessage: `キャストライブラリを新規生成中: ${body.name}`,
        },
        ({ signal, report }) =>
          pipeline.createCastLibraryEntryWithVoice({
            castId: body.castId,
            name: body.name,
            tags: body.tags,
            description: body.description,
            voiceCaption: body.voiceCaption,
            defaultInstructions: body.defaultInstructions,
            sampleText: body.sampleText,
            seed: body.seed,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリ用：親キャストから演じ分け派生キャストを1発生成して別ID登録API（方法A）
  app.post("/api/cast-library/:parentCastId/derive", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { parentCastId } = c.req.param();
    try {
      const body = DeriveCastLibraryBodySchema.parse(await c.req.json());
      const { job } = jobs.startJob(
        {
          kind: `cast_library_derive:${parentCastId}`,
          initialPhase: "speaker_regenerate",
          initialMessage: `親キャスト "${parentCastId}" から演じ分け派生「${body.name}」を生成中`,
        },
        ({ signal, report }) =>
          pipeline.createDerivedCastLibraryEntry({
            parentCastId,
            castId: body.castId,
            name: body.name,
            tags: body.tags,
            description: body.description,
            actingInstructions: body.actingInstructions,
            sampleText: body.sampleText,
            seed: body.seed,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリ用：声候補の複数生成（聴き比べ／親キャストからの演じ分け候補生成にも対応）API
  app.post("/api/cast-library/voice-candidates", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    try {
      const body = GenerateCastLibraryCandidatesBodySchema.parse(await c.req.json());
      let baseVoiceGgufPath: string | undefined;
      let resolvedVoiceCaption = body.voiceCaption?.trim() || "";
      let resolvedInstructions =
        body.actingInstructions?.trim() || body.defaultInstructions?.trim() || undefined;

      if (body.parentCastId) {
        const parent = await store.getCastLibraryEntry(body.parentCastId);
        if (!parent) {
          return c.json(
            { error: `親キャスト "${body.parentCastId}" が見つかりません。` },
            404,
          );
        }
        baseVoiceGgufPath = parent.voiceFile;
        if (!resolvedVoiceCaption) resolvedVoiceCaption = parent.voiceCaption;
        if (!resolvedInstructions) {
          return c.json(
            { error: "演じ分け派生候補の生成には演じ分け指示 (actingInstructions) が必要です。" },
            400,
          );
        }
      } else if (!resolvedVoiceCaption) {
        return c.json(
          { error: "voiceCaption または parentCastId を指定してください。" },
          400,
        );
      }

      const batchId = `vb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const { job } = jobs.startJob(
        {
          kind: `cast_library_candidates:${batchId}`,
          initialPhase: "speaker_regenerate",
          initialMessage: body.parentCastId
            ? `親キャスト "${body.parentCastId}" の演じ分け候補を ${body.count} 件生成中...`
            : `キャストライブラリ声候補を ${body.count} 件生成中...`,
        },
        ({ signal, report }) =>
          pipeline.generateVoiceCandidates({
            workKey: "_cast_library",
            batchId,
            speakerId: body.castId,
            baseCastId: body.parentCastId,
            baseVoiceGgufPath,
            voiceCaption: resolvedVoiceCaption,
            defaultInstructions: resolvedInstructions,
            sampleText: body.sampleText,
            count: body.count,
            seeds: body.seeds,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", batchId, job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリ用：声候補一覧取得API
  app.get("/api/cast-library/voice-candidates/:batchId", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { batchId } = c.req.param();
    try {
      const batch = await pipeline.loadVoiceCandidateBatch("_cast_library", batchId);
      if (!batch) {
        return c.json({ error: "Candidate batch not found" }, 404);
      }
      return c.json({ batch });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリ用：聴き比べ候補の採用API
  app.post("/api/cast-library/voice-candidates/:batchId/adopt", async (c) => {
    if (!pipeline) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { batchId } = c.req.param();
    try {
      const body = AdoptCastLibraryCandidateBodySchema.parse(await c.req.json());
      const entry = await pipeline.adoptCastLibraryCandidate({
        batchId,
        candidateId: body.candidateId,
        createNew: body.createNew,
        castId: body.castId,
        parentCastId: body.parentCastId,
        actingInstructions: body.actingInstructions,
        name: body.name,
        tags: body.tags,
        description: body.description,
        voiceCaption: body.voiceCaption,
        defaultInstructions: body.defaultInstructions,
      });
      return c.json({ status: "adopted", entry });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリの単一JSONバンドル (.cast.json) エクスポートAPI
  app.get("/api/cast-library/export", async (c) => {
    try {
      const rawIds = c.req.query("ids");
      const castIds = rawIds
        ? rawIds
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const bundle = await store.exportCastLibraryBundle(castIds);
      const fileName =
        castIds && castIds.length === 1
          ? `${castIds[0]}.cast.json`
          : `cast-library-${new Date().toISOString().slice(0, 10)}.cast.json`;
      return new Response(JSON.stringify(bundle, null, 2), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${fileName}"`,
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリの単一JSONバンドル (.cast.json) インポートAPI
  app.post("/api/cast-library/import", async (c) => {
    try {
      const raw = await c.req.json();
      let bundle: unknown = raw;
      let conflictMode: "rename" | "overwrite" | "skip" = "rename";
      if (raw && typeof raw === "object" && "bundle" in raw) {
        const parsed = ImportCastLibraryBodySchema.parse(raw);
        bundle = parsed.bundle;
        conflictMode = parsed.conflictMode;
      } else {
        const qMode = c.req.query("conflictMode");
        if (qMode === "overwrite" || qMode === "skip" || qMode === "rename") {
          conflictMode = qMode;
        }
      }
      const res = await store.importCastLibraryBundle(bundle, { conflictMode });
      return c.json({ status: "imported", ...res });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリのメタデータ更新API
  app.patch("/api/cast-library/:castId", async (c) => {
    const { castId } = c.req.param();
    try {
      const body = PatchCastLibraryBodySchema.parse(await c.req.json());
      const entry = await store.updateCastLibraryMetadata(castId, body);
      return c.json({ status: "updated", entry });
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリの声モデル再生成API（リンク中作品の既存音声は強制一括再合成しない）
  app.post("/api/cast-library/:castId/regenerate", async (c) => {
    if (!pipeline || !jobs) {
      return c.json({ error: "Preprocess pipeline is not configured" }, 503);
    }
    const { castId } = c.req.param();
    try {
      const body = RegenerateCastLibraryBodySchema.parse(await c.req.json().catch(() => ({})));
      const { job } = jobs.startJob(
        {
          kind: `cast_library_regenerate:${castId}`,
          initialPhase: "speaker_regenerate",
          initialMessage: `キャストライブラリ "${castId}" の声モデルを再生成中`,
        },
        ({ signal, report }) =>
          pipeline.regenerateCastLibraryEntry({
            castId,
            name: body.name,
            tags: body.tags,
            description: body.description,
            voiceCaption: body.voiceCaption,
            defaultInstructions: body.defaultInstructions,
            sampleText: body.sampleText,
            seed: body.seed,
            signal,
            onProgress: report,
          }),
      );
      return c.json({ status: "started", job }, 202);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // キャストライブラリの安全削除API（リンク中作品へ自動コピーして独立化してから削除）
  app.delete("/api/cast-library/:castId", async (c) => {
    const { castId } = c.req.param();
    try {
      const res = await store.deleteCastLibraryEntry(castId);
      if (!res.deleted) {
        return c.json({ error: `キャストライブラリ "${castId}" が見つかりません。` }, 404);
      }
      return c.json({ status: "deleted", ...res });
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
              label: `辞書反映再合成: ${body.episodeId} (${affectedSegmentIds.length}件)`,
              allowQueue: true,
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
              label: `辞書承認再合成: ${body.episodeId} (${affectedSegmentIds.length}件)`,
              allowQueue: true,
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

  // 複数エピソード連結＆形式変換エクスポートAPI
  app.post("/api/works/:workKey/export", async (c) => {
    const { workKey } = c.req.param();
    try {
      const body = MultiEpisodeExportBodySchema.parse(await c.req.json());
      const exported = await exportEpisodesAudio({
        store,
        workKey,
        episodeIds: body.episodeIds,
        format: body.format as AudioExportFormat,
        mode: body.mode,
        episodePauseMs: body.episodePauseMs,
      });
      return c.json(exported);
    } catch (err) {
      return c.json({ error: errorMessageFor(err) }, errorStatusFor(err));
    }
  });

  // 作品単位の複数話連結エクスポート済みファイルダウンロードAPI
  app.get("/api/works/:workKey/exports/:fileName", async (c) => {
    const { workKey, fileName } = c.req.param();
    if (!/^[a-zA-Z0-9._-]+$/.test(fileName)) {
      return c.json({ error: "Invalid fileName" }, 400);
    }
    try {
      const exportDir = path.resolve(store.getWorkDir(workKey), "exports");
      const absPath = path.resolve(exportDir, fileName);
      if (!absPath.startsWith(`${exportDir}${path.sep}`)) {
        return c.text("Forbidden", 403);
      }
      const buf = await fs.readFile(absPath);
      const mime = mimeTypeForAudioExt(path.extname(fileName));
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Content-Disposition": `attachment; filename="${fileName}"`,
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return c.text("Not Found", 404);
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
