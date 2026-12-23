import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { finalizeSegmentAudioAsOpus } from "../audio/export.js";
import { resolveEffectiveSpeechForSynthesis } from "../direction/resolver.js";
import type { LocalLlmClient } from "../llm/client.js";
import type { FetchMoreEpisodesResult, PluginRegistry } from "../plugins/base.js";
import { applyReadingDict } from "../reading_dict.js";
import type { WorkStore } from "../store.js";
import type { IrodoriClient } from "../tts/irodori.js";
import type {
  AnnotationMode,
  EpisodeFetchStatus,
  JobPhase,
  NormalizedWork,
  ReadingDictSuggestion,
  ScriptSegment,
  SpeakerProfile,
  SpeakerVariant,
  SpeakerVariantKind,
  SpeechDirection,
} from "../types.js";
import {
  designCastWithLocalLlm,
  type DesignedSpeaker,
  type DesignedVariant,
} from "./cast_designer.js";
import {
  convertDraftSegmentsReadings,
  type ConvertedDraftSegment,
  type ReadingCandidate,
} from "./reading_converter.js";
import {
  annotateDraftSegmentsWithLocalLlm,
  mergeAnnotationsIntoConvertedSegments,
  type SparseAnnotationInput,
} from "./script_annotator.js";
import { splitEpisodeIntoDraftSegments } from "./splitter.js";

export type ProgressReporter = (update: {
  phase: JobPhase;
  message: string;
  completed?: number;
  total?: number;
}) => void;

export interface PreprocessModelOptions {
  model?: string;
  castModel?: string;
  scriptModel?: string;
}

export interface PrepareWorkflowParams extends PreprocessModelOptions {
  input?: string;
  sourceId?: string;
  workKey?: string;
  episodeId?: string;
  step?: "cast" | "script" | "synthesize" | "prepare";
  annotationMode?: AnnotationMode;
  initialSegmentLimit?: number;
  synthesizeAll?: boolean;
  overwriteAudio?: boolean;
  chunkSize?: number;
  autoApproveWorkDict?: boolean;
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
}

export function resolveDefaultAnnotationMode(override?: AnnotationMode): AnnotationMode {
  if (override === "speaker_only" || override === "expressive") return override;
  const envVal = process.env.LOCAL_LLM_ANNOTATION_MODE?.trim().toLowerCase();
  if (envVal === "expressive") return "expressive";
  return "speaker_only";
}

export interface PrepareWorkflowResult {
  workKey: string;
  episodeId: string;
  title: string;
  author: string;
  speakers: SpeakerProfile[];
  newSpeakersCount: number;
  totalSegments: number;
  generatedAudioCount: number;
  readyAudioCount: number;
  readingSuggestions: ReadingDictSuggestion[];
  warnings: string[];
  modelsUsed: {
    cast?: string;
    script?: string;
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("処理がキャンセルされました");
  }
}

export interface VoiceCandidateItem {
  id: string;
  seed: number;
  audioUrl: string;
  filePath: string;
}

export interface VoiceCandidateBatch {
  batchId: string;
  workKey: string;
  speakerId?: string;
  variantId?: string;
  voiceCaption: string;
  defaultInstructions: string;
  sampleText: string;
  candidates: VoiceCandidateItem[];
  createdAt: string;
}

export class EpisodeFetchBusyError extends Error {
  constructor(public readonly activeStatus: EpisodeFetchStatus) {
    super(
      `この作品（${activeStatus.workKey}）は現在続きをダウンロード中です: ${activeStatus.message}`,
    );
    this.name = "EpisodeFetchBusyError";
  }
}

export class NovelPreprocessPipeline {
  private activeEpisodeFetches = new Map<
    string,
    {
      controller: AbortController;
      status: EpisodeFetchStatus;
      promise: Promise<FetchMoreEpisodesResult>;
    }
  >();

  constructor(
    private readonly deps: {
      plugins: PluginRegistry;
      store: WorkStore;
      tts: IrodoriClient;
      llm: LocalLlmClient;
    },
  ) {}

  async fetchWork(input: string, sourceId?: string): Promise<NormalizedWork> {
    const plugin = this.deps.plugins.resolve(input, sourceId);
    const work = await plugin.fetchWork(input);
    await this.deps.store.saveWork(work);
    return work;
  }

  canFetchMoreEpisodes(work: NormalizedWork): boolean {
    const plugin = this.deps.plugins.get(work.sourceId);
    return Boolean(plugin?.canFetchMore?.(work) && plugin.fetchMoreEpisodes);
  }

  getActiveEpisodeFetch(workKey: string): EpisodeFetchStatus | null {
    const active = this.activeEpisodeFetches.get(workKey);
    return active ? { ...active.status } : null;
  }

  cancelEpisodeFetch(workKey: string): {
    cancelled: boolean;
    status: EpisodeFetchStatus | null;
  } {
    const active = this.activeEpisodeFetches.get(workKey);
    if (!active) {
      return { cancelled: false, status: null };
    }
    active.controller.abort(new Error("続きのダウンロードが中止されました"));
    return { cancelled: true, status: { ...active.status } };
  }

  cancelAllEpisodeFetches(): void {
    for (const active of this.activeEpisodeFetches.values()) {
      active.controller.abort(new Error("サーバ停止によりダウンロードを中止しました"));
    }
  }

