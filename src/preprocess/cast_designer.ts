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

interface ExtractedCharacter {
  speakerId: string;
  name: string;
  attributes: string;
}

const RawExtractedCharacterSchema = z.object({
  speakerId: z.string().min(1),
  name: z.string().min(1),
  attributes: z.string().min(1),
});

const CharacterListResponseSchema = z.object({
  characters: z.array(RawExtractedCharacterSchema),
});

const CHARACTER_LIST_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["characters"],
  properties: {
    characters: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["speakerId", "name", "attributes"],
        properties: {
          speakerId: { type: "string" },
          name: { type: "string" },
          attributes: { type: "string" },
        },
      },
    },
  },
};

const VoiceDesignResponseSchema = z.object({
  voiceCaption: z.string().min(1),
  defaultInstructions: z.string().min(1),
  sampleText: z.string().min(1).optional(),
});

const VOICE_DESIGN_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["voiceCaption", "defaultInstructions", "sampleText"],
  properties: {
    voiceCaption: { type: "string" },
    defaultInstructions: { type: "string" },
    sampleText: { type: "string" },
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
 * 長文本文をローカルLLMのコンテキストとCPU prefill時間に収まるよう抜粋する。
 * 冒頭部分＋会話文を含む行を優先して残す。
 */
function buildExcerptForCastDesign(plainText: string, maxChars = 2800): string {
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

/**
 * Step 1: 本文から新規に追加すべき話者（人物名と簡潔な属性のみ）を軽量に洗い出す。
 */
async function extractNewCharacters(params: {
  llm: LocalLlmClient;
  title: string;
  author: string;
  plainText: string;
  existingSpeakers: SpeakerProfile[];
  model?: string;
  signal?: AbortSignal;
  onProgress?: (info: { completed: number; total: number; message: string }) => void;
}): Promise<{ model: string; characters: ExtractedCharacter[] }> {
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
  const targetModel = params.llm.resolveModel("cast", params.model);

  const systemPrompt = [
    "あなたは日本語小説の登場人物抽出アシスタントです。",
    "本文から朗読に必要な話者（ナレーターとセリフのある主要登場人物）を洗い出し、speakerId・名前・簡潔な属性だけをJSONで返してください。",
    "",
    "ルール:",
    "1. 出力は必ず指定JSONスキーマ {\"characters\":[...]} に厳密に従うこと。",
    "2. speakerId は半角小文字英数字・ハイフン・アンダースコアのみ（例: narrator, melos, king）。",
    "3. 既存登録済み話者と同じ人物は含めないこと（新規話者のみ出力）。",
    "4. ナレーター(speakerId: \"narrator\")が未登録なら必ず含めること。",
    "5. attributes は性別・年齢層・性格・立場を30〜50文字程度で簡潔に要約すること。",
    "6. セリフのないモブは省き、最大6名程度までに絞ること。",
  ].join("\n");

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        `作品タイトル: ${params.title}`,
        `作者: ${params.author}`,
        `既存登録済み話者:\n${existingSummary}`,
        "",
        `本文:\n${excerpt}`,
      ].join("\n"),
    },
  ];

  let lastError: unknown;
  let usedModel = targetModel;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await params.llm.chatJson({
        task: "cast",
        model: params.model,
        messages,
        schemaName: "character_extraction",
        jsonSchema: CHARACTER_LIST_JSON_SCHEMA,
        temperature: 0.2,
        numCtx: 4096,
        signal: params.signal,
        onStreamProgress: (p) => {
          if (p.stage === "prefill") {
            params.onProgress?.({
              completed: 0,
              total: 1,
              message: `[Step 1/2] 登場人物を抽出中 (${targetModel}): 本文を読み込み中... (${p.elapsedSec}秒)`,
            });
            return;
          }
          const names = extractPartialNames(p.accumulatedText);
          const namesPart = names.length > 0 ? ` [${names.join("・")}]` : "";
          const speedPart = p.tokensPerSec ? ` / ${p.tokensPerSec} tok/s` : "";
          params.onProgress?.({
            completed: 0,
            total: 1,
            message: `[Step 1/2] 登場人物を抽出中 (${targetModel})${namesPart} (${p.chars}文字${speedPart} / ${p.elapsedSec}秒)`,
          });
        },
      });
      usedModel = res.model;
      const parsed = CharacterListResponseSchema.parse(res.data);

      const usedIds = new Set(existingIds);
      const characters: ExtractedCharacter[] = [];
      let fallbackIdx = 1;

      for (const item of parsed.characters) {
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

        characters.push({
          speakerId,
          name: cleanName,
          attributes: item.attributes.trim(),
        });
      }

      if (!hasNarrator && !characters.some((c) => c.speakerId === "narrator")) {
        characters.unshift({
          speakerId: "narrator",
          name: "ナレーター",
          attributes: "物語全体を落ち着いて語る語り手",
        });
      }

      return { model: usedModel, characters };
    } catch (err) {
      if (params.signal?.aborted) throw err;
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cast_designer:step1] attempt ${attempt + 1} failed: ${msg}`);
      messages.push({
        role: "user",
        content: `前回の出力にエラーがありました (${msg})。必ず有効な JSON オブジェクト {"characters":[...]} のみを返してください。`,
      });
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("ローカルLLMによる登場人物抽出に失敗しました。");
}

/**
 * Step 2: 抽出済みの人物サマリのみを使い、1人ずつ軽量に声質描写と基本口調を設計する。
 * 本文全文を再投入しないため prefill が非常に短く、1人ごとに明確な進捗を報告できる。
 */
async function designSingleVoice(params: {
  llm: LocalLlmClient;
  title: string;
  author: string;
  target: ExtractedCharacter;
  allCharacterSummary: string;
  stepIndex: number;
  totalTargets: number;
  model?: string;
  signal?: AbortSignal;
  onProgress?: (info: { completed: number; total: number; message: string }) => void;
}): Promise<{ model: string; designed: DesignedSpeaker }> {
  const targetModel = params.llm.resolveModel("cast", params.model);
  const progressTotal = 1 + params.totalTargets;
  const progressDone = 1 + params.stepIndex;

  const systemPrompt = [
    "あなたは日本語朗読TTS（Irodori-TTS）の声質デザイナーです。",
    "指定された1名の登場人物について、声質描写(voiceCaption)・基本口調(defaultInstructions)・試聴用サンプル文(sampleText)をJSONで返してください。",
    "",
    "ルール:",
    "1. 実在の人物の声を模倣する表現は絶対に使わないこと。",
    "2. voiceCaption は性別・年齢層・声の高さ・質感・雰囲気を日本語で40〜80文字程度に記述すること。",
    "3. defaultInstructions は基本的な話し方・テンポ・感情の傾向を日本語で20〜50文字程度に記述すること。",
    "4. sampleText はその人物らしい自然な日本語1〜2文（25〜55文字程度）にすること。",
    "5. 他の登場人物と声の個性が被りすぎないよう配慮すること。",
  ].join("\n");

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        `作品: ${params.title}（${params.author}）`,
        `作品内の全キャスト一覧:\n${params.allCharacterSummary}`,
        "",
        `今回設計する話者:`,
        `- speakerId: ${params.target.speakerId}`,
        `- 名前: ${params.target.name}`,
        `- 属性: ${params.target.attributes}`,
      ].join("\n"),
    },
  ];

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await params.llm.chatJson({
        task: "cast",
        model: params.model,
        messages,
        schemaName: "single_voice_design",
        jsonSchema: VOICE_DESIGN_JSON_SCHEMA,
        temperature: 0.3,
        numCtx: 2048,
        signal: params.signal,
        onStreamProgress: (p) => {
          const prefix = `[Step 2/2] 声質設計中 (${params.stepIndex + 1}/${params.totalTargets}: ${params.target.name})`;
          if (p.stage === "prefill") {
            params.onProgress?.({
              completed: progressDone,
              total: progressTotal,
              message: `${prefix} 準備中... (${p.elapsedSec}秒)`,
            });
            return;
          }
          const speedPart = p.tokensPerSec ? ` / ${p.tokensPerSec} tok/s` : "";
          params.onProgress?.({
            completed: progressDone,
            total: progressTotal,
            message: `${prefix} 生成中 (${p.chars}文字${speedPart} / ${p.elapsedSec}秒)`,
          });
        },
      });
      const parsed = VoiceDesignResponseSchema.parse(res.data);
      return {
        model: res.model,
        designed: {
          speakerId: params.target.speakerId,
          name: params.target.name,
          attributes: params.target.attributes,
          voiceCaption: parsed.voiceCaption.trim(),
          defaultInstructions: parsed.defaultInstructions.trim(),
          sampleText:
            parsed.sampleText?.trim() ||
            (params.target.speakerId === "narrator"
              ? `これから、${params.title}を読み上げます。`
              : `私は${params.target.name}だ。よろしく頼む。`),
        },
      };
    } catch (err) {
      if (params.signal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[cast_designer:step2:${params.target.speakerId}] attempt ${attempt + 1} failed: ${msg}`,
      );
      messages.push({
        role: "user",
        content: `前回の出力にエラーがありました (${msg})。必ず有効なJSON {"voiceCaption":"...","defaultInstructions":"...","sampleText":"..."} のみを返してください。`,
      });
    }
  }

  // 個別キャラの設計失敗時は安全な既定声質へフォールバックして全体を継続
  return {
    model: targetModel,
    designed: {
      speakerId: params.target.speakerId,
      name: params.target.name,
      attributes: params.target.attributes,
      voiceCaption:
        params.target.speakerId === "narrator"
          ? "落ち着いた中音域の穏やかな声。明瞭で聞き取りやすい。"
          : `${params.target.attributes}を思わせる自然な日本語の声。`,
      defaultInstructions:
        params.target.speakerId === "narrator"
          ? "物語の情景が伝わるよう、落ち着いたテンポで丁寧に朗読する。"
          : "自然な抑揚と感情を込めて話す。",
      sampleText:
        params.target.speakerId === "narrator"
          ? `これから、${params.title}を読み上げます。`
          : `こんにちは、${params.target.name}です。`,
    },
  };
}

