import { z } from "zod";
import type { LocalLlmClient } from "../llm/client.js";
import type { ReadingDictScope, SpeakerProfile } from "../types.js";
import type { DraftSegment } from "./splitter.js";

export interface ReadingPatch {
  surface: string;
  reading: string;
  suggestedScope: ReadingDictScope;
  note?: string;
}

export interface SegmentAnnotation {
  id: number;
  speakerId: string;
  instructions: string;
  pauseAfterMs: number;
  emotionTag?: string;
  readingPatches: ReadingPatch[];
}

const RawPatchSchema = z.object({
  surface: z.string().min(1),
  reading: z.string().min(1),
  suggestedScope: z.enum(["work", "author", "global"]).optional(),
  note: z.string().optional(),
});

const RawAnnotationSchema = z.object({
  id: z.number().int().positive(),
  speakerId: z.string().min(1),
  instructions: z.string().optional().default(""),
  pauseAfterMs: z.number().int().min(0).max(5000).optional(),
  emotionTag: z.string().optional(),
  readingPatches: z.array(RawPatchSchema).optional().default([]),
});

const AnnotateChunkResponseSchema = z.object({
  annotations: z.array(RawAnnotationSchema),
});

const ANNOTATE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["annotations"],
  properties: {
    annotations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "speakerId", "instructions", "pauseAfterMs"],
        properties: {
          id: { type: "integer" },
          speakerId: { type: "string" },
          instructions: { type: "string" },
          pauseAfterMs: { type: "integer" },
          emotionTag: { type: "string" },
          readingPatches: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["surface", "reading"],
              properties: {
                surface: { type: "string" },
                reading: { type: "string" },
                suggestedScope: { type: "string", enum: ["work", "author", "global"] },
                note: { type: "string" },
              },
            },
          },
        },
      },
    },
  },
};

const ALLOWED_INLINE_TAGS = new Set([
  "[笑い]",
  "[pause]",
  "[soft breathy giggle]",
  "[sharp gasp]",
]);

function normalizeEmotionTag(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (ALLOWED_INLINE_TAGS.has(trimmed)) return trimmed;
  return undefined;
}

