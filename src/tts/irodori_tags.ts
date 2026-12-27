/**
 * Irodori-TTS v5 公式サポートタグ仕様に基づくバリデータ・サニタイザ
 *
 * 仕様要点 (Aratako/Irodori-TTS docs/inference.md):
 * 1. Scoped tags (<tag>...</tag>) は以下の固定7種のみ存在する。
 *    それ以外の <...> は文字通り読み上げられるか無視され、開きタグには閉じタグが必要。
 * 2. Free-form tags ([...]) は英語・小文字の短い記述のみ機能する。
 *    "[笑い]" など日本語や非ASCII文字を含む [...] はタグと認識されずそのまま発話されてしまう。
 */

export const IRODORI_SCOPED_TAGS = [
  "soft",
  "whisper",
  "slow",
  "fast",
  "forceful",
  "emphasis",
  "stress",
] as const;

export type IrodoriScopedTag = (typeof IRODORI_SCOPED_TAGS)[number];

const VALID_SCOPED_TAG_SET = new Set<string>(IRODORI_SCOPED_TAGS);

/**
 * Irodori-TTS v5 が認識できる英語 free-form タグの中身パターン。
 * 英字で始まり、英小文字・カンマ・スペース・ハイフン・アポストロフィのみで構成される短い記述のみ許可する。
 */
const VALID_FREEFORM_TAG_INNER_RE = /^[A-Za-z][A-Za-z ,'-]{0,79}$/;

/**
 * 保存・編集用の ttsText から、旧仕様で混入した "[笑い]" 等の非対応日本語角括弧タグや
 * 未サポートの <...> 擬似タグを取り除く（有効な英語タグや <whisper> 等は保持）。
 */
export function cleanUnsupportedTagsFromTtsText(rawText: string): string {
  if (!rawText) return "";

  // 1. [...] の検査: 非ASCII文字（[笑い] 等）・空・数字のみの角括弧タグを除去
  let out = rawText.replace(/\[([^\]]*)\]/g, (_full, innerRaw: string) => {
    const inner = innerRaw.trim();
    if (!inner) return "";
    if (!VALID_FREEFORM_TAG_INNER_RE.test(inner)) {
      return "";
    }
    return `[${inner.toLowerCase().replace(/\s+/g, " ")}]`;
  });

  // 2. <...> タグの検査: 属性付き SSML 擬似タグ (<break time="500ms"/> 等) も含め固定7種以外は除去
  out = out.replace(
    /<\s*(\/?)\s*([A-Za-z0-9_\u3040-\u9FFF-]+)(?:\s+[^<>]*?)?\s*(\/?)>/g,
    (_full, slash: string, rawName: string, selfClose: string) => {
      const name = rawName.toLowerCase();
      if (!VALID_SCOPED_TAG_SET.has(name) || selfClose === "/") {
        return "";
      }
      return slash === "/" ? `</${name}>` : `<${name}>`;
    },
  );

  return out.trim();
}

/**
 * irodori-cpu へ送信する直前のテキストを安全にサニタイズし、
 * 未対応タグの発話事故と Scoped tag の閉じ忘れ・不整合を防ぐ。
 */
export function sanitizeIrodoriText(rawText: string): string {
  const cleaned = cleanUnsupportedTagsFromTtsText(rawText);
  if (!cleaned) return "";

  // Scoped tag (<soft>...</soft> 等) の対応関係を検証・自動閉じ補完
  const tagTokenRe = /<(\/?)(soft|whisper|slow|fast|forceful|emphasis|stress)>/g;
  const openStack: IrodoriScopedTag[] = [];
  let result = "";
  let lastIndex = 0;

  for (const match of cleaned.matchAll(tagTokenRe)) {
    const idx = match.index ?? 0;
    result += cleaned.slice(lastIndex, idx);
    lastIndex = idx + match[0].length;

    const isClosing = match[1] === "/";
    const tagName = match[2] as IrodoriScopedTag;

    if (!isClosing) {
      // 同一 Scoped tag の重複ネストを抑制
      if (openStack.includes(tagName)) {
        continue;
      }
      openStack.push(tagName);
      result += `<${tagName}>`;
    } else {
      const topIdx = openStack.lastIndexOf(tagName);
      if (topIdx < 0) {
        // 対応する開きタグがない孤立閉じタグは捨てる
        continue;
      }
      // 入れ子が交差している場合は内側のタグを一旦閉じてから閉じる
      const toReopen: IrodoriScopedTag[] = [];
      while (openStack.length - 1 > topIdx) {
        const inner = openStack.pop()!;
        result += `</${inner}>`;
        toReopen.unshift(inner);
      }
      openStack.pop();
      result += `</${tagName}>`;
      for (const inner of toReopen) {
        openStack.push(inner);
        result += `<${inner}>`;
      }
    }
  }

  result += cleaned.slice(lastIndex);

  // 開きっぱなしの Scoped tag を末尾で LIFO 順に閉じる
  while (openStack.length > 0) {
    const unclosed = openStack.pop()!;
    result += `</${unclosed}>`;
  }

  // 空の Scoped tag ペア (<whisper></whisper> 等) を除去
  let prev: string;
  do {
    prev = result;
    result = result.replace(/<(soft|whisper|slow|fast|forceful|emphasis|stress)>\s*<\/\1>/g, "");
  } while (result !== prev);

  return result.trim();
}
