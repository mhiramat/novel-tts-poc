import { z } from "zod";
import type { LocalLlmClient } from "../llm/client.js";
import type { ScriptSegment, SpeakerProfile } from "../types.js";
import type { ConvertedDraftSegment } from "./reading_converter.js";
import type { DraftSegment } from "./splitter.js";

export interface SparseAnnotationInput {
  id: number;
  speakerId?: string;
  instructions?: string;
  pauseAfterMs?: number;
  emotionTag?: string;
  ttsTextOverride?: string;
}

export interface SegmentAnnotation {
  id: number;
  speakerId: string;
  instructions: string;
  pauseAfterMs: number;
  emotionTag?: string;
}

const RawAnnotationSchema = z.object({
  id: z.number().int().positive(),
  speakerId: z.string().min(1).optional(),
  instructions: z.string().optional().default(""),
  pauseAfterMs: z.number().int().min(0).max(5000).optional(),
  emotionTag: z.string().optional(),
});

const AnnotateChunkResponseSchema = z.object({
  annotations: z.array(RawAnnotationSchema),
});

export const ALLOWED_INLINE_TAGS_LIST = [
  "[笑い]",
  "[pause]",
  "[soft breathy giggle]",
  "[sharp gasp]",
] as const;

const ALLOWED_INLINE_TAGS = new Set<string>(ALLOWED_INLINE_TAGS_LIST);

function buildAnnotateJsonSchema(speakerIds: string[]): Record<string, unknown> {
  const speakerProp: Record<string, unknown> =
    speakerIds.length > 0
      ? { type: "string", enum: speakerIds }
      : { type: "string" };

  return {
    type: "object",
    additionalProperties: false,
    required: ["annotations"],
    properties: {
      annotations: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: { type: "integer" },
            speakerId: speakerProp,
            instructions: { type: "string" },
            pauseAfterMs: { type: "integer" },
            emotionTag: { type: "string", enum: [...ALLOWED_INLINE_TAGS_LIST] },
          },
        },
      },
    },
  };
}

export function computeDefaultPauseAfterMs(seg: Pick<DraftSegment, "isParagraphEnd" | "displayText">): number {
  if (seg.isParagraphEnd) return 600;
  if (/[…―ー]{2,}[」』]?$/.test(seg.displayText)) return 500;
  return 300;
}

export function normalizeEmotionTag(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (ALLOWED_INLINE_TAGS.has(trimmed)) return trimmed;
  return undefined;
}

export function resolveSpeakerId(
  rawSpeakerId: string | undefined,
  segType: "narration" | "dialogue",
  speakers: SpeakerProfile[],
  narratorId: string,
): { speakerId: string; warning?: string } {
  if (segType === "narration") {
    // もし明示的に登録済み話者（独白など）が指定されていて存在すれば許可するのではなく、地の文は原則 narrator とする
    return { speakerId: narratorId };
  }
  if (!rawSpeakerId || !rawSpeakerId.trim()) {
    return {
      speakerId: narratorId,
      warning: `会話セグメントで speakerId が省略されたため "${narratorId}" にフォールバックしました`,
    };
  }
  const byId = new Map(speakers.map((s) => [s.id.toLowerCase(), s.id]));
  const key = rawSpeakerId.trim().toLowerCase();
  if (byId.has(key)) {
    return { speakerId: byId.get(key)! };
  }

  // 小型LLMが speakerId ではなく日本語の表示名を返した場合の救済
  const byName = speakers.find(
    (s) => s.name === rawSpeakerId.trim() || rawSpeakerId.trim().includes(s.name),
  );
  if (byName) {
    return { speakerId: byName.id };
  }

  return {
    speakerId: narratorId,
    warning: `未登録の話者 "${rawSpeakerId}" が返されたため "${narratorId}" にフォールバックしました`,
  };
}

