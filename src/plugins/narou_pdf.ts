import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as cheerio from "cheerio";
import type { NovelSourcePlugin } from "./base.js";
import type { EpisodeChunk, NormalizedWork, RubyEntry } from "../types.js";

const execFileAsync = promisify(execFile);

const MAX_XML_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_LOCAL_PDF_BYTES = 50 * 1024 * 1024;
const PDFTOHTML_TIMEOUT_MS = 60_000;
const DEFAULT_LINE_HEIGHT_PX = 21.37;
const DEFAULT_COL_STEP_PX = 34;
const WRAP_MIN_RAW_LEN = 29;
const BOUTEN_ONLY_RE = /^[・﹅﹆●○◦▪•．.、,]+$/;
const KANJI_CHAR_RE = /[\p{Script=Han}々〆ヵヶ]/u;
const NAROU_URL_RE = /https?:\/\/ncode\.syosetu\.com\/(n\d{4}[a-z]{1,4})\/?/i;
const NCODE_RE = /\b(n\d{4}[a-z]{1,4})\b/i;
const DIGITS_ONLY_RE = /^\d+$/;

const VERTICAL_CHAR_MAP: Record<string, string> = {
  "\uFE10": "、",
  "\uFE11": "、",
  "\uFE12": "。",
  "\uFE13": "：",
  "\uFE14": "；",
  "\uFE15": "！",
  "\uFE16": "？",
  "\uFE30": "…",
  "\uFE31": "―",
  "\uFE32": "–",
  "\uFE33": "＿",
  "\uFE35": "（",
  "\uFE36": "）",
  "\uFE37": "｛",
  "\uFE38": "｝",
  "\uFE39": "〔",
  "\uFE3A": "〕",
  "\uFE3B": "【",
  "\uFE3C": "】",
  "\uFE3D": "《",
  "\uFE3E": "》",
  "\uFE3F": "〈",
  "\uFE40": "〉",
  "\uFE41": "「",
  "\uFE42": "」",
  "\uFE43": "『",
  "\uFE44": "』",
  "\u2003": "\u3000",
  "\u205D": "…",
};

interface FontSpec {
  size: number;
  family: string;
}

interface PdfTextItem {
  top: number;
  left: number;
  width: number;
  height: number;
  fontSize: number;
  fontFamily: string;
  isBold: boolean;
  isVertical: boolean;
  rawText: string;
  text: string;
}

interface PdfPageData {
  number: number;
  width: number;
  height: number;
  items: PdfTextItem[];
}

interface BodyColumn {
  pageNumber: number;
  left: number;
  top: number;
  fontSize: number;
  rawText: string;
  normText: string;
  gapBefore: boolean;
  rubies: Array<{ top: number; reading: string; fontSize: number }>;
}

interface HeadingEvent {
  title: string;
}

type StreamEntry =
  | { kind: "heading"; title: string; hasPageBreak: boolean }
  | { kind: "column"; col: BodyColumn };

function normalizeVerticalText(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const mapped = VERTICAL_CHAR_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const cp = ch.codePointAt(0) ?? 0;
    // 全角英数字 (Ａ-Ｚ, ａ-ｚ, ０-９) を半角へ正規化
    if (
      (cp >= 0xff10 && cp <= 0xff19) ||
      (cp >= 0xff21 && cp <= 0xff3a) ||
      (cp >= 0xff41 && cp <= 0xff5a)
    ) {
      out += String.fromCodePoint(cp - 0xfee0);
    } else {
      out += ch;
    }
  }
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isPdfPath(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return false;
  if (trimmed.startsWith("file://")) {
    try {
      return /\.pdf$/i.test(fileURLToPath(trimmed));
    } catch {
      return false;
    }
  }
  return /\.pdf$/i.test(trimmed);
}

function resolveLocalPdfPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      throw new Error(`無効な file:// URL です: ${trimmed}`);
    }
  }
  return path.resolve(trimmed);
}