  /**
   * LLM前処理・音声合成ジョブ（JobManager）とは独立して、指定作品の続きエピソードを並行ダウンロードする。
   * 同一作品に対する二重ダウンロードのみ排他制御する。
   */
  async startFetchMoreEpisodes(params: {
    workKey: string;
    count?: number;
  }): Promise<{
    status: EpisodeFetchStatus;
    promise: Promise<FetchMoreEpisodesResult>;
  }> {
    const existing = this.activeEpisodeFetches.get(params.workKey);
    if (existing) {
      throw new EpisodeFetchBusyError(existing.status);
    }

    const work = await this.deps.store.loadWork(params.workKey);
    const plugin = this.deps.plugins.get(work.sourceId);
    if (!plugin?.fetchMoreEpisodes || !plugin.canFetchMore?.(work)) {
      throw new Error(
        `作品 "${work.title}" のソース (${work.sourceId}) は続きの追加取得に対応していません。`,
      );
    }

    const now = new Date().toISOString();
    const controller = new AbortController();
    const status: EpisodeFetchStatus = {
      workKey: work.workKey,
      running: true,
      phase: "fetching",
      completed: 0,
      total: params.count && params.count > 0 ? params.count : 1,
      addedCount: 0,
      totalEpisodes: work.episodes.length,
      totalRemoteEpisodes: work.totalRemoteEpisodes,
      message: "作品の目次を確認しています...",
      startedAt: now,
      updatedAt: now,
    };

    const emitStatus = () => {
      status.updatedAt = new Date().toISOString();
      this.deps.store.emitEvent({
        type: "episode_fetch_updated",
        status: { ...status },
      });
    };

    const promise = (async (): Promise<FetchMoreEpisodesResult> => {
      try {
        const res = await plugin.fetchMoreEpisodes!({
          work,
          count: params.count,
          signal: controller.signal,
          onProgress: (p) => {
            status.completed = p.completed;
            status.total = p.total;
            status.addedCount = p.addedCount;
            status.message = p.message;
            emitStatus();
          },
        });

        await this.deps.store.saveWork(res.updatedWork);

        status.running = false;
        status.addedCount = res.addedEpisodes.length;
        status.totalEpisodes = res.updatedWork.episodes.length;
        status.totalRemoteEpisodes = res.totalRemoteEpisodes;

        if (res.cancelled) {
          status.phase = "cancelled";
          status.message =
            res.addedEpisodes.length > 0
              ? `取得を中止しました（途中までの ${res.addedEpisodes.length} 話を追加保存済み・計 ${status.totalEpisodes}/${res.totalRemoteEpisodes} 話）`
              : "続きの取得を中止しました";
        } else {
          status.phase = "done";
          status.completed = status.total;
          status.message =
            res.addedEpisodes.length > 0
              ? `続きを ${res.addedEpisodes.length} 話追加しました（計 ${status.totalEpisodes} / ${res.totalRemoteEpisodes} 話）`
              : `未取得の新しいエピソードはありません（全 ${res.totalRemoteEpisodes} 話取得済み）`;
        }
        emitStatus();
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        status.running = false;
        status.phase = "error";
        status.error = msg;
        status.message = `取得エラー: ${msg}`;
        emitStatus();
        throw err;
      } finally {
        this.activeEpisodeFetches.delete(work.workKey);
      }
    })();

    this.activeEpisodeFetches.set(work.workKey, { controller, status, promise });
    emitStatus();

    return { status: { ...status }, promise };
  }

  /**
   * エピソード本文を決定論的にセグメント分割し、単位正規化・カスタム辞書・ルビ・MeCab+UniDic でよみがな変換する。
   * LLM を一切使わず数十ミリ秒でドラフトセグメントと読み候補一覧を返す。
   */
  async prepareEpisodeDraft(params: {
    workKey: string;
    episodeId?: string;
    persistSuggestions?: boolean;
  }): Promise<{
    work: NormalizedWork;
    episodeId: string;
    episodeTitle: string;
    segments: ConvertedDraftSegment[];
    suggestions: ReadingCandidate[];
    mecabAvailable: boolean;
    elapsedMs: number;
    customDictCount: number;
  }> {
    const work = await this.deps.store.loadWork(params.workKey);
    const episodeId = params.episodeId || work.episodes[0]?.episodeId || "ep_001";
    const episode = work.episodes.find((e) => e.episodeId === episodeId);
    if (!episode) {
      throw new Error(`Episode "${episodeId}" not found in work "${work.workKey}"`);
    }

    const drafts = splitEpisodeIntoDraftSegments(episode.plainText);
    const scopedDict = await this.deps.store.loadScopedReadingDicts({
      workKey: work.workKey,
      author: work.author,
    });

    const readingRes = await convertDraftSegmentsReadings({
      drafts,
      workRubies: work.rubyDict,
      customDict: scopedDict.merged,
    });

    if (params.persistSuggestions && readingRes.suggestions.length > 0) {
      await this.deps.store.upsertReadingSuggestions(
        work.workKey,
        readingRes.suggestions.map((s) => ({
          ...s,
          episodeId,
        })),
      );
    }

    return {
      work,
      episodeId,
      episodeTitle: episode.title,
      segments: readingRes.segments,
      suggestions: readingRes.suggestions,
      mecabAvailable: readingRes.mecabAvailable,
      elapsedMs: readingRes.elapsedMs,
      customDictCount: scopedDict.merged.length,
    };
  }

  /**
   * 決定論的よみがな変換済みのドラフトに対して、スパースな表現演出パッチのみを適用して台本を保存する。
   */
  async applyEpisodeAnnotations(params: {
    workKey: string;
    episodeId?: string;
    patches: SparseAnnotationInput[];
    allowNarrationSpeakerOverride?: boolean;
    autoApproveWorkDict?: boolean;
  }): Promise<{
    workKey: string;
    episodeId: string;
    segments: ScriptSegment[];
    warnings: string[];
    readingSuggestions: ReadingDictSuggestion[];
    mecabAvailable: boolean;
    conversionElapsedMs: number;
  }> {
    const draftRes = await this.prepareEpisodeDraft({
      workKey: params.workKey,
      episodeId: params.episodeId,
      persistSuggestions: false,
    });
    const { work, episodeId } = draftRes;

    const speakers = await this.deps.store.loadSpeakers(work.workKey);
    const episodeCast = await this.deps.store.loadEpisodeCast(work.workKey, episodeId);
    const prevSegments = await this.deps.store
      .loadScript(work.workKey, episodeId)
      .catch(() => []);

    const merged = mergeAnnotationsIntoConvertedSegments({
      convertedSegments: draftRes.segments,
      patches: params.patches,
      speakers,
      episodeCast,
      previousSegments: prevSegments,
      allowNarrationSpeakerOverride: params.allowNarrationSpeakerOverride,
    });

    if (draftRes.suggestions.length > 0) {
      if (params.autoApproveWorkDict) {
        const updatedWorkEntries = await this.deps.store.upsertReadingDict({
          scope: "work",
          workKey: work.workKey,
          entries: draftRes.suggestions.map((s) => ({
            surface: s.surface,
            reading: s.reading,
            note: s.note,
          })),
        });
        const newlyApproved = updatedWorkEntries.map((e) => ({
          ...e,
          scope: "work" as const,
        }));
        for (const seg of merged.segments) {
          const next = applyReadingDict(seg.ttsText, newlyApproved).text;
          if (next !== seg.ttsText) {
            seg.ttsText = next;
            seg.audioUrl = undefined;
          }
        }
      } else {
        await this.deps.store.upsertReadingSuggestions(
          work.workKey,
          draftRes.suggestions.map((s) => ({
            ...s,
            episodeId,
          })),
        );
      }
    }

    await this.deps.store.saveScript(work.workKey, episodeId, merged.segments);
    const readingSuggestions = await this.deps.store.loadReadingSuggestions(work.workKey);

    return {
      workKey: work.workKey,
      episodeId,
      segments: merged.segments,
      warnings: merged.warnings,
      readingSuggestions,
      mecabAvailable: draftRes.mecabAvailable,
      conversionElapsedMs: draftRes.elapsedMs,
    };
  }

