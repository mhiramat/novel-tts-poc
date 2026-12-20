import path from "node:path";
import type { LocalLlmClient } from "../llm/client.js";
import type { PluginRegistry } from "../plugins/base.js";
import { applyReadingDict } from "../reading_dict.js";
import type { WorkStore } from "../store.js";
import type { IrodoriClient } from "../tts/irodori.js";
import type {
  JobPhase,
  NormalizedWork,
  ReadingDictSuggestion,
  ScriptSegment,
  SpeakerProfile,
} from "../types.js";
import { designCastWithLocalLlm, type DesignedSpeaker } from "./cast_designer.js";
import { annotateDraftSegmentsWithLocalLlm } from "./script_annotator.js";
import { applyRubyEntriesAsKatakana, splitEpisodeIntoDraftSegments } from "./splitter.js";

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
  initialSegmentLimit?: number;
  synthesizeAll?: boolean;
  overwriteAudio?: boolean;
  chunkSize?: number;
  autoApproveWorkDict?: boolean;
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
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

export class NovelPreprocessPipeline {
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
    const speakerMap = new Map(speakers.map((s) => [s.id, s]));
    const segments = await this.deps.store.loadScript(params.workKey, params.episodeId);
    const idSet = params.segmentIds ? new Set(params.segmentIds) : null;

    const targets = segments.filter(
      (seg) =>
        (idSet ? idSet.has(seg.id) : true) &&
        (params.fromId == null || seg.id >= params.fromId) &&
        (params.toId == null || seg.id <= params.toId) &&
        (params.overwrite || !seg.audioUrl),
    );

    const requiredVoiceFiles: string[] = [];
    for (const seg of targets) {
      const speaker = speakerMap.get(seg.speakerId);
      if (!speaker) {
        throw new Error(
          `未登録の speakerId="${seg.speakerId}" (segment ${seg.id})。先に話者を登録してください。`,
        );
      }
      requiredVoiceFiles.push(speaker.voiceFile);
    }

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
    for (const seg of targets) {
      throwIfAborted(params.signal);
      const speaker = speakerMap.get(seg.speakerId)!;
      params.onProgress?.({
        phase: "synthesize",
        message: `音声合成中 (${generated + 1}/${targets.length}): #${seg.id} ${speaker.name}`,
        completed: generated,
        total: targets.length,
      });

      const wavName = `seg_${String(seg.id).padStart(4, "0")}.wav`;
      const wavPath = path.join(
        this.deps.store.getEpisodeDir(params.workKey, params.episodeId),
        wavName,
      );

      await this.deps.tts.synthesizeSegment({
        voiceGgufPath: speaker.voiceFile,
        text: seg.ttsText,
        instructions: seg.instructions ?? speaker.defaultInstructions,
        outputWavPath: wavPath,
      });

      seg.audioUrl = `/media/${params.workKey}/episodes/${params.episodeId}/${wavName}`;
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

    let existingSpeakers = await this.deps.store.loadSpeakers(work.workKey);
    let designedNewSpeakers: DesignedSpeaker[] = [];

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
            message: `ローカルLLMでキャスト設計中 (${this.deps.llm.resolveModel("cast", castModel)})`,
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
        }