async function assertPdfPathAllowed(filePath: string): Promise<string> {
  const realTarget = await fs.realpath(filePath);
  const rawAllowed = process.env.NOVEL_ALLOWED_LOCAL_DIRS?.trim();
  if (!rawAllowed) return realTarget;

  // Web アップロード経由の一時ディレクトリは許可
  const tmpPrefix = await fs.realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
  if (
    realTarget.startsWith(`${tmpPrefix}${path.sep}novel-tts-pdf-`)
  ) {
    return realTarget;
  }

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
      // ignore
    }
  }
  throw new Error(
    `許可されたローカルディレクトリ外のPDFファイルにはアクセスできません: ${path.basename(filePath)}`,
  );
}

function estimateRubyCharSpan(
  normText: string,
  colTop: number,
  rubyTop: number,
  rubyReading: string,
  lineHeightPx: number,
): { start: number; end: number; base: string } | null {
  const chars = Array.from(normText);
  if (chars.length === 0) return null;

  const estIdx = Math.max(
    0,
    Math.min(chars.length - 1, Math.round((rubyTop - colTop) / lineHeightPx)),
  );

  // 推定位置の近傍（±4文字）で最も近い漢字連続スパンを探す
  const runs: Array<{ start: number; end: number; dist: number }> = [];
  let i = 0;
  while (i < chars.length) {
    if (KANJI_CHAR_RE.test(chars[i])) {
      const start = i;
      while (i < chars.length && KANJI_CHAR_RE.test(chars[i])) {
        i++;
      }
      const end = i;
      const dist =
        estIdx < start ? start - estIdx : estIdx >= end ? estIdx - (end - 1) : 0;
      if (dist <= 4) {
        runs.push({ start, end, dist });
      }
    } else {
      i++;
    }
  }

  if (runs.length === 0) return null;
  runs.sort((a, b) => a.dist - b.dist || Math.abs(a.start - estIdx) - Math.abs(b.start - estIdx));
  const best = runs[0];
  const base = chars.slice(best.start, best.end).join("");
  if (!base || !rubyReading) return null;
  return { start: best.start, end: best.end, base };
}

function buildLineWithRubies(
  col: BodyColumn,
  lineHeightPx: number,
): { html: string; plain: string; rubies: RubyEntry[] } {
  if (col.rubies.length === 0) {
    return {
      html: escapeHtml(col.normText),
      plain: col.normText,
      rubies: [],
    };
  }

  const matches: Array<{ start: number; end: number; base: string; reading: string }> = [];
  for (const r of col.rubies) {
    const reading = r.reading.replace(/\s+/g, "").trim();
    if (!reading || BOUTEN_ONLY_RE.test(reading)) continue;
    const span = estimateRubyCharSpan(col.normText, col.top, r.top, reading, lineHeightPx);
    if (!span) continue;
    const overlaps = matches.some((m) => !(span.end <= m.start || span.start >= m.end));
    if (!overlaps) {
      matches.push({ ...span, reading });
    }
  }

  if (matches.length === 0) {
    return {
      html: escapeHtml(col.normText),
      plain: col.normText,
      rubies: [],
    };
  }

  matches.sort((a, b) => a.start - b.start);
  const chars = Array.from(col.normText);
  let html = "";
  let plain = "";
  let cursor = 0;
  const rubies: RubyEntry[] = [];

  for (const m of matches) {
    if (m.start > cursor) {
      const seg = chars.slice(cursor, m.start).join("");
      html += escapeHtml(seg);
      plain += seg;
    }
    html += `<ruby>${escapeHtml(m.base)}<rt>${escapeHtml(m.reading)}</rt></ruby>`;
    plain += `${m.base}(${m.reading})`;
    rubies.push({ surface: m.base, reading: m.reading });
    cursor = m.end;
  }

  if (cursor < chars.length) {
    const tail = chars.slice(cursor).join("");
    html += escapeHtml(tail);
    plain += tail;
  }

  return { html, plain, rubies };
}