  /**
   * 設計された新規話者配列に対して irodori-cpu でサンプル音声と .voice.gguf を生成し登録する。
   */
  async materializeSpeakers(params: {
    workKey: string;
    designed: DesignedSpeaker[];
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<SpeakerProfile[]> {
    const voiceDir = this.deps.store.getVoiceDir(params.workKey);
    const created: SpeakerProfile[] = [];

    for (let i = 0; i < params.designed.length; i++) {
      throwIfAborted(params.signal);
      const sp = params.designed[i];
      params.onProgress?.({
        phase: "cast",
        message: `声モデル生成中 (${i + 1}/${params.designed.length}): ${sp.name}`,
        completed: i,
        total: params.designed.length,
      });

      const sampleWavPath = path.join(voiceDir, `${sp.speakerId}_sample.wav`);
      const voiceGgufPath = path.join(voiceDir, `${sp.speakerId}.voice.gguf`);

      await this.deps.tts.createVoiceFromCaption({
        voiceCaption: sp.voiceCaption,
        defaultInstructions: sp.defaultInstructions,
        sampleText: sp.sampleText,
        sampleWavPath,
        voiceGgufPath,
      });

      const profile: SpeakerProfile = {
        id: sp.speakerId,
        name: sp.name,
        aliases: sp.aliases,
        attributes: sp.attributes,
        voiceCaption: sp.voiceCaption,
        defaultInstructions: sp.defaultInstructions,
        voiceFile: voiceGgufPath,
        sampleAudioUrl: `/media/${params.workKey}/voices/${sp.speakerId}_sample.wav`,
        updatedAt: new Date().toISOString(),
      };
      await this.deps.store.upsertSpeaker(params.workKey, profile);
      created.push(profile);
    }

    return created;
  }

  /**
   * 既存話者に多面性(persona)または発展形(evolution)バリアントを登録する。
   * evolution で voiceCaption が指定された場合は専用の .voice.gguf を生成する。
   */
  async upsertSpeakerVariantWithVoice(params: {
    workKey: string;
    speakerId: string;
    variantId: string;
    label: string;
    kind: SpeakerVariantKind;
    aliases?: string[];
    attributes: string;
    defaultDirection?: SpeechDirection;
    voiceCaption?: string;
    defaultInstructions?: string;
    sampleText?: string;
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<SpeakerProfile> {
    throwIfAborted(params.signal);
    const speakers = await this.deps.store.loadSpeakers(params.workKey);
    const base = speakers.find((s) => s.id === params.speakerId);
    if (!base) {
      throw new Error(`話者 "${params.speakerId}" が見つかりません。`);
    }

    let voiceFile: string | undefined;
    let sampleAudioUrl: string | undefined;
    const voiceCaption = params.voiceCaption?.trim() || undefined;

    if (params.kind === "evolution" && voiceCaption) {
      await this.deps.llm.unloadModel();
      throwIfAborted(params.signal);

      params.onProgress?.({
        phase: "speaker_regenerate",
        message: `発展形声モデル生成中: ${base.name}（${params.label}）`,
        completed: 0,
        total: 1,
      });

      const voiceDir = this.deps.store.getVoiceDir(params.workKey);
      const fileBase = `${params.speakerId}__${params.variantId}`;
      const sampleWavPath = path.join(voiceDir, `${fileBase}_sample.wav`);
      const voiceGgufPath = path.join(voiceDir, `${fileBase}.voice.gguf`);

      await this.deps.tts.createVoiceFromCaption({
        voiceCaption,
        defaultInstructions:
          params.defaultInstructions?.trim() || "自然な抑揚と明瞭な発音で話す。",
        sampleText:
          params.sampleText?.trim() || `こんにちは、${base.name}です。`,
        sampleWavPath,
        voiceGgufPath,
      });

      voiceFile = voiceGgufPath;
      sampleAudioUrl = `/media/${params.workKey}/voices/${fileBase}_sample.wav`;

      params.onProgress?.({
        phase: "speaker_regenerate",
        message: `発展形声モデル生成完了: ${base.name}（${params.label}）`,
        completed: 1,
        total: 1,
      });
    } else if (params.kind === "evolution") {
      const prev = base.variants?.find((v) => v.id === params.variantId);
      voiceFile = prev?.voiceFile;
      sampleAudioUrl = prev?.sampleAudioUrl;
    }

    const variant: SpeakerVariant = {
      id: params.variantId,
      label: params.label,
      kind: params.kind,
      aliases: params.aliases,
      attributes: params.attributes,
      defaultDirection: params.defaultDirection,
      voiceCaption: params.kind === "evolution" ? voiceCaption : undefined,
      voiceFile: params.kind === "evolution" ? voiceFile : undefined,
      sampleAudioUrl: params.kind === "evolution" ? sampleAudioUrl : undefined,
      updatedAt: new Date().toISOString(),
    };

    return this.deps.store.upsertSpeakerVariant(
      params.workKey,
      params.speakerId,
      variant,
    );
  }

  /**
   * 登録済み話者の声質設定を更新してサンプル音声・.voice.gguf を再生成する。
   */
  async regenerateSpeaker(params: {
    workKey: string;
    speakerId: string;
    name?: string;
    attributes?: string;
    voiceCaption?: string;
    defaultInstructions?: string;
    sampleText?: string;
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<SpeakerProfile> {
    throwIfAborted(params.signal);
    const speakers = await this.deps.store.loadSpeakers(params.workKey);
    const current = speakers.find((s) => s.id === params.speakerId);
    if (!current) {
      throw new Error(`話者 "${params.speakerId}" が見つかりません。`);
    }

    // TTS実行前にLLMメモリを解放
    await this.deps.llm.unloadModel();
    throwIfAborted(params.signal);

    const nextName = params.name?.trim() || current.name;
    const nextAttributes = params.attributes?.trim() || current.attributes;
    const nextVoiceCaption = params.voiceCaption?.trim() || current.voiceCaption;
    const nextDefaultInstructions =
      params.defaultInstructions?.trim() || current.defaultInstructions;
    const sampleText =
      params.sampleText?.trim() ||
      `こんにちは、${nextName}です。これから物語を読み上げます。`;

    params.onProgress?.({
      phase: "speaker_regenerate",
      message: `声モデル再生成中: ${nextName}`,
      completed: 0,
      total: 1,
    });

    const voiceDir = this.deps.store.getVoiceDir(params.workKey);
    const sampleWavPath = path.join(voiceDir, `${current.id}_sample.wav`);
    const voiceGgufPath = path.join(voiceDir, `${current.id}.voice.gguf`);

    await this.deps.tts.createVoiceFromCaption({
      voiceCaption: nextVoiceCaption,
      defaultInstructions: nextDefaultInstructions,
      sampleText,
      sampleWavPath,
      voiceGgufPath,
    });

    const updated: SpeakerProfile = {
      ...current,
      name: nextName,
      attributes: nextAttributes,
      voiceCaption: nextVoiceCaption,
      defaultInstructions: nextDefaultInstructions,
      voiceFile: voiceGgufPath,
      sampleAudioUrl: `/media/${params.workKey}/voices/${current.id}_sample.wav`,
      updatedAt: new Date().toISOString(),
    };
    await this.deps.store.upsertSpeaker(params.workKey, updated);

    params.onProgress?.({
      phase: "speaker_regenerate",
      message: `声モデル再生成完了: ${nextName}`,
      completed: 1,
      total: 1,
    });

    return updated;
  }

  /**
   * 指定した .voice.gguf を使っている全エピソードの生成済みセグメントを検出し、
   * 古い音声を無効化したうえで新しい声モデルで一括再合成する。
   * preferredEpisodeId が指定された場合はそのエピソードを最優先で再合成する。
   */
  async resynthesizeAffectedByVoiceFile(params: {
    workKey: string;
    voiceFile: string;
    preferredEpisodeId?: string;
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<{ totalRegenerated: number; updatedEpisodes: string[] }> {
    throwIfAborted(params.signal);
    const targetVoiceAbs = path.resolve(params.voiceFile);
    const speakers = await this.deps.store.loadSpeakers(params.workKey);
    const episodesRoot = path.join(this.deps.store.getWorkDir(params.workKey), "episodes");

    let epDirs: string[] = [];
    try {
      const entries = await fs.readdir(episodesRoot, { withFileTypes: true });
      epDirs = entries
        .filter((e) => e.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(e.name))
        .map((e) => e.name)
        .sort();
    } catch {
      epDirs = [];
    }

    if (params.preferredEpisodeId && epDirs.includes(params.preferredEpisodeId)) {
      epDirs = [
        params.preferredEpisodeId,
        ...epDirs.filter((id) => id !== params.preferredEpisodeId),
      ];
    }

    const plan: Array<{ episodeId: string; segmentIds: number[] }> = [];
    let grandTotal = 0;

    for (const epId of epDirs) {
      let segments: ScriptSegment[];
      try {
        segments = await this.deps.store.loadScript(params.workKey, epId);
      } catch {
        continue;
      }
      const episodeCast = await this.deps.store.loadEpisodeCast(params.workKey, epId);
      const affectedIds: number[] = [];

      for (const seg of segments) {
        if (!seg.audioUrl) continue;
        try {
          const resolved = resolveEffectiveSpeechForSynthesis({
            segment: seg,
            speakers,
            episodeCast,
          });
          if (path.resolve(resolved.voiceFile) === targetVoiceAbs) {
            seg.audioUrl = undefined;
            seg.synthesizedSig = undefined;
            affectedIds.push(seg.id);
          }
        } catch {
          // ignore
        }
      }

      if (affectedIds.length > 0) {
        await this.deps.store.saveScript(params.workKey, epId, segments, true);
        plan.push({ episodeId: epId, segmentIds: affectedIds });
        grandTotal += affectedIds.length;
      }
    }

    if (grandTotal === 0) {
      return { totalRegenerated: 0, updatedEpisodes: [] };
    }

    let completedSoFar = 0;
    const updatedEpisodes: string[] = [];

    for (const item of plan) {
      throwIfAborted(params.signal);
      const baseOffset = completedSoFar;
      const res = await this.synthesizeRange({
        workKey: params.workKey,
        episodeId: item.episodeId,
        segmentIds: item.segmentIds,
        overwrite: true,
        signal: params.signal,
        onProgress: (u) => {
          const localDone = u.completed ?? 0;
          params.onProgress?.({
            phase: "synthesize",
            message: `声質変更に伴う再合成 (${item.episodeId}: ${baseOffset + localDone}/${grandTotal}) ${u.message}`,
            completed: Math.min(grandTotal, baseOffset + localDone),
            total: grandTotal,
          });
        },
      });
      completedSoFar += res.generated;
      updatedEpisodes.push(item.episodeId);
    }

    params.onProgress?.({
      phase: "synthesize",
      message: `声質変更に伴う再合成が完了しました (${completedSoFar} フレーズ / ${updatedEpisodes.length} エピソード)`,
      completed: grandTotal,
      total: grandTotal,
    });

    return { totalRegenerated: completedSoFar, updatedEpisodes };
  }

  private getCandidatesRootDir(workKey: string): string {
    return path.join(this.deps.store.getVoiceDir(workKey), "_candidates");
  }

  private getCandidateBatchDir(workKey: string, batchId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(batchId)) {
      throw new Error(`Invalid batchId: "${batchId}"`);
    }
    return path.join(this.getCandidatesRootDir(workKey), batchId);
  }

  private async pruneOldCandidateBatches(workKey: string, keep = 5): Promise<void> {
    const root = this.getCandidatesRootDir(workKey);
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      if (dirs.length <= keep) return;
      const stats = await Promise.all(
        dirs.map(async (name) => {
          const p = path.join(root, name);
          const st = await fs.stat(p).catch(() => null);
          return { name, p, mtimeMs: st?.mtimeMs ?? 0 };
        }),
      );
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const old of stats.slice(keep)) {
        await fs.rm(old.p, { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  async loadVoiceCandidateBatch(
    workKey: string,
    batchId: string,
  ): Promise<VoiceCandidateBatch | null> {
    const metaPath = path.join(
      this.getCandidateBatchDir(workKey, batchId),
      "meta.json",
    );
    try {
      const raw = await fs.readFile(metaPath, "utf-8");
      return JSON.parse(raw) as VoiceCandidateBatch;
    } catch {
      return null;
    }
  }

  /**
   * 同じ voiceCaption から複数シードのサンプル音声候補を生成して聴き比べ可能にする。
   */
  async generateVoiceCandidates(params: {
    workKey: string;
    batchId?: string;
    speakerId?: string;
    variantId?: string;
    voiceCaption: string;
    defaultInstructions?: string;
    sampleText?: string;
    count?: number;
    seeds?: number[];
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<VoiceCandidateBatch> {
    throwIfAborted(params.signal);
    await this.deps.llm.unloadModel();
    throwIfAborted(params.signal);

    const batchId =
      params.batchId?.trim() ||
      `vb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const count = Math.min(8, Math.max(1, Math.trunc(params.count ?? 4)));
    const voiceCaption = params.voiceCaption.trim();
    const defaultInstructions =
      params.defaultInstructions?.trim() || "自然な抑揚と明瞭な発音で落ち着いて話す。";
    const sampleText =
      params.sampleText?.trim() ||
      "こんにちは。これから物語を読み上げます。よろしくお願いします。";

    const seeds: number[] = [];
    if (Array.isArray(params.seeds) && params.seeds.length > 0) {
      for (const s of params.seeds) {
        if (Number.isInteger(s) && s >= 0) seeds.push(s);
        if (seeds.length >= count) break;
      }
    }
    while (seeds.length < count) {
      const candidateSeed = crypto.randomInt(1, 2147483647);
      if (!seeds.includes(candidateSeed)) {
        seeds.push(candidateSeed);
      }
    }

    const batchDir = this.getCandidateBatchDir(params.workKey, batchId);
    await fs.mkdir(batchDir, { recursive: true });
    await this.pruneOldCandidateBatches(params.workKey, 6);

    const batch: VoiceCandidateBatch = {
      batchId,
      workKey: params.workKey,
      speakerId: params.speakerId,
      variantId: params.variantId,
      voiceCaption,
      defaultInstructions,
      sampleText,
      candidates: [],
      createdAt: new Date().toISOString(),
    };
    const metaPath = path.join(batchDir, "meta.json");
    await fs.writeFile(metaPath, JSON.stringify(batch, null, 2), "utf-8");

    for (let i = 0; i < seeds.length; i++) {
      throwIfAborted(params.signal);
      const seed = seeds[i];
      const candId = `cand_${i + 1}`;
      const wavName = `${candId}_seed_${seed}.wav`;
      const wavPath = path.join(batchDir, wavName);

      params.onProgress?.({
        phase: "speaker_regenerate",
        message: `声候補を生成中 (${i + 1}/${seeds.length}, seed=${seed})`,
        completed: i,
        total: seeds.length,
      });

      await this.deps.tts.generateVoiceSampleCandidate({
        voiceCaption,
        defaultInstructions,
        sampleText,
        seed,
        outputWavPath: wavPath,
      });

      batch.candidates.push({
        id: candId,
        seed,
        audioUrl: `/media/${params.workKey}/voices/_candidates/${batchId}/${wavName}`,
        filePath: wavPath,
      });
      await fs.writeFile(metaPath, JSON.stringify(batch, null, 2), "utf-8");
    }

    params.onProgress?.({
      phase: "speaker_regenerate",
      message: `声候補の生成完了 (${batch.candidates.length} 件を聴き比べ可能)`,
      completed: seeds.length,
      total: seeds.length,
    });

    return batch;
  }

  /**
   * 聴き比べ候補の1つを採用し、.voice.gguf を生成して既存話者・バリアントの更新または新規話者登録を行う。
   */
  async adoptVoiceCandidate(params: {
    workKey: string;
    batchId: string;
    candidateId: string;
    createNew?: boolean;
    speakerId?: string;
    variantId?: string;
    name?: string;
    aliases?: string[];
    attributes?: string;
    voiceCaption?: string;
    defaultInstructions?: string;
  }): Promise<SpeakerProfile> {
    const batch = await this.loadVoiceCandidateBatch(params.workKey, params.batchId);
    if (!batch) {
      throw new Error(`声候補バッチ "${params.batchId}" が見つかりません。`);
    }
    const chosen = batch.candidates.find((c) => c.id === params.candidateId);
    if (!chosen) {
      throw new Error(`声候補 "${params.candidateId}" が見つかりません。`);
    }

    const speakers = await this.deps.store.loadSpeakers(params.workKey);
    const voiceDir = this.deps.store.getVoiceDir(params.workKey);
    await fs.mkdir(voiceDir, { recursive: true });

    let speakerId = (params.speakerId ?? batch.speakerId ?? "").trim().toLowerCase();
    const targetVariantId = (params.variantId ?? batch.variantId ?? "").trim() || undefined;
    const existing = speakerId ? speakers.find((s) => s.id === speakerId) : undefined;

    if (params.createNew) {
      const usedIds = new Set(speakers.map((s) => s.id));
      if (!speakerId) {
        let idx = speakers.length + 1;
        do {
          speakerId = `char_${idx++}`;
        } while (usedIds.has(speakerId));
      } else if (usedIds.has(speakerId)) {
        throw new Error(`speakerId "${speakerId}" は既に登録されています。`);
      }
      if (!params.name?.trim() || !params.attributes?.trim()) {
        throw new Error("新規話者として採用する場合は表示名と人物属性が必要です。");
      }
    } else if (!existing) {
      throw new Error(`更新対象の話者 "${speakerId}" が見つかりません。`);
    }

    // 既存話者の発展形バリアントに採用する場合
    if (!params.createNew && existing && targetVariantId) {
      const prevVar = existing.variants?.find((v) => v.id === targetVariantId);
      if (!prevVar) {
        throw new Error(`話者 "${speakerId}" にバリアント "${targetVariantId}" が見つかりません。`);
      }
      const fileBase = `${speakerId}__${targetVariantId}`;
      const sampleWavPath = path.join(voiceDir, `${fileBase}_sample.wav`);
      const voiceGgufPath = path.join(voiceDir, `${fileBase}.voice.gguf`);
      await fs.copyFile(chosen.filePath, sampleWavPath);
      await this.deps.tts.convertSampleWavToVoiceGguf({
        sampleWavPath,
        voiceGgufPath,
      });

      const updatedVariant: SpeakerVariant = {
        ...prevVar,
        kind: "evolution",
        label: params.name?.trim() || prevVar.label,
        attributes: params.attributes?.trim() || prevVar.attributes,
        voiceCaption:
          params.voiceCaption?.trim() || batch.voiceCaption || prevVar.voiceCaption,
        voiceFile: voiceGgufPath,
        sampleAudioUrl: `/media/${params.workKey}/voices/${fileBase}_sample.wav`,
        updatedAt: new Date().toISOString(),
      };
      return this.deps.store.upsertSpeakerVariant(
        params.workKey,
        speakerId,
        updatedVariant,
      );
    }

    const sampleWavPath = path.join(voiceDir, `${speakerId}_sample.wav`);
    const voiceGgufPath = path.join(voiceDir, `${speakerId}.voice.gguf`);
    await fs.copyFile(chosen.filePath, sampleWavPath);
    await this.deps.tts.convertSampleWavToVoiceGguf({
      sampleWavPath,
      voiceGgufPath,
    });

    const profile: SpeakerProfile = existing
      ? {
          ...existing,
          name: params.name?.trim() || existing.name,
          aliases: params.aliases ?? existing.aliases,
          attributes: params.attributes?.trim() || existing.attributes,
          voiceCaption: params.voiceCaption?.trim() || batch.voiceCaption || existing.voiceCaption,
          defaultInstructions:
            params.defaultInstructions?.trim() ||
            batch.defaultInstructions ||
            existing.defaultInstructions,
          voiceFile: voiceGgufPath,
          sampleAudioUrl: `/media/${params.workKey}/voices/${speakerId}_sample.wav`,
          updatedAt: new Date().toISOString(),
        }
      : {
          id: speakerId,
          name: params.name!.trim(),
          aliases: params.aliases?.map((a) => a.trim()).filter(Boolean),
          attributes: params.attributes!.trim(),
          voiceCaption: params.voiceCaption?.trim() || batch.voiceCaption,
          defaultInstructions:
            params.defaultInstructions?.trim() || batch.defaultInstructions,
          voiceFile: voiceGgufPath,
          sampleAudioUrl: `/media/${params.workKey}/voices/${speakerId}_sample.wav`,
          updatedAt: new Date().toISOString(),
        };

    await this.deps.store.upsertSpeaker(params.workKey, profile);
    return profile;
  }

  /**
   * 保存済み台本の指定範囲を irodori-cpu で音声合成する。
   */
  async synthesizeRange(params: {
    workKey: string;
    episodeId: string;
    fromId?: number;
    toId?: number;
    segmentIds?: number[];
    overwrite?: boolean;
    signal?: AbortSignal;
    onProgress?: ProgressReporter;
  }): Promise<{ generated: number; readyCount: number; totalSegments: number }> {
    throwIfAborted(params.signal);
    // TTS 開始前にローカル LLM の RAM を確実に解放
    await this.deps.llm.unloadModel();

    const speakers = await this.deps.store.loadSpeakers(params.workKey);
    const episodeCast = await this.deps.store.loadEpisodeCast(
      params.workKey,
      params.episodeId,
    );
    const segments = await this.deps.store.loadScript(params.workKey, params.episodeId);
    const idSet = params.segmentIds ? new Set(params.segmentIds) : null;

    const targets = segments.filter(
      (seg) =>
        (idSet ? idSet.has(seg.id) : true) &&
        (params.fromId == null || seg.id >= params.fromId) &&
        (params.toId == null || seg.id <= params.toId) &&
        (params.overwrite || !seg.audioUrl),
    );

    const resolvedList = targets.map((seg) => ({
      seg,
      resolved: resolveEffectiveSpeechForSynthesis({
        segment: seg,
        speakers,
        episodeCast,
      }),
    }));

    const requiredVoiceFiles = resolvedList.map((r) => r.resolved.voiceFile);

    if (requiredVoiceFiles.length > 0) {
      params.onProgress?.({
        phase: "synthesize",
        message: `TTS エンジンへ話者モデルを読み込み中 (${targets.length} 件合成予定)`,
        completed: 0,
        total: targets.length,
      });
      await this.deps.tts.prepareVoices(requiredVoiceFiles);
    }

    let generated = 0;
    for (const { seg, resolved } of resolvedList) {
      throwIfAborted(params.signal);
      const labelName = resolved.activeVariant
        ? `${resolved.baseSpeaker.name}（${resolved.activeVariant.label}）`
        : resolved.baseSpeaker.name;
      params.onProgress?.({
        phase: "synthesize",
        message: `音声合成中 (${generated + 1}/${targets.length}): #${seg.id} ${labelName}`,
        completed: generated,
        total: targets.length,
      });

      const baseName = `seg_${String(seg.id).padStart(4, "0")}`;
      const epDir = this.deps.store.getEpisodeDir(params.workKey, params.episodeId);
      const wavPath = path.join(epDir, `${baseName}.wav`);
      const opusPath = path.join(epDir, `${baseName}.opus`);

      await this.deps.tts.synthesizeSegment({
        voiceGgufPath: resolved.voiceFile,
        text: resolved.text,
        instructions: resolved.instructions,
        outputWavPath: wavPath,
      });

      const savedExt = await finalizeSegmentAudioAsOpus({ wavPath, opusPath });
      seg.audioUrl = `/media/${params.workKey}/episodes/${params.episodeId}/${baseName}.${savedExt}`;
      seg.synthesizedSig = resolved.synthesizedSig;
      await this.deps.store.saveScript(params.workKey, params.episodeId, segments, false);
      this.deps.store.emitEvent({
        type: "segment_ready",
        workKey: params.workKey,
        episodeId: params.episodeId,
        segmentId: seg.id,
        audioUrl: seg.audioUrl,
      });
      generated++;
    }

    const readyCount = segments.filter((s) => Boolean(s.audioUrl)).length;
    params.onProgress?.({
      phase: "synthesize",
      message: `音声合成完了 (${generated} 件生成 / 計 ${readyCount}/${segments.length} 再生可)`,
      completed: targets.length,
      total: targets.length,
    });

    return { generated, readyCount, totalSegments: segments.length };
  }

  /**
   * ハイブリッド前処理＋音声合成の統合エントリポイント。
   * RAM/CPU 排他制御のため、LLM 処理(キャスト設計→台本注釈)を連続実行した後に
   * LLM をアンロードし、続いて TTS 処理(話者声モデル生成→セグメント合成)を実行する。
   */
  async run(params: PrepareWorkflowParams): Promise<PrepareWorkflowResult> {
    const step = params.step ?? "prepare";
    const warnings: string[] = [];
    const modelsUsed: { cast?: string; script?: string } = {};

    // 0. 作品解決（input があれば取得、なければ既存 workKey をロード）
    let work: NormalizedWork;
    if (params.input) {
      throwIfAborted(params.signal);
      params.onProgress?.({
        phase: "fetch",
        message: `作品を取得中: ${params.input}`,
        completed: 0,
        total: 1,
      });
      work = await this.fetchWork(params.input, params.sourceId);
    } else if (params.workKey) {
      work = await this.deps.store.loadWork(params.workKey);
    } else {
      throw new Error("input または workKey のいずれかを指定してください。");
    }

    const episodeId = params.episodeId || work.episodes[0]?.episodeId || "ep_001";
    const episode = work.episodes.find((e) => e.episodeId === episodeId);
    if (!episode) {
      throw new Error(`Episode "${episodeId}" not found in work "${work.workKey}"`);
    }

    const castModel = params.castModel ?? params.model;
    const scriptModel = params.scriptModel ?? params.model;
    const annotationMode = resolveDefaultAnnotationMode(params.annotationMode);

    let existingSpeakers = await this.deps.store.loadSpeakers(work.workKey);
    let designedNewSpeakers: DesignedSpeaker[] = [];
    let designedNewVariants: DesignedVariant[] = [];

    const needsLlmCast =
      step === "cast" ||
      step === "prepare" ||
      (step === "script" && existingSpeakers.length === 0);
    const needsLlmScript = step === "script" || step === "prepare";

    // --- LLM フェーズ（事前に irodori-cpu worker を停止して RAM/CPU を確保） ---
    if (needsLlmCast || needsLlmScript) {
      this.deps.tts.dispose();

      try {
        if (needsLlmCast) {
          throwIfAborted(params.signal);
          params.onProgress?.({
            phase: "cast",
            message: `ローカルLLMでキャスト照合・設計中 (${this.deps.llm.resolveModel("cast", castModel)})`,
            completed: 0,
            total: 1,
          });
          const castRes = await designCastWithLocalLlm({
            llm: this.deps.llm,
            title: work.title,
            author: work.author,
            plainText: episode.plainText,
            existingSpeakers,
            model: castModel,
            signal: params.signal,
            onProgress: (info) =>
              params.onProgress?.({
                phase: "cast",
                message: info.message,
                completed: info.completed,
                total: info.total,
              }),
          });
          modelsUsed.cast = castRes.model;
          designedNewSpeakers = castRes.newSpeakers;
          designedNewVariants = castRes.newVariants;

          // 既存キャストへの本名昇格・エイリアス追加を即時反映
          for (const upd of castRes.matchedUpdates) {
            await this.deps.store.updateSpeakerMetadata(
              work.workKey,
              upd.existingSpeakerId,
              {
                name: upd.promotedName,
                addAliases: upd.addAliases,
                keepOldNameAsAlias: true,
              },
            );
          }
          // 声共有の persona バリアントも即時反映
          for (const v of designedNewVariants.filter((x) => x.kind === "persona")) {
            await this.deps.store.upsertSpeakerVariant(work.workKey, v.speakerId, {
              id: v.variantId,
              label: v.label,
              kind: "persona",
              aliases: v.aliases,
              attributes: v.attributes,
              defaultDirection: v.defaultDirection,
              updatedAt: new Date().toISOString(),
            });
          }
          if (
            castRes.matchedUpdates.length > 0 ||
            designedNewVariants.some((x) => x.kind === "persona")
          ) {
            existingSpeakers = await this.deps.store.loadSpeakers(work.workKey);
          }
        }

        // 台本注釈で参照できるよう、新規設計した話者を含めた仮の話者リストを組み立てる
        const combinedSpeakers: SpeakerProfile[] = [
          ...existingSpeakers,
          ...designedNewSpeakers.map((d) => ({
            id: d.speakerId,
            name: d.name,
            aliases: d.aliases,
            attributes: d.attributes,
            voiceCaption: d.voiceCaption,
            defaultInstructions: d.defaultInstructions,
            voiceFile: path.join(
              this.deps.store.getVoiceDir(work.workKey),
              `${d.speakerId}.voice.gguf`,
            ),
            sampleAudioUrl: `/media/${work.workKey}/voices/${d.speakerId}_sample.wav`,
            updatedAt: new Date().toISOString(),
          })),
        ];

        if (needsLlmScript) {
          throwIfAborted(params.signal);
          const drafts = splitEpisodeIntoDraftSegments(episode.plainText);
          params.onProgress?.({
            phase: "script",
            message: `形態素解析と辞書引きでよみがなを変換中 (${drafts.length} セグメント)...`,
            completed: 0,
            total: drafts.length,
          });

          const scopedDict = await this.deps.store.loadScopedReadingDicts({
            workKey: work.workKey,
            author: work.author,
          });
          const readingRes = await convertDraftSegmentsReadings({
            drafts,
            workRubies: work.rubyDict,
            customDict: scopedDict.merged,
          });

          const episodeCast = await this.deps.store.loadEpisodeCast(
            work.workKey,
            episodeId,
          );

          const annRes = await annotateDraftSegmentsWithLocalLlm({
            llm: this.deps.llm,
            title: work.title,
            author: work.author,
            speakers: combinedSpeakers,
            drafts: readingRes.segments,
            episodeCast,
            annotationMode,
            chunkSize: params.chunkSize,
            model: scriptModel,
            signal: params.signal,
            onProgress: (info) =>
              params.onProgress?.({
                phase: "script",
                message: info.message,
                completed: info.completed,
                total: info.total,
              }),
          });
          modelsUsed.script = annRes.model;
          warnings.push(...annRes.warnings);

          const prevSegments = await this.deps.store
            .loadScript(work.workKey, episodeId)
            .catch(() => []);

          const merged = mergeAnnotationsIntoConvertedSegments({
            convertedSegments: readingRes.segments,
            patches: [...annRes.annotations.values()],
            speakers: combinedSpeakers,
            episodeCast,
            previousSegments: prevSegments,
          });
          warnings.push(...merged.warnings);
          const finalSegments = merged.segments;

          if (readingRes.suggestions.length > 0) {
            if (params.autoApproveWorkDict) {
              const updatedWorkEntries = await this.deps.store.upsertReadingDict({
                scope: "work",
                workKey: work.workKey,
                entries: readingRes.suggestions.map((s) => ({
                  surface: s.surface,
                  reading: s.reading,
                  note: s.note,
                })),
              });
              const newlyApproved = updatedWorkEntries.map((e) => ({
                ...e,
                scope: "work" as const,
              }));
              for (const seg of finalSegments) {
                const next = applyReadingDict(seg.ttsText, newlyApproved).text;
                if (next !== seg.ttsText) {
                  seg.ttsText = next;
                  seg.audioUrl = undefined;
                }
              }
            } else {
              await this.deps.store.upsertReadingSuggestions(
                work.workKey,
                readingRes.suggestions.map((s) => ({
                  ...s,
                  episodeId,
                })),
              );
            }
          }

          await this.deps.store.saveScript(work.workKey, episodeId, finalSegments);
        }
      } finally {
        // LLM フェーズ終了後は必ず RAM を解放してから TTS へ渡す
        await this.deps.llm.unloadModel();
      }
    }

    // --- TTS フェーズ（新規話者・発展形バリアントの声モデル生成 ＋ セグメント音声合成） ---
    if (designedNewSpeakers.length > 0) {
      await this.materializeSpeakers({
        workKey: work.workKey,
        designed: designedNewSpeakers,
        signal: params.signal,
        onProgress: params.onProgress,
      });
      existingSpeakers = await this.deps.store.loadSpeakers(work.workKey);
    }

    const evolutionVariants = designedNewVariants.filter(
      (v) => v.kind === "evolution",
    );
    if (evolutionVariants.length > 0) {
      for (const v of evolutionVariants) {
        await this.upsertSpeakerVariantWithVoice({
          workKey: work.workKey,
          speakerId: v.speakerId,
          variantId: v.variantId,
          label: v.label,
          kind: "evolution",
          aliases: v.aliases,
          attributes: v.attributes,
          defaultDirection: v.defaultDirection,
          voiceCaption: v.voiceCaption,
          defaultInstructions: v.defaultInstructions,
          sampleText: v.sampleText,
          signal: params.signal,
          onProgress: params.onProgress,
        });
      }
      existingSpeakers = await this.deps.store.loadSpeakers(work.workKey);
    }

    let generatedAudioCount = 0;
    let readyAudioCount = 0;
    let totalSegments = 0;

    if (step === "synthesize" || step === "prepare") {
      const limit =
        params.synthesizeAll
          ? undefined
          : step === "prepare"
            ? (params.initialSegmentLimit ?? 5)
            : params.initialSegmentLimit;

      const synthRes = await this.synthesizeRange({
        workKey: work.workKey,
        episodeId,
        fromId: 1,
        toId: limit,
        overwrite: params.overwriteAudio ?? false,
        signal: params.signal,
        onProgress: params.onProgress,
      });
      generatedAudioCount = synthRes.generated;
      readyAudioCount = synthRes.readyCount;
      totalSegments = synthRes.totalSegments;
    } else {
      const segs = await this.deps.store.loadScript(work.workKey, episodeId).catch(() => []);
      totalSegments = segs.length;
      readyAudioCount = segs.filter((s) => Boolean(s.audioUrl)).length;
    }

    const readingSuggestions = await this.deps.store.loadReadingSuggestions(work.workKey);

    return {
      workKey: work.workKey,
      episodeId,
      title: work.title,
      author: work.author,
      speakers: existingSpeakers,
      newSpeakersCount: designedNewSpeakers.length,
      totalSegments,
      generatedAudioCount,
      readyAudioCount,
      readingSuggestions,
      warnings,
      modelsUsed,
    };
  }
}