/**
 * よみがな変換済みのドラフトセグメント配列にスパースな演出注釈パッチを合成し、最終的な ScriptSegment[] を構築する。
 * ローカルLLMパイプラインとMCP省トークン台本化ツールの双方で共通利用する。
 */
export function mergeAnnotationsIntoConvertedSegments(params: {
  convertedSegments: ConvertedDraftSegment[];
  patches: SparseAnnotationInput[];
  speakers: SpeakerProfile[];
  previousSegments?: ScriptSegment[];
  allowNarrationSpeakerOverride?: boolean;
}): {
  segments: ScriptSegment[];
  warnings: string[];
} {
  const narrator =
    params.speakers.find((s) => s.id === "narrator") ?? params.speakers[0];
  if (!narrator) {
    throw new Error("登録済み話者が存在しません。先に話者登録（キャスト設計）を行ってください。");
  }

  const patchMap = new Map<number, SparseAnnotationInput>();
  for (const p of params.patches) {
    patchMap.set(p.id, p);
  }

  const prevMap = new Map<number, ScriptSegment>(
    (params.previousSegments ?? []).map((s) => [s.id, s]),
  );

  const warnings: string[] = [];

  const segments: ScriptSegment[] = params.convertedSegments.map((seg) => {
    const defaultPause = computeDefaultPauseAfterMs(seg);
    const patch = patchMap.get(seg.id);

    let speakerId = narrator.id;
    if (!patch) {
      if (seg.type === "dialogue") {
        warnings.push(
          `#${seg.id}: 会話セグメントの演出指定が省略されたため "${narrator.id}" にフォールバックしました`,
        );
      }
    } else if (seg.type === "narration" && !params.allowNarrationSpeakerOverride) {
      speakerId = narrator.id;
    } else if (seg.type === "narration" && !patch.speakerId) {
      speakerId = narrator.id;
    } else {
      const resolved = resolveSpeakerId(
        patch.speakerId,
        params.allowNarrationSpeakerOverride ? "dialogue" : seg.type,
        params.speakers,
        narrator.id,
      );
      speakerId = resolved.speakerId;
      if (resolved.warning) {
        warnings.push(`#${seg.id}: ${resolved.warning}`);
      }
    }

    const speakerObj =
      params.speakers.find((s) => s.id === speakerId) ?? narrator;

    const instructions =
      patch?.instructions?.trim() || speakerObj.defaultInstructions;
    const pauseAfterMs =
      patch?.pauseAfterMs !== undefined
        ? Math.min(5000, Math.max(0, Math.trunc(patch.pauseAfterMs)))
        : defaultPause;
    const emotionTag = normalizeEmotionTag(patch?.emotionTag);

    let ttsText = patch?.ttsTextOverride?.trim() || seg.ttsText;
    if (emotionTag && !ttsText.includes(emotionTag)) {
      ttsText = `${emotionTag}${ttsText}`;
    }

    const old = prevMap.get(seg.id);
    const canReuseAudio =
      old?.audioUrl &&
      old.speakerId === speakerId &&
      old.ttsText === ttsText &&
      (old.instructions ?? "") === (instructions ?? "");

    return {
      id: seg.id,
      type: seg.type,
      speakerId,
      displayText: seg.displayText,
      ttsText,
      instructions,
      pauseAfterMs,
      audioUrl: canReuseAudio ? old.audioUrl : undefined,
    };
  });

  return { segments, warnings };
}

/**
 * ローカルLLMを用いて「文脈に基づく発話者特定と表現演出（instructions / pause / emotionTag）のみ」を高速注釈する。
 * よみがな変換は事前に形態素解析＋辞書引きで完了しているため、LLMはスパースな演出パッチのみを出力する。
 */