function parseXmlPages(xml: string): PdfPageData[] {
  const $ = cheerio.load(xml, { xmlMode: true });
  const fontSpecs = new Map<string, FontSpec>();
  const pages: PdfPageData[] = [];

  $("page").each((_, pageEl) => {
    const $page = $(pageEl);
    const number = Number($page.attr("number") ?? pages.length + 1);
    const width = Number($page.attr("width") ?? 1262);
    const height = Number($page.attr("height") ?? 892);

    $page.find("fontspec").each((__, fsEl) => {
      const $fs = $(fsEl);
      const id = $fs.attr("id");
      if (!id) return;
      fontSpecs.set(id, {
        size: Number($fs.attr("size") ?? 21),
        family: String($fs.attr("family") ?? ""),
      });
    });

    const items: PdfTextItem[] = [];
    $page.find("text").each((__, textEl) => {
      const $t = $(textEl);
      const fontId = String($t.attr("font") ?? "");
      const spec = fontSpecs.get(fontId) ?? { size: 21, family: "" };
      const rawText = $t.text();
      if (!rawText) return;

      const isBold =
        $t.find("b").length > 0 || /bold/i.test(spec.family);
      const isVertical = /-V$/i.test(spec.family) || /UTF16-V/i.test(spec.family);
      const text = normalizeVerticalText(rawText);

      items.push({
        top: Number($t.attr("top") ?? 0),
        left: Number($t.attr("left") ?? 0),
        width: Number($t.attr("width") ?? 0),
        height: Number($t.attr("height") ?? spec.size),
        fontSize: spec.size,
        fontFamily: spec.family,
        isBold,
        isVertical,
        rawText,
        text,
      });
    });

    pages.push({ number, width, height, items });
  });

  return pages;
}

function classifyPageAndExtractMeta(
  page: PdfPageData,
  pageIdx: number,
  totalPages: number,
): {
  kind: "cover" | "info" | "colophon" | "body";
  title?: string;
  author?: string;
  ncode?: string;
  sourceUrl?: string;
} {
  const joined = page.items.map((it) => it.text).join("\n");
  const isFirstPage = page.number === 1;

  // 表紙ページ
  if (
    isFirstPage &&
    (joined.includes("HinaProject Inc.") ||
      page.items.every((it) => !it.isVertical))
  ) {
    const titleItem = page.items
      .filter((it) => !it.text.includes("HinaProject"))
      .sort((a, b) => b.fontSize - a.fontSize || a.top - b.top)[0];
    const authorItem = page.items
      .filter(
        (it) =>
          it !== titleItem &&
          !it.text.includes("HinaProject") &&
          it.text.trim().length > 0,
      )
      .sort((a, b) => a.top - b.top)[0];
    return {
      kind: "cover",
      title: titleItem?.text.trim() || undefined,
      author: authorItem?.text.trim() || undefined,
    };
  }

  // 注意事項・作品情報ページ
  if (
    joined.includes("小説家になろうグループサイトで掲載中の作品をPDF化") ||
    (joined.includes("注意事項") && joined.includes("【作品タイトル】"))
  ) {
    const sorted = [...page.items]
      .filter((it) => it.top < page.height * 0.84)
      .sort((a, b) => b.left - a.left || a.top - b.top);
    let title: string | undefined;
    let author: string | undefined;
    let ncode: string | undefined;

    for (let i = 0; i < sorted.length; i++) {
      const line = sorted[i].text.trim();
      const next = sorted[i + 1]?.text.replace(/^[\s\u3000]+/, "").trim();
      if (line === "【作品タイトル】" && next && !next.startsWith("【")) {
        title = next;
      } else if (line === "【Ｎコード】" || line === "【Nコード】") {
        const m = next?.match(NCODE_RE);
        if (m) ncode = m[1].toLowerCase();
      } else if (line === "【作者名】" && next && !next.startsWith("【")) {
        author = next;
      }
    }

    return { kind: "info", title, author, ncode };
  }

  // 奥付ページ（末尾付近のページに限定して本文中の短文ページ誤判定を防ぐ）
  const isNearEnd = pageIdx >= Math.max(0, totalPages - 3);
  const urlMatch = joined.match(NAROU_URL_RE);
  if (
    isNearEnd &&
    (urlMatch ||
      (joined.includes("この作品の詳細については以下のURL") && joined.includes("発行")))
  ) {
    const nonFolio = page.items.filter(
      (it) => !(it.top >= page.height * 0.84 && DIGITS_ONLY_RE.test(it.text.trim())),
    );
    const hasVerticalBody = nonFolio.some((it) => it.isVertical && it.text.trim().length > 10);
    if (!hasVerticalBody) {
      return {
        kind: "colophon",
        ncode: urlMatch?.[1]?.toLowerCase(),
        sourceUrl: urlMatch ? `https://ncode.syosetu.com/${urlMatch[1].toLowerCase()}/` : undefined,
      };
    }
  }

  return { kind: "body" };
}

