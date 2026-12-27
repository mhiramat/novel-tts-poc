import type { RubyEntry } from "../types.js";

export interface DraftSegment {
  id: number;
  type: "narration" | "dialogue";
  displayText: string;
  baseTtsText: string;
  inlineRubies: RubyEntry[];
  isParagraphEnd: boolean;
}

export interface SplitOptions {
  targetMinChars?: number;
  targetMaxChars?: number;
  hardMaxChars?: number;
}

// 青空文庫・ローカルテキストプラグインが出力するインラインルビ: 漢字語/英字語(ひらがな/カタカナ)
const INLINE_RUBY_RE = /([\u3400-\u4DBF\u4E00-\u9FFF々〆ヶヵ]+)\(([ぁ-んァ-ヶー・]+)\)/g;

const OPEN_TO_CLOSE: Record<string, string> = {
  "「": "」",
  "『": "』",
};

export function hiraganaToKatakana(str: string): string {
  return str.replace(/[\u3041-\u3096]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 0x60),
  );
}

/**
 * インラインルビ "漢字(よみ)" を剥がして原文テキストへ戻し、同時にルビ対応表を抽出する。
 */
export function stripInlineRubies(text: string): {
  cleanText: string;
  rubies: RubyEntry[];
} {
  const map = new Map<string, string>();
  const cleanText = text.replace(INLINE_RUBY_RE, (_m, surface: string, reading: string) => {
    if (!map.has(surface)) {
      map.set(surface, reading);
    }
    return surface;
  });
  const rubies: RubyEntry[] = [...map.entries()].map(([surface, reading]) => ({
    surface,
    reading,
  }));
  return { cleanText, rubies };
}

/**
 * 会話文の先頭・末尾のカギ括弧を取り除き、TTS 向けのベース本文を作る。
 */
export function stripOuterDialogueQuotes(text: string): string {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("「") && trimmed.endsWith("」")) ||
    (trimmed.startsWith("『") && trimmed.endsWith("』"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith("「") || trimmed.startsWith("『")) {
    return trimmed.slice(1).trim();
  }
  if (trimmed.endsWith("」") || trimmed.endsWith("』")) {
    return trimmed.slice(0, -1).trim();
  }
  return trimmed;
}

interface RawPiece {
  type: "narration" | "dialogue";
  text: string;
  rubies: RubyEntry[];
}

/**
 * 1段落を地の文と会話文（「…」「『…』」）へ決定論的に分解する。
 * 原文の文字を1文字も欠落させず、複数段落に跨ぐ会話状態も引き継げる。
 */
function splitParagraphIntoPieces(
  line: string,
  state: { quoteStack: string[] },
): RawPiece[] {
  const pieces: RawPiece[] = [];
  let buf = "";
  let inQuote = state.quoteStack.length > 0;

  const flush = (type: "narration" | "dialogue") => {
    const trimmed = buf.trim();
    buf = "";
    if (!trimmed) return;
    const { cleanText, rubies } = stripInlineRubies(trimmed);
    if (!cleanText.trim()) return;
    pieces.push({ type, text: cleanText.trim(), rubies });
  };

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (!inQuote) {
      if (ch === "「" || ch === "『") {
        flush("narration");
        inQuote = true;
        state.quoteStack = [OPEN_TO_CLOSE[ch]];
        buf += ch;
      } else {
        buf += ch;
      }
    } else {
      buf += ch;
      if (ch === "「" || ch === "『") {
        state.quoteStack.push(OPEN_TO_CLOSE[ch]);
      } else if (ch === "」" || ch === "』") {
        const matchIdx = state.quoteStack.lastIndexOf(ch);
        if (matchIdx >= 0) {
          state.quoteStack.length = matchIdx;
          if (state.quoteStack.length === 0) {
            flush("dialogue");
            inQuote = false;
          }
        }
      }
    }
  }

  flush(inQuote ? "dialogue" : "narration");
  return pieces;
}

/**
 * テキストを文末記号（。！？）で分割する。末尾の閉じ括弧や空白は直前の文に吸着させる。
 */
function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    cur += ch;
    if (ch === "。" || ch === "！" || ch === "？" || ch === "!" || ch === "?") {
      // 連続する感嘆符・疑問符・閉じ括弧をまとめる
      while (i + 1 < text.length && /[。！？!?…」』）)]/.test(text[i + 1])) {
        i++;
        cur += text[i];
      }
      const trimmed = cur.trim();
      if (trimmed) sentences.push(trimmed);
      cur = "";
    }
  }
  const rem = cur.trim();
  if (rem) sentences.push(rem);
  return sentences;
}

/**
 * 1文が hardMaxChars を超える場合に、読点や空白を優先して自然な位置で分割する。
 */