/**
 * 2段階方式でキャスト設計を行う:
 *   Step 1: 本文から登場人物リスト（名前・属性）のみを軽量抽出
 *   Step 2: 各登場人物ごとに短いコンテキスト(numCtx=2048)で1人ずつ声質設計
 */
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
  // Step 1: 登場人物リスト抽出
  const step1 = await extractNewCharacters(params);
  if (step1.characters.length === 0) {
    params.onProgress?.({
      completed: 1,
      total: 1,
      message: "新規に追加する登場人物はありません（既存キャストを再利用）",
    });
    return { model: step1.model, newSpeakers: [] };
  }

  const totalSteps = 1 + step1.characters.length;
  params.onProgress?.({
    completed: 1,
    total: totalSteps,
    message: `[Step 1/2] 抽出完了 (${step1.characters.map((c) => c.name).join("・")}) → 声質設計を開始`,
  });

  const allCharacterSummary = [
    ...params.existingSpeakers.map((s) => `- ${s.id}: ${s.name}（${s.attributes}）`),
    ...step1.characters.map((c) => `- ${c.speakerId}: ${c.name}（${c.attributes}）`),
  ].join("\n");

  // Step 2: 1人ずつ軽量コンテキストで声質設計
  const newSpeakers: DesignedSpeaker[] = [];
  let usedModel = step1.model;

  for (let i = 0; i < step1.characters.length; i++) {
    if (params.signal?.aborted) {
      throw params.signal.reason ?? new Error("キャスト設計がキャンセルされました");
    }
    const target = step1.characters[i];
    const step2 = await designSingleVoice({
      llm: params.llm,
      title: params.title,
      author: params.author,
      target,
      allCharacterSummary,
      stepIndex: i,
      totalTargets: step1.characters.length,
      model: params.model,
      signal: params.signal,
      onProgress: params.onProgress,
    });
    usedModel = step2.model;
    newSpeakers.push(step2.designed);
  }

  params.onProgress?.({
    completed: totalSteps,
    total: totalSteps,
    message: `キャスト設計完了 (${newSpeakers.map((s) => s.name).join("・")})`,
  });

  return { model: usedModel, newSpeakers };
}
