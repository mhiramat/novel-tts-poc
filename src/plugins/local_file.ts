import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import * as cheerio from "cheerio";
import type { NovelSourcePlugin } from "./base.js";
import type { EpisodeChunk, NormalizedWork, RubyEntry } from "../types.js";

const EPISODE_TARGET_CHARS = 2000;
const MAX_LOCAL_TEXT_BYTES = 20 * 1024 * 1024;
const PIPE_RUBY_RE = /[｜|]([^《》\n｜|]+)《([^《》\n]+)》/g;
const KANJI_RUBY_RE = /([一-龯々〆ヵヶ]+)《([^《》\n]+)》/g;
const SAFE_WORK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_LOCAL_TEXT_EXT_RE = /\.(txt|md|markdown)$/i;

function stripHtmlCommentsLinear(text: string): string {
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf("<!--", pos);
    if (start < 0) {
      out += text.slice(pos);
      break;
    }
    out += text.slice(pos, start);
    const end = text.indexOf("-->", start + 4);
    if (end < 0) {
      // 未閉じコメントはそのまま残す（ReDoS を回避しつつ誤消去しない）
      out += text.slice(start);
      break;
    }
    pos = end + 3;
  }
  return out;
}

async function assertPathInAllowedLocalDirs(filePath: string): Promise<string> {
  const realTarget = await fs.realpath(filePath);
  const rawAllowed = process.env.NOVEL_ALLOWED_LOCAL_DIRS?.trim();
  if (!rawAllowed) return realTarget;
  const dirs = rawAllowed
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  if (dirs.length === 0) return realTarget;
  for (const dir of dirs) {
    try {
      const realDir = await fs.realpath(dir);
      if (realTarget === realDir || realTarget.startsWith(`${realDir}${path.sep}`)) {
        return realTarget;
      }
    } catch {
      // 存在しないディレクトリは無視
    }
  }
  throw new Error(
    `許可されたローカルディレクトリ外のファイルにはアクセスできません: ${path.basename(filePath)}`,
  );
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface ParsedFrontmatter {
  title?: string;
  author?: string;
  id?: string;
  ruby: Record<string, string>;
  body: string;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * ファイル先頭の YAML Frontmatter (`--- ... ---`) を軽量パースする。
 * 対応キー: title, author, id (workKey固定用), ruby (表記: 読み のマップ)
 */
function parseFrontmatter(rawText: string): ParsedFrontmatter {
  const normalized = rawText.replace(/^\uFEFF/, "");
  const fmMatch = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) {
    return { ruby: {}, body: normalized };
  }

  const fmBlock = fmMatch[1];
  const body = normalized.slice(fmMatch[0].length);
  const result: ParsedFrontmatter = { ruby: {}, body };

  let inRubySection = false;
  for (const rawLine of fmBlock.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (inRubySection) {
      if (/^[ \t]+/.test(rawLine)) {
        const kv = trimmed.match(/^([^:：]+)\s*[:：]\s*(.+)$/);
        if (kv) {
          const surface = unquoteYamlScalar(kv[1]);
          const reading = unquoteYamlScalar(kv[2]);
          if (surface && reading) {
            result.ruby[surface] = reading;
          }
        }
        continue;
      }
      inRubySection = false;
    }

    const topKv = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!topKv) continue;
    const key = topKv[1].toLowerCase();
    const val = topKv[2].trim();

    if (key === "ruby") {
      inRubySection = true;
      continue;
    }

    const cleanVal = unquoteYamlScalar(val);
    if (!cleanVal) continue;
    if (key === "title") result.title = cleanVal;
    else if (key === "author") result.author = cleanVal;
    else if (key === "id" || key === "workkey" || key === "work_key") {
      result.id = cleanVal;
    }
  }

  return result;
}