function splitLongSentence(sentence: string, hardMaxChars: number): string[] {
  const safeMax = Math.max(10, Math.trunc(hardMaxChars));
  if (sentence.length <= safeMax) return [sentence];

  const chunks: string[] = [];
  let rest = sentence;
  while (rest.length > safeMax) {
    const window = rest.slice(0, safeMax);
    let cut = -1;
    // なるべく後半の読点・中黒・空白で切る
    const minCut = Math.floor(safeMax * 0.4);
    for (let i = window.length - 1; i >= minCut; i--) {
      if (/[、，,・\s]/.test(window[i])) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) {
      cut = safeMax;
    }
    // UTF-16 上位サロゲート中央での分断を防止
    if (cut > 1 && cut < rest.length) {
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        cut--;
      }
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

/**
 * 複数の文を targetMaxChars 以内に収まる 1〜2 文程度のチャンクへまとめる。
 */
function packSentences(
  text: string,
  targetMinChars: number,
  targetMaxChars: number,
  hardMaxChars: number,
): string[] {
  const atomicSentences = splitSentences(text).flatMap((s) =>
    splitLongSentence(s, hardMaxChars),
  );
  if (atomicSentences.length <= 1) return atomicSentences;

  const packed: string[] = [];
  let current = "";
  let sentenceCount = 0;

  for (const s of atomicSentences) {
    if (!current) {
      current = s;
      sentenceCount = 1;
      continue;
    }
    const combinedLen = current.length + s.length;
    if (
      combinedLen <= targetMaxChars &&
      (current.length < targetMinChars || sentenceCount < 2)
    ) {
      current += s;
      sentenceCount++;
    } else {
      packed.push(current);
      current = s;
      sentenceCount = 1;
    }
  }
  if (current) packed.push(current);
  return packed;
}

/**
 * エピソード本文(plainText)を決定論的にドラフトセグメント配列へ分割する。
 * 原文の言い換え・欠落を起こさず、後段のローカルLLM注釈パッチの対象を生成する。
 */
export function splitEpisodeIntoDraftSegments(
  plainText: string,
  options?: SplitOptions,
): DraftSegment[] {
  const hardMaxChars = Math.max(10, Math.trunc(options?.hardMaxChars ?? 180));
  const targetMaxChars = Math.max(10, Math.min(hardMaxChars, Math.trunc(options?.targetMaxChars ?? 140)));
  const targetMinChars = Math.max(1, Math.min(targetMaxChars, Math.trunc(options?.targetMinChars ?? 45)));

  const rawLines = plainText.split(/\r?\n/);
  const drafts: DraftSegment[] = [];
  let nextId = 1;
  const quoteState = { quoteStack: [] as string[] };

  for (const rawLine of rawLines) {
    const para = rawLine.trim();
    if (!para) {
      // 空行で未閉じ会話状態をリセット（段落誤結合を防止）
      quoteState.quoteStack = [];
      continue;
    }

    const pieces = splitParagraphIntoPieces(para, quoteState);
    for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
      const piece = pieces[pIdx];
      const isLastPieceOfPara = pIdx === pieces.length - 1;

      if (piece.type === "dialogue") {
        // 会話文は原則1発話=1セグメント。極端に長い場合のみ内部を分割する
        const inner = stripOuterDialogueQuotes(piece.text);
        if (!inner) continue;
        if (piece.text.length <= hardMaxChars) {
          drafts.push({
            id: nextId++,
            type: "dialogue",
            displayText: piece.text,
            baseTtsText: inner,
            inlineRubies: piece.rubies,
            isParagraphEnd: isLastPieceOfPara,
          });
        } else {
          const openQ = piece.text.startsWith("『")
            ? "『"
            : piece.text.startsWith("「")
              ? "「"
              : "";
          const closeQ = piece.text.endsWith("』")
            ? "』"
            : piece.text.endsWith("」")
              ? "」"
              : "";
          const parts = packSentences(inner, targetMinChars, targetMaxChars, hardMaxChars);
          parts.forEach((part, idx) => {
            const prefix = idx === 0 ? openQ : "";
            const suffix = idx === parts.length - 1 ? closeQ : "";
            drafts.push({
              id: nextId++,
              type: "dialogue",
              displayText: `${prefix}${part}${suffix}`,
              baseTtsText: part,
              inlineRubies: piece.rubies.filter((r) => part.includes(r.surface)),
              isParagraphEnd: isLastPieceOfPara && idx === parts.length - 1,
            });
          });
        }
      } else {
        const parts = packSentences(piece.text, targetMinChars, targetMaxChars, hardMaxChars);
        parts.forEach((part, idx) => {
          drafts.push({
            id: nextId++,
            type: "narration",
            displayText: part,
            baseTtsText: part,
            inlineRubies: piece.rubies.filter((r) => part.includes(r.surface)),
            isParagraphEnd: isLastPieceOfPara && idx === parts.length - 1,
          });
        });
      }
    }
  }

  return drafts;
}

/**
 * ルビ辞書エントリをカタカナ読みへ変換し、指定テキストへ安全に1パス適用する。
 * 既にカスタム読み辞書で置換対象となる語は除外して重複適用を避ける。
 */
export function applyRubyEntriesAsKatakana(
  text: string,
  rubies: RubyEntry[],
  skipSurfaces?: Set<string>,
): string {
  if (!text || rubies.length === 0) return text;

  const bySurface = new Map<string, string>();
  for (const r of rubies) {
    const surface = r.surface.trim();
    const reading = hiraganaToKatakana(r.reading.trim());
    if (!surface || !reading) continue;
    if (skipSurfaces?.has(surface)) continue;
    // 漢字を含まない語や同一表記は変換不要
    if (!/[\u4E00-\u9FFF々ヶヵ]/.test(surface) || surface === reading) continue;
    if (!bySurface.has(surface)) {
      bySurface.set(surface, reading);
    }
  }
  if (bySurface.size === 0) return text;

  const keys = [...bySurface.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "g",
  );
  return text.replace(pattern, (m) => bySurface.get(m) ?? m);
}
