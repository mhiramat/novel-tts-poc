import { z } from "zod";
import type { LocalLlmClient } from "../llm/client.js";
import type { SpeakerProfile } from "../types.js";

export interface DesignedSpeaker {
  speakerId: string;
  name: string;
  attributes: string;
  voiceCaption: string;
  defaultInstructions: string;
  sampleText: string;
}

const RawSpeakerSchema = z.object({
  speakerId: z.string().min(1),
  name: z.string().min(1),
  attributes: z.string().min(1),
  voiceCaption: z.string().min(1),
  defaultInstructions: z.string().min(1),
  sampleText: z.string().min(1).optional(),
});

const CastResponseSchema = z.object({
  speakers: z.array(RawSpeakerSchema),
});

const CAST_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["speakers"],
  properties: {
    speakers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "speakerId",
          "name",
          "attributes",
          "voiceCaption",
          "defaultInstructions",
          "sampleText",
        ],
        properties: {
          speakerId: { type: "string" },
          name: { type: "string" },
          attributes: { type: "string" },
          voiceCaption: { type: "string" },
          defaultInstructions: { type: "string" },
          sampleText: { type: "string" },
        },
      },
    },
  },
};

function sanitizeSpeakerId(raw: string, usedIds: Set<string>, fallbackIdx: number): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  let candidate = normalized || `char_${fallbackIdx}`;
  if (!/^[a-z0-9_-]+$/.test(candidate)) {
    candidate = `char_${fallbackIdx}`;
  }
  let suffix = 2;
  const base = candidate;
  while (usedIds.has(candidate)) {
    candidate = `${base}_${suffix++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

/**
 * 長文本文をローカルLLMのコンテキストと処理時間に収まるよう抜粋する。
 * 冒頭部分＋会話文を含む行を優先して残す。
 */
function buildExcerptForCastDesign(plainText: string, maxChars = 4200): string {
  if (plainText.length <= maxChars) return plainText;

  const headLen = Math.floor(maxChars * 0.55);
  const head = plainText.slice(0, headLen);
  const restLines = plainText
    .slice(headLen)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const selected: string[] = [];
  let budget = maxChars - headLen - 40;
  for (const line of restLines) {
    if (line.includes("「") || line.includes("『")) {
      if (line.length + 1 <= budget) {
        selected.push(line);
        budget -= line.length + 1;
      }
    }
    if (budget <= 120) break;
  }

  if (selected.length === 0) {
    return `${head}\n...(省略)...`;
  }
  return `${head}\n...(中略・会話抜粋)...\n${selected.join("\n")}`;
}

function extractPartialNames(jsonText: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const re = /"name"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g;
  for (const m of jsonText.matchAll(re)) {
    const val = m[1].trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      names.push(val);
    }
  }
  return names;
}

export async function designCastWithLocalLlm(params: {
  llm: LocalLlmClient;
  title: string;
  author: string;
  plainText: string;
  existingSpeakers: SpeakerProfile[];
  model?: string;
  signal?: AbortSignal;
  onProgress?: (info: { completed: number; total: number; message: string }) => void;
}): Promise<{ model: string; newSpeakers: DesignedSpeaker[] }> {
  const existingIds = new Set(params.existingSpeakers.map((s) => s.id));
  const existingNames = new Set(params.existingSpeakers.map((s) => s.name));
  const hasNarrator = existingIds.has("narrator");

  const existingSummary =
    params.existingSpeakers.length > 0
      ? params.existingSpeakers
          .map((s) => `- ${s.id}: ${s.name} (${s.attributes})`)
          .join("\n")
      : "なし";

  const excerpt = buildExcerptForCastDesign(params.plainText);

  const systemPrompt = [
    "あなたは日本語小説の朗読キャスト設計担当です。",
    "与えられた小説本文から、読み上げに必要な話者（ナレーターと会話のある主要登場人物）を抽出し、TTS向けの声質描写(voiceCaption)と基本口調(defaultInstructions)を設計してください。",
    "",
    "ルール:",
    "1. 出力は必ず指定のJSONスキーマに厳密に従うこと。",
    "2. speakerId は半角小文字英数字・ハイフン・アンダースコアのみ（例: narrator, melos, king）。",
    "3. 既存登録済み話者と同じ人物は speakers 配列に含めないこと（新規に追加が必要な話者のみ出力する）。",
    "4. ナレーター(speakerId: \"narrator\")が未登録の場合は必ず含めること。",
    "5. voiceCaption は実在人物の模倣をせず、性別・年齢層・声の高さ・質感・雰囲気を日本語で簡潔に記述すること。",
    "6. sampleText はその人物らしい自然な日本語1〜2文（25〜60文字程度）にすること。",
    "7. セリフのない背景人物やモブは増やしすぎず、最大6名程度までに絞ること。",
  ].join("\n");

  const baseUserPrompt = [
    `作品タイトル: ${params.title}`,
    `作者: ${params.author}`,
    `既存登録済み話者:\n${existingSummary}`,
    "",
    `本文:\n${excerpt}`,
  ].join("\n");

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    { role: "user", content: baseUserPrompt },
  ];

  let lastError: unknown;
  let usedModel = params.llm.resolveModel("cast", params.model);

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const targetModel = params.llm.resolveModel("cast", params.model);
      const res = await params.llm.chatJson({
        task: "cast",
        model: params.model,
        messages,
        schemaName: "cast_design",
        jsonSchema: CAST_JSON_SCHEMA,
        temperature: 0.25,
        signal: params.signal,
        onStreamProgress: (p) => {
          if (p.stage === "prefill") {
            params.onProgress?.({
              completed: 0,
              total: 1,
              message: `キャスト設計中 (${targetModel}): 本文を読み込み中... (${p.elapsedSec}秒)`,
            });
            return;
          }
          const names = extractPartialNames(p.accumulatedText);
          const namesPart = names.length > 0 ? ` [${names.join("・")}]` : "";
          const speedPart = p.tokensPerSec ? ` / ${p.tokensPerSec} tok/s` : "";
          params.onProgress?.({
            completed: 0,
            total: 1,
            message: `キャスト設計中 (${targetModel}): 生成中${namesPart} (${p.chars}文字${speedPart} / ${p.elapsedSec}秒)`,
          });
        },
      });
      usedModel = res.model;
      const parsed = CastResponseSchema.parse(res.data);

      const usedIds = new Set(existingIds);
      const newSpeakers: DesignedSpeaker[] = [];
      let fallbackIdx = 1;

      for (const item of parsed.speakers) {
        const cleanName = item.name.trim();
        if (existingNames.has(cleanName)) continue;

        let speakerId: string;
        if (item.speakerId.trim().toLowerCase() === "narrator") {
          if (usedIds.has("narrator")) continue;
          speakerId = "narrator";
          usedIds.add("narrator");
        } else {
          speakerId = sanitizeSpeakerId(item.speakerId, usedIds, fallbackIdx++);
        }

        newSpeakers.push({
          speakerId,
          name: cleanName,
          attributes: item.attributes.trim(),
          voiceCaption: item.voiceCaption.trim(),
          defaultInstructions: item.defaultInstructions.trim(),
          sampleText:
            item.sampleText?.trim() ||
            (speakerId === "narrator"
              ? `これから、${params.title}を読み上げます。`
              : "こんにちは。よろしく頼むよ。"),
        });
      }

      if (!hasNarrator && !newSpeakers.some((s) => s.speakerId === "narrator")) {
        newSpeakers.unshift({
          speakerId: "narrator",
          name: "ナレーター",
          attributes: "物語全体を落ち着いて語る語り手",
          voiceCaption: "落ち着いた中音域の穏やかな声。明瞭で聞き取りやすい。",
          defaultInstructions: "物語の情景が伝わるよう、落ち着いたテンポで丁寧に朗読する。",
          sampleText: `これから、${params.title}を読み上げます。`,
        });
      }

      return { model: usedModel, newSpeakers };
    } catch (err) {
      if (params.signal?.aborted) throw err;
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cast_designer] attempt ${attempt + 1} failed: ${msg}`);
      messages.push({
        role: "user",
        content: `前回の出力にエラーがありました (${msg})。必ず有効な JSON オブジェクト {"speakers":[...]} のみを返してください。`,
      });
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("ローカルLLMによるキャスト設計に失敗しました。");
}
