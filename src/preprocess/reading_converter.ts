import { spawn } from "node:child_process";
import fsSync from "node:fs";
import type {
  ReadingDictScope,
  ResolvedReadingDictEntry,
  RubyEntry,
} from "../types.js";
import { hiraganaToKatakana, type DraftSegment } from "./splitter.js";

export interface MecabToken {
  start: number;
  end: number;
  surface: string;
  isUnknown: boolean;
  pos1: string;
  pos2: string;
  pos3: string;
  orthBase: string;
  kana: string;
  kanaBase: string;
}

export interface ReadingCandidate {
  surface: string;
  reading: string;
  suggestedScope: ReadingDictScope;
  note?: string;
  segmentIds: number[];
}

export interface ConvertedDraftSegment extends DraftSegment {
  ttsText: string;
}

const KANJI_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF々ヶヵ]/;
const SINGLE_KANJI_ONLY_RE = /^[\u4E00-\u9FFF\u3400-\u4DBF]$/;
const KATAKANA_ONLY_RE = /^[\u30A1-\u30FAー・]+$/;
const HIRAGANA_CHAR_RE = /^[\u3041-\u3096]$/;

/**
 * Node.js 標準の TextDecoder("euc-jp") を用いて JIS 第1水準漢字（16区〜47区: 2,965字）の集合を構築する。
 * これに含まれない漢字（JIS 第2〜第4水準など）は難読・表外漢字として自動カナ開きの判定に利用する。
 */
function buildJisLevel1KanjiSet(): Set<string> {
  const decoder = new TextDecoder("euc-jp");
  const set = new Set<string>();
  for (let b1 = 0xb0; b1 <= 0xcf; b1++) {
    for (let b2 = 0xa1; b2 <= 0xfe; b2++) {
      const ch = decoder.decode(new Uint8Array([b1, b2]));
      if (ch && ch !== "\uFFFD") {
        set.add(ch);
      }
    }
  }
  return set;
}

const JIS_LEVEL1_KANJI = buildJisLevel1KanjiSet();

/**
 * JIS 第1水準漢字のみで構成されるが、TTS が誤読しやすい熟字訓・当て字・難読語の基本形セット。
 * MeCab + UniDic が付与した文脈読み（kana）を使って漢字部分をカタカナへ開く。
 */
const BUILTIN_HARD_KANJI_LEMMAS = new Set<string>([
  "太腿",
  "地団駄",
  "生憎",
  "流石",
  "為体",
  "遮二無二",
  "老舗",
  "仲人",
  "境内",
  "読経",
  "建立",
  "行脚",
  "御利益",
  "悪寒",
  "早急",
  "出納",
  "貼付",
  "凡例",
  "生粋",
  "意気地",
  "相殺",
  "更迭",
  "踏襲",
  "汎用",
  "破綻",
  "進捗",
  "漸く",
  "矢張り",
  "設える",
  "拵える",
  "強ち",
  "強か",
  "蔑ろ",
  "徒花",
  "泡沫",
  "東雲",
  "不知火",
  "陽炎",
  "十六夜",
  "師走",
  "弥生",
  "皐月",
  "水無月",
  "文月",
  "葉月",
  "長月",
  "神無月",
  "霜月",
  "睦月",
  "如月",
]);

/**
 * 作品や文脈によって複数の読みがあり、カスタム辞書・ルビ未登録の場合に確認候補へ挙げる要注意語。
 */
const AMBIGUOUS_READING_HINTS = new Map<
  string,
  { reading: string; scope: ReadingDictScope; note: string }
>([
  ["石工", { reading: "イシク", scope: "global", note: "多読語候補（イシク / セッコウ）" }],
  ["奴輩", { reading: "ヤツバラ", scope: "work", note: "古語・多読語候補（ヤツバラ / ドハイ）" }],
  ["竹馬", { reading: "タケウマ", scope: "work", note: "多読語候補（タケウマ / 竹馬の友: チクバ）" }],
]);

/**
 * 単漢字1文字が UniDic で人名（中国姓の「王」など）に誤分類された際に候補ノイズにならないよう除外する一般称号・普通名詞。
 */