        // 台本注釈で参照できるよう、新規設計した話者を含めた仮の話者リストを組み立てる
        const combinedSpeakers: SpeakerProfile[] = [
          ...existingSpeakers,
          ...designedNewSpeakers.map((d) => ({
            id: d.speakerId,
            name: d.name,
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
          const scopedDict = await this.deps.store.loadScopedReadingDicts({
            workKey: work.workKey,
            author: work.author,
          });
          const dictSurfaces = scopedDict.merged.map((e) => e.surface);
          const dictSurfaceSet = new Set(dictSurfaces);
          const knownRubySurfaces = new Set(work.rubyDict.map((r) => r.surface));

          const annRes = await annotateDraftSegmentsWithLocalLlm({
            llm: this.deps.llm,
            title: work.title,
            author: work.author,
            speakers: combinedSpeakers,
            drafts,
            knownDictSurfaces: dictSurfaces,
            knownRubySurfaces,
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

          // 既存台本があれば同一内容の音声URLを引き継ぐ
          let prevMap = new Map<number, ScriptSegment>();
          try {
            const prev = await this.deps.store.loadScript(work.workKey, episodeId);
            prevMap = new Map(prev.map((s) => [s.id, s]));
          } catch {
            // 初回
          }

          const collectedSuggestions: Array<{
            surface: string;
            reading: string;
            suggestedScope: "work" | "author" | "global";
            note?: string;
            episodeId: string;
            segmentIds: number[];
          }> = [];

          const finalSegments: ScriptSegment[] = drafts.map((draft) => {
            const ann = annRes.annotations.get(draft.id)!;

            // 1) 青空文庫・インラインルビをカタカナで適用（カスタム読み辞書優先）
            const combinedRubies = [...draft.inlineRubies, ...work.rubyDict];
            let ttsText = applyRubyEntriesAsKatakana(
              draft.baseTtsText,
              combinedRubies,
              dictSurfaceSet,
            );

            // 2) 既存の永続カスタム読み辞書 (work > author > global) を適用
            if (scopedDict.merged.length > 0) {
              ttsText = applyReadingDict(ttsText, scopedDict.merged).text;
            }

            // 3) LLM の読み補正パッチを台本のみへ適用＆未登録語を辞書候補へ収集
            if (ann.readingPatches.length > 0) {
              const patchEntries = ann.readingPatches.map((p) => ({
                surface: p.surface,
                reading: p.reading,
                scope: p.suggestedScope,
                note: p.note,
              }));
              ttsText = applyReadingDict(ttsText, patchEntries).text;

              for (const p of ann.readingPatches) {
                collectedSuggestions.push({
                  surface: p.surface,
                  reading: p.reading,
                  suggestedScope: p.suggestedScope,
                  note: p.note,
                  episodeId,
                  segmentIds: [draft.id],
                });
              }
            }

            // 4) 感情タグがあれば先頭へ付与
            if (ann.emotionTag && !ttsText.includes(ann.emotionTag)) {
              ttsText = `${ann.emotionTag}${ttsText}`;
            }

            const old = prevMap.get(draft.id);
            const canReuseAudio =
              old?.audioUrl &&
              old.speakerId === ann.speakerId &&
              old.ttsText === ttsText &&
              (old.instructions ?? "") === (ann.instructions ?? "");

            return {
              id: draft.id,
              type: draft.type,
              speakerId: ann.speakerId,
              displayText: draft.displayText,
              ttsText,
              instructions: ann.instructions,
              pauseAfterMs: ann.pauseAfterMs,
              audioUrl: canReuseAudio ? old.audioUrl : undefined,
            };
          });

          await this.deps.store.saveScript(work.workKey, episodeId, finalSegments);

          if (collectedSuggestions.length > 0) {
            if (params.autoApproveWorkDict) {
              await this.deps.store.upsertReadingDict({
                scope: "work",
                workKey: work.workKey,
                entries: collectedSuggestions.map((s) => ({
                  surface: s.surface,
                  reading: s.reading,
                  note: s.note,
                })),
              });
            } else {
              await this.deps.store.upsertReadingSuggestions(
                work.workKey,
                collectedSuggestions,
              );
            }
          }
        }
      } finally {
        // LLM フェーズ終了後は必ず RAM を解放してから TTS へ渡す
        await this.deps.llm.unloadModel();
      }
    }

    // --- TTS フェーズ（新規話者の声モデル生成 ＋ セグメント音声合成） ---
    if (designedNewSpeakers.length > 0) {
      await this.materializeSpeakers({
        workKey: work.workKey,
        designed: designedNewSpeakers,
        signal: params.signal,
        onProgress: params.onProgress,
      });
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