function estimateColumnStep(bodyItems: PdfTextItem[]): number {
  const lefts = [...new Set(bodyItems.map((it) => it.left))].sort((a, b) => b - a);
  const diffs: number[] = [];
  for (let i = 1; i < lefts.length; i++) {
    const d = lefts[i - 1] - lefts[i];
    if (d >= 20 && d <= 60) diffs.push(d);
  }
  if (diffs.length === 0) return DEFAULT_COL_STEP_PX;
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)];
}

export class NarouPdfPlugin implements NovelSourcePlugin {
  readonly id = "narou_pdf";
  readonly name = "小説家になろう 縦書きPDF (.pdf)";
  readonly description =
    "小説家になろうの縦書きPDFダウンロード機能で保存されたPDFファイルを読み込み、本文・見出し・ルビを復元します（poppler-utils の pdftohtml を使用）。";

  canHandle(input: string): boolean {
    return isPdfPath(input);
  }

  private async extractXml(filePath: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync(
        "pdftohtml",
        ["-xml", "-stdout", "-i", "-q", filePath],
        {
          encoding: "utf-8",
          maxBuffer: MAX_XML_BUFFER_BYTES,
          timeout: PDFTOHTML_TIMEOUT_MS,
          killSignal: "SIGKILL",
        },
      );
      return stdout;
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") {
        throw new Error(
          "PDF解析に必要な pdftohtml が見つかりません。poppler-utils をインストールしてください（例: sudo apt install poppler-utils）。",
        );
      }
      throw new Error(
        `PDFの解析に失敗しました (${path.basename(filePath)}): ${e.message ?? String(err)}`,
      );
    }
  }

  async fetchWork(input: string): Promise<NormalizedWork> {
    const filePath = resolveLocalPdfPath(input);
    if (!/\.pdf$/i.test(filePath)) {
      throw new Error("拡張子が .pdf のファイルを指定してください。");
    }
    const realPath = await assertPdfPathAllowed(filePath);
    const st = await fs.stat(realPath);
    if (!st.isFile()) {
      throw new Error("指定されたパスは通常ファイルではありません。");
    }
    if (st.size === 0) {
      throw new Error("PDFファイルが空です。");
    }
    if (st.size > MAX_LOCAL_PDF_BYTES) {
      throw new Error(
        `PDFファイルサイズが上限（${Math.round(MAX_LOCAL_PDF_BYTES / (1024 * 1024))}MB）を超えています。`,
      );
    }

    const pdfBuffer = await fs.readFile(realPath);
    if (pdfBuffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new Error("指定されたファイルは有効なPDFファイルではありません。");
    }

    const xml = await this.extractXml(realPath);
    const pages = parseXmlPages(xml);
    if (pages.length === 0) {
      throw new Error("PDFからページ情報を抽出できませんでした。");
    }

    let title: string | undefined;
    let author: string | undefined;
    let ncode: string | undefined;
    let colophonUrl: string | undefined;

    const stream: StreamEntry[] = [];
    const bodyPages: PdfPageData[] = [];

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const meta = classifyPageAndExtractMeta(page, i, pages.length);
      if (meta.title && (!title || meta.kind === "info")) title = meta.title;
      if (meta.author && (!author || meta.kind === "info")) author = meta.author;
      if (meta.ncode && !ncode) ncode = meta.ncode;
      if (meta.sourceUrl && !colophonUrl) colophonUrl = meta.sourceUrl;

      if (meta.kind === "body") {
        bodyPages.push(page);
      }
    }

    const fallbackTitle = path.basename(filePath, path.extname(filePath));
    const resolvedTitle = title || fallbackTitle;
    const resolvedAuthor = author || "不明";

    // 全本文ページのメインフォントサイズと列間隔を推定
    const allMainItems = bodyPages.flatMap((p) =>
      p.items.filter(
        (it) =>
          it.top < p.height * 0.84 &&
          it.fontSize >= 16 &&
          !it.isBold,
      ),
    );
    const colStep = estimateColumnStep(allMainItems);
    const lineHeightPx = DEFAULT_LINE_HEIGHT_PX;

    let pendingChapterTitle: string | undefined;

    for (const page of bodyPages) {
      // 下部ノンブル（ページ番号）を除去
      const contentItems = page.items.filter(
        (it) =>
          !(it.top >= page.height * 0.84 && DIGITS_ONLY_RE.test(it.text.trim())),
      );

      const boldItems = contentItems
        .filter((it) => it.isBold && it.text.trim().length > 0)
        .sort((a, b) => b.left - a.left || a.top - b.top);
      const smallItems = contentItems.filter(
        (it) => !it.isBold && it.fontSize <= 13 && it.text.trim().length > 0,
      );
      const mainItems = contentItems
        .filter((it) => !it.isBold && it.fontSize > 13 && it.text.length > 0)
        .sort((a, b) => b.left - a.left || a.top - b.top);

      // 太字見出しを結合（複数行に折り返した見出しを連結）
      let pageHeading: HeadingEvent | undefined;
      if (boldItems.length > 0) {
        const headingText = boldItems
          .map((it) => it.text.replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .join("");
        if (headingText) {
          pageHeading = { title: headingText };
        }
      }

      if (pageHeading) {
        if (mainItems.length === 0) {
          // 本文を持たない章扉ページ: 次のエピソード見出しへ前置
          pendingChapterTitle = pageHeading.title;
          continue;
        }
        const combinedTitle = pendingChapterTitle
          ? `${pendingChapterTitle} / ${pageHeading.title}`
          : pageHeading.title;
        pendingChapterTitle = undefined;
        stream.push({ kind: "heading", title: combinedTitle, hasPageBreak: true });
      } else if (pendingChapterTitle && mainItems.length > 0) {
        // 章扉の直後に見出しなしの本文ページが来た場合も章タイトルを失わずに反映
        stream.push({ kind: "heading", title: pendingChapterTitle, hasPageBreak: true });
        pendingChapterTitle = undefined;
      }

      // 本文列オブジェクト構築
      const pageCols: BodyColumn[] = [];
      let prevLeft: number | null = null;
      for (const item of mainItems) {
        const gapBefore =
          prevLeft !== null && prevLeft - item.left > colStep * 1.45;
        pageCols.push({
          pageNumber: page.number,
          left: item.left,
          top: item.top,
          fontSize: item.fontSize,
          rawText: item.rawText,
          normText: item.text,
          gapBefore,
          rubies: [],
        });
        prevLeft = item.left;
      }

      // 小フォント要素（ルビ / 傍点）を左隣の親本文列へ紐付ける
      for (const s of smallItems) {
        const cleaned = s.text.replace(/\s+/g, "").trim();
        if (!cleaned || BOUTEN_ONLY_RE.test(cleaned)) continue;

        let parent: BodyColumn | undefined;
        let bestDx = Infinity;
        for (const col of pageCols) {
          const dx = s.left - col.left;
          if (dx > 0 && dx <= colStep * 0.9 && dx < bestDx) {
            bestDx = dx;
            parent = col;
          }
        }
        if (parent) {
          parent.rubies.push({
            top: s.top,
            reading: cleaned,
            fontSize: s.fontSize,
          });
        }
      }

      for (const col of pageCols) {
        stream.push({ kind: "column", col });
      }
    }

    // エピソード分割＆段落復元
    const rubyMap = new Map<string, string>();
    const episodes: EpisodeChunk[] = [];

    let currentEpTitle = resolvedTitle;
    let htmlParas: string[] = [];
    let plainParas: string[] = [];
    let htmlBuf = "";
    let plainBuf = "";
    let prevRawLen = 0;
    let hasContentInEp = false;

    const flushPara = () => {
      const cleanPlain = plainBuf.replace(/\u3000/g, " ").trim();
      const cleanHtml = htmlBuf.replace(/\u3000/g, " ").trim();
      if (cleanPlain) {
        plainParas.push(cleanPlain);
        htmlParas.push(`<p>${cleanHtml}</p>`);
      }
      htmlBuf = "";
      plainBuf = "";
    };

    const flushEpisode = () => {
      flushPara();
      if (plainParas.length === 0) return;
      const idx = episodes.length + 1;
      episodes.push({
        episodeId: `ep_${String(idx).padStart(3, "0")}`,
        title: currentEpTitle || `第${idx}話`,
        rawHtml: htmlParas.join("\n"),
        plainText: plainParas.join("\n"),
        sourceEpisodeId: String(idx),
        ...(colophonUrl ? { sourceUrl: colophonUrl } : {}),
      });
      htmlParas = [];
      plainParas = [];
      prevRawLen = 0;
      hasContentInEp = false;
    };

    for (const entry of stream) {
      if (entry.kind === "heading") {
        if (hasContentInEp) {
          flushEpisode();
        }
        currentEpTitle = entry.title;
        continue;
      }

      const col = entry.col;
      const built = buildLineWithRubies(col, lineHeightPx);
      for (const r of built.rubies) {
        if (!rubyMap.has(r.surface)) {
          rubyMap.set(r.surface, r.reading);
        }
      }

      const shouldBreak =
        hasContentInEp &&
        plainBuf.length > 0 &&
        (col.gapBefore ||
          prevRawLen < WRAP_MIN_RAW_LEN ||
          col.normText.startsWith("\u3000") ||
          (/[。！？」』]$/.test(plainBuf) && /^[「『]/.test(col.normText)));

      if (shouldBreak) {
        flushPara();
      }

      htmlBuf += built.html;
      plainBuf += built.plain;
      prevRawLen = col.rawText.length;
      hasContentInEp = true;
    }

    flushEpisode();

    if (episodes.length === 0) {
      throw new Error("PDFから小説本文を抽出できませんでした。");
    }

    const hash = crypto
      .createHash("sha1")
      .update(pdfBuffer)
      .digest("hex")
      .slice(0, 10);
    const workKey = ncode ? `narou_pdf_${ncode}` : `narou_pdf_${hash}`;
    const rubyDict: RubyEntry[] = [...rubyMap.entries()].map(
      ([surface, reading]) => ({ surface, reading }),
    );

    return {
      workKey,
      sourceId: this.id,
      sourceUrl: colophonUrl ?? filePath,
      title: resolvedTitle,
      author: resolvedAuthor,
      fetchedAt: new Date().toISOString(),
      rubyDict,
      episodes,
    };
  }
}
