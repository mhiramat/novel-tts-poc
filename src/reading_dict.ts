import type { ReadingDictEntry, ReadingDictScope, ResolvedReadingDictEntry } from "./types.js";

export interface ScopedReadingDicts {
  global: ReadingDictEntry[];
  author: ReadingDictEntry[];
  work: ReadingDictEntry[];
}

export interface ApplyReadingDictResult {
  text: string;
  applied: Array<{
    surface: string;
    reading: string;
    scope: ReadingDictScope;
    count: number;
  }>;
}

/**
 * 優先順位 (work > author > global) で読み辞書をマージする。
 * 同じ surface がある場合はより具体的なスコープを優先する。
 */
export function mergeReadingDicts(dicts: ScopedReadingDicts): ResolvedReadingDictEntry[] {
  const map = new Map<string, ResolvedReadingDictEntry>();

  const layers: Array<{ scope: ReadingDictScope; entries: ReadingDictEntry[] }> = [
    { scope: "global", entries: dicts.global },
    { scope: "author", entries: dicts.author },
    { scope: "work", entries: dicts.work },
  ];

  for (const { scope, entries } of layers) {
    for (const entry of entries) {
      const surface = entry.surface.trim();
      const reading = entry.reading.trim();
      if (!surface || !reading) continue;
      map.set(surface, {
        surface,
        reading,
        note: entry.note,
        updatedAt: entry.updatedAt,
        scope,
      });
    }
  }

  return [...map.values()].sort(
    (a, b) => b.surface.length - a.surface.length || a.surface.localeCompare(b.surface, "ja"),
  );
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SCOPE_PRIORITY: Record<ReadingDictScope, number> = {
  global: 1,
  author: 2,
  work: 3,
};

/**
 * Irodori-TTS v5 の有効タグ（Scoped tag <soft> 等および英語 Free-form tag [calm] 等）を
 * 読み辞書置換から保護するためのトークン分割正規表現。
 */
const IRODORI_TAG_TOKEN_RE =
  /(<\/?(?:soft|whisper|slow|fast|forceful|emphasis|stress)>|\[[A-Za-z][A-Za-z ,'-]{0,79}\])/g;

/**
 * マージ済みカスタム読み辞書を最長一致で1パス置換する。
 * - Irodori-TTS の演出タグ（<soft>, [calm] 等）の内部は置換対象外として保護する。
 * - 既に置換された部分に対して再帰的に別のエントリが誤適用されないよう単一正規表現で処理する。
 */
export function applyReadingDict(
  text: string,
  resolvedEntries: ResolvedReadingDictEntry[],
): ApplyReadingDictResult {
  if (!text || resolvedEntries.length === 0) {
    return { text, applied: [] };
  }

  const bySurface = new Map<string, ResolvedReadingDictEntry>();
  for (const rawEntry of resolvedEntries) {
    const surface = rawEntry.surface.trim();
    const reading = rawEntry.reading.trim();
    if (!surface || !reading || surface === reading) continue;
    const prev = bySurface.get(surface);
    if (!prev || SCOPE_PRIORITY[rawEntry.scope] >= SCOPE_PRIORITY[prev.scope]) {
      bySurface.set(surface, {
        ...rawEntry,
        surface,
        reading,
      });
    }
  }

  if (bySurface.size === 0) {
    return { text, applied: [] };
  }

  const keys = [...bySurface.keys()].sort(
    (a, b) => b.length - a.length || a.localeCompare(b, "ja"),
  );
  const pattern = new RegExp(keys.map(escapeRegExp).join("|"), "g");

  const counts = new Map<string, number>();
  const parts = text.split(IRODORI_TAG_TOKEN_RE);
  const replaced = parts
    .map((part, idx) => {
      // 奇数インデックスはキャプチャされた Irodori タグそのものなので保護
      if (idx % 2 === 1) return part;
      return part.replace(pattern, (match) => {
        const entry = bySurface.get(match);
        if (!entry) return match;
        counts.set(match, (counts.get(match) ?? 0) + 1);
        return entry.reading;
      });
    })
    .join("");

  const applied = [...counts.entries()].map(([surface, count]) => {
    const entry = bySurface.get(surface)!;
    return {
      surface,
      reading: entry.reading,
      scope: entry.scope,
      count,
    };
  });

  return { text: replaced, applied };
}