const EXCLUDED_SINGLE_KANJI_PERSON_NAMES = new Set<string>([
  "王",
  "神",
  "君",
  "姫",
  "殿",
  "主",
  "帝",
  "公",
  "卿",
  "嬢",
  "師",
  "翁",
  "皇",
  "妃",
  "聖",
  "魔",
  "竜",
  "龍",
  "鬼",
  "天",
  "風",
  "光",
  "影",
  "闇",
  "炎",
  "氷",
  "剣",
  "母",
  "父",
  "兄",
  "姉",
  "弟",
  "妹",
  "男",
  "女",
  "人",
  "私",
  "僕",
  "俺",
]);

let warnedMecabMissing = false;
let cachedDefaultUnidicDir: string | null | undefined;

function detectDefaultUnidicDir(): string | undefined {
  if (cachedDefaultUnidicDir !== undefined) {
    return cachedDefaultUnidicDir ?? undefined;
  }
  const candidates = [
    process.env.MECAB_DICDIR?.trim(),
    "/var/lib/mecab/dic/unidic",
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    try {
      if (fsSync.existsSync(dir) && fsSync.statSync(dir).isDirectory()) {
        cachedDefaultUnidicDir = dir;
        return dir;
      }
    } catch {
      // ignore
    }
  }
  cachedDefaultUnidicDir = null;
  return undefined;
}

function hasKanji(text: string): boolean {
  return KANJI_CHAR_RE.test(text);
}

function hasNonJisLevel1Kanji(text: string): boolean {
  for (const ch of text) {
    if (KANJI_CHAR_RE.test(ch) && ch !== "々" && ch !== "ヶ" && ch !== "ヵ") {
      if (!JIS_LEVEL1_KANJI.has(ch)) {
        return true;
      }
    }
  }
  return false;
}