/**
 * 本文行からルビを抽出し、HTML用・plainText用の双方へ変換する。
 * 対応記法:
 *   1. ｜漢字《かんじ》 / |漢字《かんじ》
 *   2. 漢字《かんじ》（漢字連続の直後に 《...》）
 *   3. <ruby>漢字<rt>かんじ</rt></ruby>（<rb>/<rp> 付きも対応）
 */
function convertRubiesInLine(
  line: string,
  rubyMap: Map<string, string>,
): { plain: string; plainWithoutRuby: string; html: string } {
  const tokens: Array<{ rb: string; rt: string }> = [];
  const nonce = crypto.randomBytes(4).toString("hex");
  const placeholder = (idx: number) => `\u0000RUBY_${nonce}_${idx}\u0000`;

  const recordRuby = (rbRaw: string, rtRaw: string): string => {
    const rb = rbRaw.trim();
    const rt = rtRaw.trim();
    if (!rb) return "";
    if (!rt) return rb;
    if (!rubyMap.has(rb)) rubyMap.set(rb, rt);
    const idx = tokens.length;
    tokens.push({ rb, rt });
    return placeholder(idx);
  };

  let working = line.replace(/\u0000/g, "");
  // 1. HTML <ruby> タグ（属性付き・複合 <ruby> も cheerio で線形安全に処理）
  if (/<ruby\b/i.test(working)) {
    const $line = cheerio.load(working, null, false);
    $line("ruby").each((_, el) => {
      const $r = $line(el);
      const segments: string[] = [];
      let baseBuf = "";
      for (const node of $r.contents().toArray()) {
        if (node.type === "text") {
          baseBuf += node.data ?? "";
        } else if (node.type === "tag") {
          const tagName = node.name.toLowerCase();
          if (tagName === "rp") continue;
          if (tagName === "rt") {
            const rt = $line(node).text().trim();
            if (baseBuf.trim()) {
              segments.push(recordRuby(baseBuf, rt));
              baseBuf = "";
            }
          } else {
            baseBuf += $line(node).text();
          }
        }
      }
      if (baseBuf.trim()) {
        segments.push(baseBuf.trim());
      }
      $r.replaceWith(segments.join(""));
    });
    working = $line.text();
  }

  // 2. パイプ付きルビ ｜親文字《よみ》
  working = working.replace(PIPE_RUBY_RE, (_m, rb: string, rt: string) =>
    recordRuby(rb, rt),
  );

  // 3. 漢字直付けルビ 漢字《よみ》
  working = working.replace(KANJI_RUBY_RE, (_m, rb: string, rt: string) =>
    recordRuby(rb, rt),
  );

  let html = escapeHtml(working);
  let plain = working;
  let plainWithoutRuby = working;

  for (let i = 0; i < tokens.length; i++) {
    const ph = placeholder(i);
    const { rb, rt } = tokens[i];
    html = html.replace(ph, () => `<ruby>${escapeHtml(rb)}<rt>${escapeHtml(rt)}</rt></ruby>`);
    plain = plain.replace(ph, () => `${rb}(${rt})`);
    plainWithoutRuby = plainWithoutRuby.replace(ph, () => rb);
  }

  return { plain, plainWithoutRuby, html };
}

/**
 * 1行分のインライン Markdown 装飾を読み上げ向けの自然なテキストへ整形する。
 */