export async function annotateDraftSegmentsWithLocalLlm(params: {
  llm: LocalLlmClient;
  title: string;
  author: string;
  speakers: SpeakerProfile[];
  drafts: DraftSegment[];
  chunkSize?: number;
  model?: string;
  signal?: AbortSignal;
  onProgress?: (info: { completed: number; total: number; message: string }) => void;
}): Promise<{
  model: string;
  annotations: Map<number, SegmentAnnotation>;
  warnings: string[];
}> {
  const chunkSize = Math.max(1, params.chunkSize ?? 20);
  const contextWindow = 3;
  const narrator =
    params.speakers.find((s) => s.id === "narrator") ?? params.speakers[0];
  if (!narrator) {
    throw new Error("登録済み話者が存在しません。先にキャスト設計を行ってください。");
  }

  const annotateJsonSchema = buildAnnotateJsonSchema(params.speakers.map((s) => s.id));
  const numCtx = chunkSize <= 12 ? 2048 : chunkSize <= 25 ? 4096 : 6144;

  const speakerListText = params.speakers
    .map((s) => `- ${s.id}: ${s.name}（${s.attributes}）`)
    .join("\n");

  const systemPrompt = [
    "あなたは日本語小説の朗読演出ディレクターです。",
    "文脈を分析し、表現演出のみを最小限の JSON {\"annotations\":[...]} で返してください（よみがな変換は不要です）。",
    "",
    "ルール（高速化のため不要キー・通常地の文は徹底して省略すること）:",
    "1. type=\"dialogue\"（会話文）は必ず annotations に含め、文脈から発話者の speakerId と短い instructions（5〜20文字の感情・トーン・話速）を指定すること。",
    "2. type=\"narration\"（地の文）は speakerId を省略すること。既定の落ち着いた語りのままでよい通常の地の文は annotations への出力自体を省略し、緊迫・抒情・場面転換など明確な演出変化がある箇所だけ含めること。",
    "3. pauseAfterMs は通常省略（自動設定）。強い余韻(800〜1200)や素早い掛け合い(100〜180)に変えたい箇所のみ指定。",
    "4. emotionTag は笑い・息呑みなど本当に必要な箇所のみ指定し、通常は省略すること。",
  ].join("\n");

  const annotations = new Map<number, SegmentAnnotation>();
  const warnings: string[] = [];
  let usedModel = params.llm.resolveModel("script", params.model);

  const totalChunks = Math.ceil(params.drafts.length / chunkSize);

  for (let c = 0; c < totalChunks; c++) {
    if (params.signal?.aborted) {
      throw params.signal.reason ?? new Error("台本注釈がキャンセルされました");
    }

    const start = c * chunkSize;
    const chunk = params.drafts.slice(start, start + chunkSize);
    const contextSegs = params.drafts.slice(Math.max(0, start - contextWindow), start);

    params.onProgress?.({
      completed: start,
      total: params.drafts.length,
      message: `演出注釈中 (${c + 1}/${totalChunks} チャンク: #${chunk[0].id}〜#${chunk[chunk.length - 1].id})`,
    });

    const contextText =
      contextSegs.length > 0
        ? contextSegs
            .map((s) => {
              const prevAnn = annotations.get(s.id);
              const sp = prevAnn?.speakerId ?? narrator.id;
              return `#${s.id} [${s.type}/${sp}] ${s.displayText}`;
            })
            .join("\n")
        : "（冒頭）";

    const targetText = chunk
      .map((s) => `#${s.id} [${s.type}${s.isParagraphEnd ? "/段落末" : ""}] ${s.displayText}`)
      .join("\n");

    const userPrompt = [
      `作品: ${params.title}（${params.author}）`,
      `登録済み話者:\n${speakerListText}`,
      "",
      `直前の文脈:\n${contextText}`,
      "",
      `今回演出を決めるセグメント:\n${targetText}`,
    ].join("\n");

    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    let parsedChunk: Map<number, z.infer<typeof RawAnnotationSchema>> | null = null;
    let lastErrMsg = "";

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const targetModel = params.llm.resolveModel("script", params.model);
        const chunkIds = new Set(chunk.map((s) => s.id));
        const firstChunkId = chunk[0].id;
        const res = await params.llm.chatJson({
          task: "script",
          model: params.model,
          messages,
          schemaName: "script_annotations",
          jsonSchema: annotateJsonSchema,
          temperature: 0.2,
          numCtx,
          signal: params.signal,
          onStreamProgress: (p) => {
            if (p.stage === "prefill") {
              params.onProgress?.({
                completed: start,
                total: params.drafts.length,
                message: `演出注釈中 (${c + 1}/${totalChunks}, ${targetModel}): 文脈を読み込み中... (${p.elapsedSec}秒)`,
              });
              return;
            }
            let maxOffset = 0;
            let patchCount = 0;
            for (const m of p.accumulatedText.matchAll(/"id"\s*:\s*(\d+)/g)) {
              const id = Number(m[1]);
              if (chunkIds.has(id)) {
                patchCount++;
                maxOffset = Math.max(maxOffset, id - firstChunkId + 1);
              }
            }
            const speedPart = p.tokensPerSec ? ` / ${p.tokensPerSec} tok/s` : "";
            params.onProgress?.({
              completed: Math.min(params.drafts.length, start + maxOffset),
              total: params.drafts.length,
              message: `演出注釈中 (${c + 1}/${totalChunks}, ${targetModel}): 演出パッチ ${patchCount}件生成 (${p.chars}文字${speedPart} / ${p.elapsedSec}秒)`,
            });
          },
        });
        usedModel = res.model;
        const parsed = AnnotateChunkResponseSchema.parse(res.data);
        parsedChunk = new Map(parsed.annotations.map((a) => [a.id, a]));
        break;
      } catch (err) {
        if (params.signal?.aborted) throw err;
        lastErrMsg = err instanceof Error ? err.message : String(err);
        console.error(
          `[script_annotator] chunk ${c + 1}/${totalChunks} attempt ${attempt + 1} failed: ${lastErrMsg}`,
        );
        messages.push({
          role: "user",
          content: `前回の出力にエラーがありました (${lastErrMsg})。有効な JSON {"annotations":[...]} のみを返してください。`,
        });
      }
    }

    if (!parsedChunk) {
      warnings.push(
        `チャンク ${c + 1} (#${chunk[0].id}〜#${chunk[chunk.length - 1].id}) のLLM演出注釈に失敗したため既定値へフォールバックしました: ${lastErrMsg}`,
      );
    }

    for (const seg of chunk) {
      const defaultPause = computeDefaultPauseAfterMs(seg);
      const raw = parsedChunk?.get(seg.id);
      if (!raw) {
        if (parsedChunk && seg.type === "dialogue") {
          warnings.push(
            `#${seg.id}: 会話セグメントの注釈が省略されたため "${narrator.id}" にフォールバックしました`,
          );
        }
        annotations.set(seg.id, {
          id: seg.id,
          speakerId: narrator.id,
          instructions: narrator.defaultInstructions,
          pauseAfterMs: defaultPause,
        });
        continue;
      }

      const resolved = resolveSpeakerId(raw.speakerId, seg.type, params.speakers, narrator.id);
      if (resolved.warning) {
        warnings.push(`#${seg.id}: ${resolved.warning}`);
      }
      const speakerObj =
        params.speakers.find((s) => s.id === resolved.speakerId) ?? narrator;

      annotations.set(seg.id, {
        id: seg.id,
        speakerId: resolved.speakerId,
        instructions: raw.instructions?.trim() || speakerObj.defaultInstructions,
        pauseAfterMs:
          raw.pauseAfterMs !== undefined
            ? Math.min(5000, Math.max(0, raw.pauseAfterMs))
            : defaultPause,
        emotionTag: normalizeEmotionTag(raw.emotionTag),
      });
    }
  }

  params.onProgress?.({
    completed: params.drafts.length,
    total: params.drafts.length,
    message: `演出注釈完了 (${params.drafts.length} セグメント)`,
  });

  return { model: usedModel, annotations, warnings };
}