function resolveSpeakerId(
  rawSpeakerId: string,
  segType: "narration" | "dialogue",
  speakers: SpeakerProfile[],
  narratorId: string,
): { speakerId: string; warning?: string } {
  if (segType === "narration") {
    return { speakerId: narratorId };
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

export async function annotateDraftSegmentsWithLocalLlm(params: {
  llm: LocalLlmClient;
  title: string;
  author: string;
  speakers: SpeakerProfile[];
  drafts: DraftSegment[];
  knownDictSurfaces: string[];
  chunkSize?: number;
  model?: string;
  signal?: AbortSignal;
  onProgress?: (info: { completed: number; total: number; message: string }) => void;
}): Promise<{
  model: string;
  annotations: Map<number, SegmentAnnotation>;
  warnings: string[];
}> {
  const chunkSize = Math.max(1, params.chunkSize ?? 6);
  const narrator =
    params.speakers.find((s) => s.id === "narrator") ?? params.speakers[0];
  if (!narrator) {
    throw new Error("登録済み話者が存在しません。先にキャスト設計を行ってください。");
  }

  const speakerListText = params.speakers
    .map((s) => `- ${s.id}: ${s.name}（${s.attributes}）`)
    .join("\n");

  const dictHint =
    params.knownDictSurfaces.length > 0
      ? params.knownDictSurfaces.slice(0, 60).join("、")
      : "なし";

  const systemPrompt = [
    "あなたは日本語小説の朗読演出・台本注釈アシスタントです。",
    "既に分割された各セグメント（id, type, text）に対して、発話者・演技指示・ポーズ長・難読語読み補正パッチのみを JSON で返してください。",
    "",
    "ルール:",
    "1. 対象チャンクの全セグメント id について漏れなく1件ずつ annotations に含めること。",
    `2. type="narration" の speakerId は必ず "${narrator.id}" にすること。`,
    "3. type=\"dialogue\" は文脈から発話者を特定し、登録済み話者の speakerId のいずれかを指定すること。",
    "4. instructions はそのセグメントの感情・トーン・話速を簡潔な日本語で指定すること（例: 落ち着いて情景を描写する / 怒りを込めて力強く言う）。",
    "5. pauseAfterMs は通常 300、場面転換・段落末・余韻は 600〜800 程度にすること。",
    "6. emotionTag は本当に必要な箇所だけ [笑い] / [pause] / [soft breathy giggle] / [sharp gasp] から選び、不要なら空文字または省略すること。",
    "7. readingPatches は、TTSが誤読しそうな難読漢字・古語・作者特有の表記ゆれがある場合のみ含め、漢字部分の読みはカタカナ表記にすること（例: 石工→イシク, 間近か→マヂカ）。一般的な語や既存辞書にある語は不要。",
    "8. 原文の書き換えはせず、パッチ形式のみを返すこと。",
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
    const contextSegs = params.drafts.slice(Math.max(0, start - 3), start);

    params.onProgress?.({
      completed: start,
      total: params.drafts.length,
      message: `台本注釈中 (${c + 1}/${totalChunks} チャンク: #${chunk[0].id}〜#${chunk[chunk.length - 1].id})`,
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
      `既存辞書登録済みの語（再提案不要）: ${dictHint}`,
      "",
      `直前の文脈:\n${contextText}`,
      "",
      `今回注釈するセグメント:\n${targetText}`,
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
        const res = await params.llm.chatJson({
          task: "script",
          model: params.model,
          messages,
          schemaName: "script_annotations",
          jsonSchema: ANNOTATE_JSON_SCHEMA,
          temperature: 0.2,
          signal: params.signal,
          onStreamProgress: (p) => {
            if (p.stage === "prefill") {
              params.onProgress?.({
                completed: start,
                total: params.drafts.length,
                message: `台本注釈中 (${c + 1}/${totalChunks}, ${targetModel}): 文脈を読み込み中... (${p.elapsedSec}秒)`,
              });
              return;
            }
            const seenIds = new Set<number>();
            for (const m of p.accumulatedText.matchAll(/"id"\s*:\s*(\d+)/g)) {
              const id = Number(m[1]);
              if (chunkIds.has(id)) seenIds.add(id);
            }
            const speedPart = p.tokensPerSec ? ` / ${p.tokensPerSec} tok/s` : "";
            params.onProgress?.({
              completed: Math.min(params.drafts.length, start + seenIds.size),
              total: params.drafts.length,
              message: `台本注釈中 (${c + 1}/${totalChunks}, ${targetModel}): ${seenIds.size}/${chunk.length}件生成 (${p.chars}文字${speedPart} / ${p.elapsedSec}秒)`,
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
          content: `前回の出力にエラーがありました (${lastErrMsg})。対象 id (${chunk.map((s) => s.id).join(", ")}) を含む有効な JSON {"annotations":[...]} のみを返してください。`,
        });
      }
    }

    if (!parsedChunk) {
      warnings.push(
        `チャンク ${c + 1} (#${chunk[0].id}〜#${chunk[chunk.length - 1].id}) のLLM注釈に失敗したため既定値へフォールバックしました: ${lastErrMsg}`,
      );
    }

    for (const seg of chunk) {
      const raw = parsedChunk?.get(seg.id);
      if (!raw) {
        const fallbackSpeaker = narrator;
        annotations.set(seg.id, {
          id: seg.id,
          speakerId: fallbackSpeaker.id,
          instructions: fallbackSpeaker.defaultInstructions,
          pauseAfterMs: seg.isParagraphEnd ? 600 : 300,
          readingPatches: [],
        });
        continue;
      }

      const resolved = resolveSpeakerId(raw.speakerId, seg.type, params.speakers, narrator.id);
      if (resolved.warning) {
        warnings.push(`#${seg.id}: ${resolved.warning}`);
      }
      const speakerObj =
        params.speakers.find((s) => s.id === resolved.speakerId) ?? narrator;

      const patches: ReadingPatch[] = (raw.readingPatches ?? [])
        .map((p) => ({
          surface: p.surface.trim(),
          reading: p.reading.trim(),
          suggestedScope: (p.suggestedScope ?? "work") as ReadingDictScope,
          note: p.note?.trim() || undefined,
        }))
        .filter((p) => p.surface && p.reading && p.surface !== p.reading && seg.displayText.includes(p.surface));

      annotations.set(seg.id, {
        id: seg.id,
        speakerId: resolved.speakerId,
        instructions: raw.instructions?.trim() || speakerObj.defaultInstructions,
        pauseAfterMs:
          raw.pauseAfterMs !== undefined
            ? Math.min(5000, Math.max(0, raw.pauseAfterMs))
            : seg.isParagraphEnd
              ? 600
              : 300,
        emotionTag: normalizeEmotionTag(raw.emotionTag),
        readingPatches: patches,
      });
    }
  }

  params.onProgress?.({
    completed: params.drafts.length,
    total: params.drafts.length,
    message: `台本注釈完了 (${params.drafts.length} セグメント)`,
  });

  return { model: usedModel, annotations, warnings };
}