function cleanInlineMarkdown(line: string, isMarkdown: boolean): string {
  if (!isMarkdown) return line.trim();
  let s = line.trim();

  // 単独画像 ![alt](url) を除去
  s = s.replace(/!\[[^\]]*\]\([^)]+\)/g, "");
  // リンク [テキスト](url) → テキスト
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  // インラインコード `text` → text
  s = s.replace(/`([^`]+)`/g, "$1");
  // 太字・斜体・打ち消し線
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/__([^_]+)__/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/(?<!\*)\*([^*\s][^*]*?)\*(?!\*)/g, "$1");
  // Markdown バックスラッシュエスケープ解除
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|>｜|《》])/g, "$1");
  // HTMLインラインタグ（<ruby>/<rt>/<rp>/<rb> 以外）を除去
  s = s.replace(/<(?!\/?(?:ruby|rt|rp|rb)\b)[^>]+>/gi, "");

  return s.trim();
}

function stripBlockPrefix(line: string, isMarkdown: boolean): string {
  if (!isMarkdown) return line.trim();
  let s = line.trim();
  // 引用記号 (> ) を除去
  s = s.replace(/^(?:>\s*)+/, "");
  // 箇条書き (- / * / + / 1. ) を除去
  s = s.replace(/^(?:[-*+]|\d+\.)\s+/, "");
  return s.trim();
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:---+|\*\*\*+|___+)$/.test(trimmed);
}

export interface ParseMarkdownNovelOptions {
  /** ファイル名（拡張子込みまたはなし。タイトル省略時のフォールバックに使用） */
  fileName: string;
  /** sourceUrl として記録する文字列（ファイルパスまたは uploaded:<name>） */
  sourceUrl: string;
  /** ソースプラグインID（既定: local_file） */
  sourceId?: string;
  /** workKey 生成用の安定識別キー（省略時は sourceUrl） */
  hashSeed?: string;
  /** Markdown 構文パースを有効にするか（未指定時は拡張子 .md / .markdown で自動判定） */
  isMarkdown?: boolean;
}

/**
 * Markdown / プレーンテキスト小説を NormalizedWork へ変換する。
 * - YAML Frontmatter (title / author / id / ruby) 対応
 * - # H1 で作品タイトル、直後の 著者:/作者: 行で作者名を取得
 * - ## H2（H2が無い場合は ### H3）でエピソード分割。見出しが無い場合は約2000文字で自動分割
 * - ルビ（｜漢字《よみ》 / 漢字《よみ》 / <ruby>）抽出、HTMLコメント・水平線・装飾記号の除去
 */
export function parseMarkdownNovel(
  rawText: string,
  options: ParseMarkdownNovelOptions,
): NormalizedWork {
  const isMarkdown =
    options.isMarkdown ?? /\.(md|markdown)$/i.test(options.fileName);
  const fallbackTitle = path.basename(options.fileName, path.extname(options.fileName)) || "無題";

  const fm = isMarkdown
    ? parseFrontmatter(rawText)
    : { ruby: {} as Record<string, string>, body: rawText.replace(/^\uFEFF/, "") };

  const rubyMap = new Map<string, string>();
  for (const [surface, reading] of Object.entries(fm.ruby)) {
    if (surface && reading && !rubyMap.has(surface)) {
      rubyMap.set(surface, reading);
    }
  }

  // HTML コメント <!-- ... --> を本文から完全に除去（執筆メモ等を読ませない / 線形スキャンで ReDoS 回避）
  const bodyWithoutComments = isMarkdown
    ? stripHtmlCommentsLinear(fm.body)
    : fm.body;

  const rawLines = bodyWithoutComments.split(/\r?\n/);

  let title = fm.title?.trim() || "";
  let author = fm.author?.trim() || "";

  // コードフェンス内フラグを追跡しつつ、構造化行へ分解
  type ParsedLine =
    | { kind: "heading"; level: number; text: string }
    | { kind: "text"; text: string }
    | { kind: "hr" };

  const parsedLines: ParsedLine[] = [];
  let inCodeFence = false;
  let justSawH1 = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();

    if (isMarkdown && /^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (!trimmed) continue;

    if (isMarkdown && !inCodeFence) {
      if (isHorizontalRule(trimmed)) {
        justSawH1 = false;
        parsedLines.push({ kind: "hr" });
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?$/);
      if (hMatch) {
        const level = hMatch[1].length;
        const headingText = cleanInlineMarkdown(hMatch[2], true);
        if (!headingText) continue;

        // 最初の H1 は作品タイトルとして採用（frontmatter 未指定時）
        if (level === 1 && !title) {
          title = headingText;
          justSawH1 = true;
          continue;
        }
        if (level === 1 && title === headingText && parsedLines.length === 0) {
          justSawH1 = true;
          continue;
        }

        justSawH1 = false;
        parsedLines.push({ kind: "heading", level, text: headingText });
        continue;
      }

      // H1直後または本文開始前の「著者: 〇〇」「作者: 〇〇」「by 〇〇」行を自動認識
      if (parsedLines.length === 0 && !author) {
        const authorMatch = trimmed.match(
          /^(?:著者|作者|author)\s*[:：]\s*(.+)$|^by\s+(.+)$/i,
        );
        if (authorMatch) {
          const detected = cleanInlineMarkdown(
            (authorMatch[1] || authorMatch[2] || "").trim(),
            true,
          );
          if (detected) {
            author = detected;
            justSawH1 = false;
            continue;
          }
        }
      }
      if (justSawH1) justSawH1 = false;
    }

    const stripped = stripBlockPrefix(trimmed, isMarkdown && !inCodeFence);
    const cleaned = cleanInlineMarkdown(stripped, isMarkdown && !inCodeFence);
    if (!cleaned) continue;
    parsedLines.push({ kind: "text", text: cleaned });
  }

  if (!title) title = fallbackTitle;
  if (!author) author = "ローカルファイル";

  // エピソード区切りレベルを決定（H2 があれば H2、無くて H3 があれば H3、どちらも無ければ自動文字数分割）
  const hasH2 = isMarkdown && parsedLines.some((l) => l.kind === "heading" && l.level === 2);
  const hasH3 =
    isMarkdown && !hasH2 && parsedLines.some((l) => l.kind === "heading" && l.level === 3);
  const episodeHeadingLevel = hasH2 ? 2 : hasH3 ? 3 : null;

  const episodes: EpisodeChunk[] = [];

  if (episodeHeadingLevel !== null) {
    let currentTitle = "プロローグ";
    let htmlBuf: string[] = [];
    let textBuf: string[] = [];

    const flushEpisode = () => {
      if (textBuf.length === 0) return;
      const idx = episodes.length + 1;
      episodes.push({
        episodeId: `ep_${String(idx).padStart(3, "0")}`,
        title: currentTitle,
        rawHtml: htmlBuf.map((l) => `<p>${l}</p>`).join("\n"),
        plainText: textBuf.join("\n"),
      });
      htmlBuf = [];
      textBuf = [];
    };

    for (const item of parsedLines) {
      if (item.kind === "hr") {
        // 水平線は場面転換として扱い、読み上げテキストには含めない
        continue;
      }
      if (item.kind === "heading" && item.level === episodeHeadingLevel) {
        flushEpisode();
        const conv = convertRubiesInLine(item.text, rubyMap);
        currentTitle = conv.plainWithoutRuby.trim() || item.text;
        continue;
      }
      if (item.kind === "heading") {
        // エピソード内の小見出し（H3/H4 等）は記号を外した本文行として残す
        const conv = convertRubiesInLine(item.text, rubyMap);
        htmlBuf.push(`<strong>${conv.html}</strong>`);
        textBuf.push(conv.plain);
        continue;
      }
      const conv = convertRubiesInLine(item.text, rubyMap);
      htmlBuf.push(conv.html);
      textBuf.push(conv.plain);
    }
    flushEpisode();
  } else {
    // 見出し区切りが無いファイルは従来通り約 2,000 文字単位で自動分割
    let htmlBuf: string[] = [];
    let textBuf: string[] = [];
    let charCount = 0;

    const flushChunk = () => {
      if (textBuf.length === 0) return;
      const idx = episodes.length + 1;
      episodes.push({
        episodeId: `ep_${String(idx).padStart(3, "0")}`,
        title: `${title} (${idx})`,
        rawHtml: htmlBuf.map((l) => `<p>${l}</p>`).join("\n"),
        plainText: textBuf.join("\n"),
      });
      htmlBuf = [];
      textBuf = [];
      charCount = 0;
    };

    for (const item of parsedLines) {
      if (item.kind === "hr") continue;
      const conv = convertRubiesInLine(item.text, rubyMap);
      htmlBuf.push(item.kind === "heading" ? `<strong>${conv.html}</strong>` : conv.html);
      textBuf.push(conv.plain);
      charCount += conv.plain.length;

      if (charCount >= EPISODE_TARGET_CHARS) {
        flushChunk();
      }
    }
    flushChunk();
  }

  if (episodes.length === 0) {
    throw new Error(`小説本文が空のため取り込めませんでした (${options.fileName})。`);
  }

  const rubyDict: RubyEntry[] = [...rubyMap.entries()].map(([surface, reading]) => ({
    surface,
    reading,
  }));

  // workKey の決定: frontmatter に id があれば固定キー (md_<id>)、無ければハッシュ
  let workKey: string;
  if (fm.id) {
    const cleanId = fm.id
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64);
    if (cleanId && SAFE_WORK_ID_RE.test(cleanId)) {
      workKey = cleanId.startsWith("md_")
        ? cleanId
        : `md_${cleanId}`;
    } else {
      const hash = crypto
        .createHash("sha1")
        .update(options.hashSeed ?? options.sourceUrl)
        .digest("hex")
        .slice(0, 10);
      workKey = `local_${hash}`;
    }
  } else {
    const hash = crypto
      .createHash("sha1")
      .update(options.hashSeed ?? options.sourceUrl)
      .digest("hex")
      .slice(0, 10);
    workKey = `local_${hash}`;
  }

  return {
    workKey,
    sourceId: options.sourceId ?? "local_file",
    sourceUrl: options.sourceUrl,
    title,
    author,
    fetchedAt: new Date().toISOString(),
    rubyDict,
    episodes,
  };
}

export class LocalFilePlugin implements NovelSourcePlugin {
  readonly id = "local_file";
  readonly name = "ローカルテキスト / Markdown (.md / .markdown / .txt)";
  readonly description =
    "PC上のローカル Markdown / テキスト小説を読み込みます。YAML Frontmatter、## 見出しによるエピソード分割、ルビ記法（｜漢字《よみ》・漢字《よみ》・<ruby>）に対応します。";

  canHandle(input: string): boolean {
    const trimmed = input.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("file://")) {
      try {
        const localPath = fileURLToPath(trimmed);
        return ALLOWED_LOCAL_TEXT_EXT_RE.test(localPath);
      } catch {
        return false;
      }
    }
    return !/^https?:\/\//i.test(trimmed) && ALLOWED_LOCAL_TEXT_EXT_RE.test(trimmed);
  }

  async fetchWork(input: string): Promise<NormalizedWork> {
    const trimmed = input.trim();
    let filePath: string;
    if (trimmed.startsWith("file://")) {
      try {
        filePath = fileURLToPath(trimmed);
      } catch {
        throw new Error(`無効な file:// URL です: ${trimmed}`);
      }
    } else {
      filePath = path.resolve(trimmed);
    }

    if (!ALLOWED_LOCAL_TEXT_EXT_RE.test(filePath)) {
      throw new Error("対応ファイル形式は .md / .markdown / .txt のみです。");
    }

    const realPath = await assertPathInAllowedLocalDirs(filePath);
    const st = await fs.stat(realPath);
    if (!st.isFile()) {
      throw new Error("指定されたパスは通常ファイルではありません。");
    }
    if (st.size > MAX_LOCAL_TEXT_BYTES) {
      throw new Error(
        `ファイルサイズが上限（${Math.round(MAX_LOCAL_TEXT_BYTES / (1024 * 1024))}MB）を超えています。`,
      );
    }

    const rawText = await fs.readFile(realPath, "utf-8");

    return parseMarkdownNovel(rawText, {
      fileName: path.basename(realPath),
      sourceUrl: realPath,
      sourceId: this.id,
      hashSeed: realPath,
    });
  }
}