function toHalfWidthAsciiDigitsAndUnits(str: string): string {
  return str.replace(/[０-９．／Ａ-Ｚａ-ｚ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
}

const UNIT_MAP: Array<[RegExp, string]> = [
  [/^km\/h$/, "キロ毎時"],
  [/^m\/s$/, "メートル毎秒"],
  [/^kcal$/i, "キロカロリー"],
  [/^GHz$/, "ギガヘルツ"],
  [/^MHz$/, "メガヘルツ"],
  [/^kHz$/, "キロヘルツ"],
  [/^Hz$/, "ヘルツ"],
  [/^(?:km²|㎢)$/, "平方キロメートル"],
  [/^(?:cm²|㎠)$/, "平方センチメートル"],
  [/^(?:m²|㎡)$/, "平方メートル"],
  [/^(?:m³|㎥)$/, "立方メートル"],
  [/^(?:km|㎞)$/, "キロメートル"],
  [/^(?:cm|㎝)$/, "センチ"],
  [/^(?:mm|㎜)$/, "ミリ"],
  [/^(?:kg|㎏)$/, "キログラム"],
  [/^(?:mg|㎎)$/, "ミリグラム"],
  [/^(?:mL|ml|㎖)$/, "ミリリットル"],
  [/^m$/, "メートル"],
  [/^g$/, "グラム"],
  [/^ℓ$/, "リットル"],
];

/**
 * 数値に後続する単位記号（188cm, 60kg, 100%, 36.5℃ 等）を TTS が誤読しない日本語表記へ正規化する。
 */
export function normalizeUnitsAndSymbols(text: string): string {
  if (!text) return text;

  let out = text;

  // 全角数字＋全角/半角単位の組を先に半角寄りで扱いやすく変換しつつ置換
  // 1) パーセント・摂氏度
  out = out.replace(
    /([0-9０-９]+(?:[.,．][0-9０-９]+)?)\s*[％%]/g,
    (_m, num: string) => `${toHalfWidthAsciiDigitsAndUnits(num)}パーセント`,
  );
  out = out.replace(
    /([0-9０-９]+(?:[.,．][0-9０-９]+)?)\s*℃/g,
    (_m, num: string) => `${toHalfWidthAsciiDigitsAndUnits(num)}度`,
  );

  // 2) アルファベット・記号系単位（大文字小文字を区別し、5G/100G や 3M の誤変換を防止）
  out = out.replace(
    /(?<![A-Za-zＡ-Ｚａ-ｚ])([0-9０-９]+(?:[.,．][0-9０-９]+)?)\s*(km\/h|ｋｍ／ｈ|m\/s|ｍ／ｓ|kcal|ｋｃａｌ|GHz|MHz|kHz|Hz|km²|cm²|m²|m³|㎢|㎠|㎡|㎥|km|ｋｍ|㎞|cm|ｃｍ|㎝|mm|ｍｍ|㎜|kg|ｋｇ|㎏|mg|ｍｇ|㎎|mL|ml|ｍＬ|ｍｌ|㎖|ℓ|m|ｍ|g|ｇ)(?![A-Za-zＡ-Ｚａ-ｚ0-9０-９_])/g,
    (full, rawNum: string, rawUnit: string) => {
      const num = toHalfWidthAsciiDigitsAndUnits(rawNum);
      const normUnit =
        rawUnit === "ℓ" || /^[㎢㎠㎡㎥㎞㎝㎜㎏㎎㎖]$/.test(rawUnit)
          ? rawUnit
          : toHalfWidthAsciiDigitsAndUnits(rawUnit);
      for (const [re, jaUnit] of UNIT_MAP) {
        if (re.test(normUnit)) {
          return `${num}${jaUnit}`;
        }
      }
      return full;
    },
  );

  return out;
}

const BUILTIN_PHRASE_ENTRIES: Array<{ surface: string; reading: string }> = [
  { surface: "竹馬の友", reading: "チクバの友" },
  { surface: "間近かな", reading: "マヂカな" },
  { surface: "間近かに", reading: "マヂカに" },
  { surface: "間近かだ", reading: "マヂカだ" },
  { surface: "間近かで", reading: "マヂカで" },
  { surface: "間近かの", reading: "マヂカの" },
];

/**
 * 表層形（例: "北叟笑ん", "お囁き"）の先頭・末尾にある送り仮名（ひらがな）を保持し、
 * 漢字部分に対応する読みだけをカタカナ表記（例: "ホクソエん", "おササヤき"）に整形する。
 */
export function formatReadingPreservingOkurigana(
  surface: string,
  rawReading: string,
): string {
  const readingKata = hiraganaToKatakana(rawReading.trim());
  if (!surface || !readingKata) return surface;

  let surfStart = 0;
  let readStart = 0;
  while (
    surfStart < surface.length &&
    readStart < readingKata.length &&
    HIRAGANA_CHAR_RE.test(surface[surfStart]) &&
    hiraganaToKatakana(surface[surfStart]) === readingKata[readStart]
  ) {
    surfStart++;
    readStart++;
  }

  let surfEnd = surface.length;
  let readEnd = readingKata.length;
  while (
    surfEnd > surfStart &&
    readEnd > readStart &&
    HIRAGANA_CHAR_RE.test(surface[surfEnd - 1]) &&
    hiraganaToKatakana(surface[surfEnd - 1]) === readingKata[readEnd - 1]
  ) {
    surfEnd--;
    readEnd--;
  }

  const prefix = surface.slice(0, surfStart);
  const coreKata = readingKata.slice(readStart, readEnd);
  const suffix = surface.slice(surfEnd);
  if (!coreKata) {
    return readingKata;
  }
  return `${prefix}${coreKata}${suffix}`;
}

/**
 * 複数行テキストを1回の MeCab プロセス起動で一括形態素解析する。
 * MeCab 未導入時は null を返し、呼び出し側で辞書ベースへ安全にフォールバックする。
 */
export async function analyzeBatchWithMecab(
  lines: string[],
  options?: { mecabBin?: string; mecabDicDir?: string; timeoutMs?: number },
): Promise<MecabToken[][] | null> {
  if (lines.length === 0) return [];

  const bin = options?.mecabBin ?? process.env.MECAB_BIN ?? "mecab";
  const dicDir = options?.mecabDicDir ?? detectDefaultUnidicDir();
  const timeoutMs = options?.timeoutMs ?? 15000;

  // 各要素内の NUL 文字と改行を除去して 1要素 = 1行 (1 EOS) の対応を保証する
  const MAX_MECAB_LINE_BYTES = 48 * 1024;
  const MAX_MECAB_STDOUT_BYTES = 32 * 1024 * 1024;
  const MAX_MECAB_STDERR_BYTES = 2 * 1024 * 1024;
  const sanitizedLines = lines.map((l) => {
    const cleaned = l.replace(/\0/g, "").replace(/[\r\n]+/g, " ");
    if (Buffer.byteLength(cleaned, "utf-8") <= MAX_MECAB_LINE_BYTES) {
      return cleaned;
    }
    // 64KB バッファ溢れによる EOS 不一致を防ぐため安全長で切り詰める
    let sliced = cleaned;
    while (Buffer.byteLength(sliced, "utf-8") > MAX_MECAB_LINE_BYTES) {
      sliced = sliced.slice(0, Math.floor(sliced.length * 0.8));
    }
    return sliced;
  });

  const args: string[] = [];
  if (dicDir) {
    args.push("-d", dicDir);
  }
  args.push(
    "-b",
    "65536",
    "-O",
    "",
    "-F",
    "%m\t%s\t%f[0]\t%f[1]\t%f[2]\t%f[6]\t%f[7]\t%f[10]\t%f[20]\n",
    "-U",
    "%m\t%s\t%f[0]\t%f[1]\t%f[2]\t\t\t\t\n",
    "-E",
    "EOS\n",
  );

  let stdoutText: string;
  try {
    stdoutText = await new Promise<string>((resolve, reject) => {
      const proc = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          proc.kill("SIGKILL");
          reject(new Error(`mecab timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      proc.on("error", (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      proc.stdout.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > MAX_MECAB_STDOUT_BYTES) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            proc.kill("SIGKILL");
            reject(new Error("mecab stdout exceeded maximum size limit"));
          }
          return;
        }
        outChunks.push(chunk);
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        if (errBytes < MAX_MECAB_STDERR_BYTES) {
          errBytes += chunk.length;
          errChunks.push(chunk);
        }
      });

      proc.on("close", (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (code !== 0) {
          const detail = Buffer.concat(errChunks).toString("utf-8").trim();
          reject(new Error(`mecab exited with code ${code}${detail ? `: ${detail}` : ""}`));
          return;
        }
        resolve(Buffer.concat(outChunks).toString("utf-8"));
      });

      proc.stdin.on("error", () => {
        // ignore broken pipe on early exit
      });
      proc.stdin.end(`${sanitizedLines.join("\n")}\n`, "utf-8");
    });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      if (!warnedMecabMissing) {
        warnedMecabMissing = true;
        console.error(
          `[reading_converter] mecab バイナリ ("${bin}") が見つからないため、辞書・ルビのみの変換へフォールバックします。`,
        );
      }
      return null;
    }
    console.error("[reading_converter] MeCab 実行エラー（辞書フォールバック）:", err);
    return null;
  }

  const rawLines = stdoutText.split(/\r?\n/);
  const blocks: string[][] = [];
  let currentBlock: string[] = [];

  for (const rl of rawLines) {
    if (rl === "EOS") {
      blocks.push(currentBlock);
      currentBlock = [];
    } else if (rl.length > 0) {
      currentBlock.push(rl);
    }
  }

  if (blocks.length !== sanitizedLines.length) {
    console.error(
      `[reading_converter] MeCab EOS count mismatch (expected ${sanitizedLines.length}, got ${blocks.length}); falling back.`,
    );
    return null;
  }

  const result: MecabToken[][] = [];

  for (let i = 0; i < sanitizedLines.length; i++) {
    const src = sanitizedLines[i];
    const tokenLines = blocks[i];
    const tokens: MecabToken[] = [];
    let cursor = 0;

    for (const tl of tokenLines) {
      const cols = tl.split("\t");
      const surface = cols[0] ?? "";
      if (!surface) continue;

      const idx = src.indexOf(surface, cursor);
      if (idx < 0) {
        // 文字位置同期が崩れた場合はこの行のみトークン無し扱いにする
        tokens.length = 0;
        break;
      }
      const start = idx;
      const end = idx + surface.length;
      cursor = end;

      const isUnknown = cols[1] === "1";
      const pos1 = cols[2] ?? "";
      const pos2 = cols[3] ?? "";
      const pos3 = cols[4] ?? "";
      const f6 = cols[5] ?? "";
      const f7 = cols[6] ?? "";
      const f10 = cols[7] ?? "";
      const f20 = cols[8] ?? "";

      let kana = "";
      let kanaBase = "";
      let orthBase = surface;

      if (f20 || f10) {
        // UniDic
        kana = f20 && f20 !== "*" ? hiraganaToKatakana(f20) : "";
        kanaBase = f6 && f6 !== "*" ? hiraganaToKatakana(f6) : "";
        orthBase = f10 && f10 !== "*" ? f10 : surface;
      } else if (f7 && f7 !== "*" && KATAKANA_ONLY_RE.test(f7)) {
        // IPAdic フォールバック
        kana = f7;
        orthBase = f6 && f6 !== "*" ? f6 : surface;
      }

      tokens.push({
        start,
        end,
        surface,
        isUnknown,
        pos1,
        pos2,
        pos3,
        orthBase,
        kana,
        kanaBase,
      });
    }

    result.push(tokens);
  }

  return result;
}

interface ReplacementSpan {
  start: number;
  end: number;
  replacement: string;
}

function overlapsAny(start: number, end: number, spans: ReplacementSpan[]): boolean {
  for (const sp of spans) {
    if (start < sp.end && end > sp.start) {
      return true;
    }
  }
  return false;
}

/**
 * 短い漢字エントリ（1文字漢字、または作品全体ルビの2文字以下）が別の熟語の内部に誤爆しないよう検証する。
 */
function isSafeSpanBoundary(
  start: number,
  end: number,
  surface: string,
  tokens: MecabToken[] | null,
  requireExactTokenForShort: boolean,
): boolean {
  if (!tokens || tokens.length === 0) return true;

  if (SINGLE_KANJI_ONLY_RE.test(surface)) {
    return tokens.some((t) => t.start === start && t.end === end);
  }

  if (requireExactTokenForShort && surface.length <= 2 && hasKanji(surface)) {
    const startAligned = tokens.some((t) => t.start === start);
    const endAligned = tokens.some((t) => t.end === end);
    return startAligned && endAligned;
  }

  return true;
}

function collectDictionarySpans(params: {
  text: string;
  entries: Array<{ surface: string; reading: string }>;
  tokens: MecabToken[] | null;
  spans: ReplacementSpan[];
  formatAsOkuriganaKatakana: boolean;
  requireTokenBoundaryForShort: boolean;
}): void {
  const sorted = [...params.entries]
    .map((e) => ({ surface: e.surface.trim(), reading: e.reading.trim() }))
    .filter((e) => e.surface.length > 0 && e.reading.length > 0 && e.surface !== e.reading)
    .sort((a, b) => b.surface.length - a.surface.length);

  for (const entry of sorted) {
    let fromIdx = 0;
    while (fromIdx < params.text.length) {
      const idx = params.text.indexOf(entry.surface, fromIdx);
      if (idx < 0) break;
      const end = idx + entry.surface.length;
      fromIdx = idx + 1;

      if (overlapsAny(idx, end, params.spans)) continue;
      if (
        !isSafeSpanBoundary(
          idx,
          end,
          entry.surface,
          params.tokens,
          params.requireTokenBoundaryForShort,
        )
      ) {
        continue;
      }

      const replacement = params.formatAsOkuriganaKatakana
        ? formatReadingPreservingOkurigana(entry.surface, entry.reading)
        : entry.reading;

      if (replacement !== entry.surface) {
        params.spans.push({ start: idx, end, replacement });
      }
      fromIdx = end;
    }
  }
}

/**
 * 活用語の基本形（例: "北叟笑む" -> "ホクソエム"）がカスタム辞書にある場合、
 * 出現形の活用読み（kana="ホクソエン", kanaBase="ホクソエム"）に合わせて語幹読みを展開する。
 */
function tryApplyInflectedCustomDict(
  tok: MecabToken,
  customBySurface: Map<string, ResolvedReadingDictEntry>,
): string | null {
  if (!tok.orthBase || tok.orthBase === tok.surface) return null;
  const entry = customBySurface.get(tok.orthBase);
  if (!entry || !tok.kana || !tok.kanaBase) return null;

  // UniDic の基本形読み(kanaBase)と出現形読み(kana)の共通語幹長を求め、活用語尾カナ差分をカスタム読みの語幹へ接続する
  let commonLen = 0;
  const maxCommon = Math.min(tok.kana.length, tok.kanaBase.length);
  while (commonLen < maxCommon && tok.kana[commonLen] === tok.kanaBase[commonLen]) {
    commonLen++;
  }
  if (commonLen === 0) return null;

  const baseSuffixLen = tok.kanaBase.length - commonLen;
  const inflectedSuffixKata = tok.kana.slice(commonLen);
  const customBaseKata = hiraganaToKatakana(entry.reading);
  if (customBaseKata.length <= baseSuffixLen) return null;

  const customStemKata = customBaseKata.slice(0, customBaseKata.length - baseSuffixLen);
  return formatReadingPreservingOkurigana(tok.surface, `${customStemKata}${inflectedSuffixKata}`);
}

function shouldOpenTokenWithMecabReading(tok: MecabToken): boolean {
  if (tok.isUnknown || !tok.kana) return false;
  if (!hasKanji(tok.surface)) return false;
  // 固有名詞（人名・地名等）は誤変換防止のため自動書き換えせず、カスタム辞書/ルビに委ねて候補提案へ回す
  if (tok.pos2 === "固有名詞") return false;
  // 多読要注意語は自動固定せず候補提案へ回す
  if (AMBIGUOUS_READING_HINTS.has(tok.orthBase) || AMBIGUOUS_READING_HINTS.has(tok.surface)) {
    return false;
  }

  if (hasNonJisLevel1Kanji(tok.surface)) {
    return true;
  }
  if (
    BUILTIN_HARD_KANJI_LEMMAS.has(tok.orthBase) ||
    BUILTIN_HARD_KANJI_LEMMAS.has(tok.surface)
  ) {
    return true;
  }
  return false;
}

function applySpansToText(text: string, spans: ReplacementSpan[]): string {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const sp of sorted) {
    if (sp.start < cursor) continue;
    out += text.slice(cursor, sp.start) + sp.replacement;
    cursor = sp.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * ドラフトセグメント配列に対して決定論的なよみがな変換（単位正規化＋カスタム辞書＋ルビ＋MeCab+UniDic）を一括実行する。
 * LLMを一切使わずに数十ミリ秒で ttsText と要確認の読み辞書候補リストを生成する。
 */
export async function convertDraftSegmentsReadings(params: {
  drafts: DraftSegment[];
  workRubies: RubyEntry[];
  customDict: ResolvedReadingDictEntry[];
  mecabBin?: string;
  mecabDicDir?: string;
}): Promise<{
  segments: ConvertedDraftSegment[];
  suggestions: ReadingCandidate[];
  mecabAvailable: boolean;
  elapsedMs: number;
}> {
  const startedAt = Date.now();
  const normalizedInputs = params.drafts.map((d) => normalizeUnitsAndSymbols(d.baseTtsText));

  const tokenLists = await analyzeBatchWithMecab(normalizedInputs, {
    mecabBin: params.mecabBin,
    mecabDicDir: params.mecabDicDir,
  });
  const mecabAvailable = tokenLists !== null;

  const customBySurface = new Map<string, ResolvedReadingDictEntry>();
  for (const entry of params.customDict) {
    if (!customBySurface.has(entry.surface)) {
      customBySurface.set(entry.surface, entry);
    }
  }

  const isApplicableRubySurface = (surface: string): boolean => {
    const s = surface.trim();
    if (!s) return false;
    // ひらがな・カタカナのみ（傍点・強調当て字など）は除外し、漢字および英字・記号（HP, AI 等）は対象にする
    if (hasKanji(s)) return true;
    return /[A-Za-zＡ-Ｚａ-ｚ]/.test(s);
  };

  const workRubyFiltered = params.workRubies.filter(
    (r) => isApplicableRubySurface(r.surface) && !customBySurface.has(r.surface),
  );
  const knownRubySurfaces = new Set<string>(params.workRubies.map((r) => r.surface));

  const candidateMap = new Map<string, ReadingCandidate>();
  const recordCandidate = (
    surface: string,
    reading: string,
    suggestedScope: ReadingDictScope,
    note: string,
    segmentId: number,
  ) => {
    const cleanSurf = surface.trim();
    const cleanRead = reading.trim();
    if (!cleanSurf || !cleanRead || cleanSurf === cleanRead) return;
    if (customBySurface.has(cleanSurf) || knownRubySurfaces.has(cleanSurf)) return;

    const existing = candidateMap.get(cleanSurf);
    if (existing) {
      if (!existing.segmentIds.includes(segmentId)) {
        existing.segmentIds.push(segmentId);
      }
      return;
    }
    candidateMap.set(cleanSurf, {
      surface: cleanSurf,
      reading: cleanRead,
      suggestedScope,
      note,
      segmentIds: [segmentId],
    });
  };

  const convertedSegments: ConvertedDraftSegment[] = params.drafts.map((draft, idx) => {
    const normText = normalizedInputs[idx];
    const tokens = tokenLists ? tokenLists[idx] : null;
    const spans: ReplacementSpan[] = [];

    const inlineRubySet = new Set(draft.inlineRubies.map((r) => r.surface));

    // 1. カスタム読み辞書 (work > author > global) を最優先でロック
    collectDictionarySpans({
      text: normText,
      entries: params.customDict,
      tokens,
      spans,
      formatAsOkuriganaKatakana: false,
      requireTokenBoundaryForShort: false,
    });

    // 2. セグメント直属のインラインルビ（その場に振られたルビなので短語でも許可）
    const activeInlineRubies = draft.inlineRubies.filter(
      (r) => isApplicableRubySurface(r.surface) && !customBySurface.has(r.surface),
    );
    collectDictionarySpans({
      text: normText,
      entries: activeInlineRubies,
      tokens,
      spans,
      formatAsOkuriganaKatakana: true,
      requireTokenBoundaryForShort: false,
    });

    // 3. 作品全体ルビ辞書（他箇所由来の1〜2文字ルビが熟語内部に誤爆しないようトークン境界を要求）
    collectDictionarySpans({
      text: normText,
      entries: workRubyFiltered,
      tokens,
      spans,
      formatAsOkuriganaKatakana: true,
      requireTokenBoundaryForShort: true,
    });

    // 3.5. 定型熟語・近代文学の余剰送り仮名（カスタム辞書・ルビ未指定箇所のみ）
    collectDictionarySpans({
      text: normText,
      entries: BUILTIN_PHRASE_ENTRIES,
      tokens,
      spans,
      formatAsOkuriganaKatakana: false,
      requireTokenBoundaryForShort: false,
    });

    // 4. 未ロックの形態素に対して MeCab + UniDic による選択的カナ化＆読み候補抽出
    if (tokens && tokens.length > 0) {
      for (const tok of tokens) {
        if (overlapsAny(tok.start, tok.end, spans)) continue;

        // 4-a) 活用語の基本形がカスタム辞書にある場合の展開
        const inflected = tryApplyInflectedCustomDict(tok, customBySurface);
        if (inflected && inflected !== tok.surface) {
          spans.push({ start: tok.start, end: tok.end, replacement: inflected });
          continue;
        }

        // 4-b) 表外漢字（非JIS第1水準）および難読熟字訓の自動カタカナ化
        if (shouldOpenTokenWithMecabReading(tok)) {
          const formatted = formatReadingPreservingOkurigana(tok.surface, tok.kana);
          if (formatted !== tok.surface) {
            spans.push({ start: tok.start, end: tok.end, replacement: formatted });
          }
          continue;
        }

        // 4-c) 要確認候補の抽出（人名固有名詞・難読固有名詞・多読要注意語）
        if (!hasKanji(tok.surface) || inlineRubySet.has(tok.surface)) continue;

        const amb =
          AMBIGUOUS_READING_HINTS.get(tok.orthBase) ??
          AMBIGUOUS_READING_HINTS.get(tok.surface);
        if (amb) {
          recordCandidate(
            tok.orthBase || tok.surface,
            amb.reading,
            amb.scope,
            amb.note,
            draft.id,
          );
          continue;
        }

        if (tok.pos2 === "固有名詞" && tok.kana) {
          const isPerson = tok.pos3 === "人名";
          const isSingleExcluded =
            SINGLE_KANJI_ONLY_RE.test(tok.surface) &&
            EXCLUDED_SINGLE_KANJI_PERSON_NAMES.has(tok.surface);
          if ((isPerson && !isSingleExcluded) || hasNonJisLevel1Kanji(tok.surface)) {
            const label = isPerson ? "人名固有名詞" : "固有名詞";
            recordCandidate(
              tok.surface,
              formatReadingPreservingOkurigana(tok.surface, tok.kana),
              "work",
              `MeCab推定読み（${label}）`,
              draft.id,
            );
          }
        }
      }
    }

    const ttsText = applySpansToText(normText, spans);
    return {
      ...draft,
      ttsText,
    };
  });

  const suggestions = [...candidateMap.values()].sort(
    (a, b) => b.surface.length - a.surface.length || a.surface.localeCompare(b.surface, "ja"),
  );

  return {
    segments: convertedSegments,
    suggestions,
    mecabAvailable,
    elapsedMs: Date.now() - startedAt,
  };
}
