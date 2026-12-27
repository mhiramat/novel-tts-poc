import crypto from "node:crypto";
import * as cheerio from "cheerio";
import type { NovelSourcePlugin } from "./base.js";
import type { EpisodeChunk, NormalizedWork, RubyEntry } from "../types.js";

const EPISODE_TARGET_CHARS = 2000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const ALLOWED_HOSTS = new Set(["aozora.gr.jp", "www.aozora.gr.jp"]);

function assertAllowedAozoraUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`無効な青空文庫URLです: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`許可されていないURLスキームです: ${parsed.protocol}`);
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`青空文庫以外のホストにはアクセスできません: ${parsed.hostname}`);
  }
  return parsed;
}

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`レスポンスサイズが上限（${Math.round(maxBytes / (1024 * 1024))}MB）を超えています。`);
  }
  if (!res.body) {
    return new Uint8Array(0);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`レスポンスサイズが上限（${Math.round(maxBytes / (1024 * 1024))}MB）を超えています。`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchAozoraWithRedirectCheck(initialUrl: string): Promise<{
  bytes: Uint8Array;
  contentType: string;
  finalUrl: string;
}> {
  let currentUrl = assertAllowedAozoraUrl(initialUrl).toString();
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const res = await fetch(currentUrl, {
      headers: {
        "User-Agent": "novel-tts-mcp/0.1.0 (local PoC)",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc) {
        throw new Error(`リダイレクト先が空です (${res.status}): ${currentUrl}`);
      }
      const nextUrl = new URL(loc, currentUrl).toString();
      currentUrl = assertAllowedAozoraUrl(nextUrl).toString();
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Failed to fetch Aozora XHTML (${res.status} ${res.statusText}): ${currentUrl}`);
    }

    const bytes = await readResponseBytesWithLimit(res, MAX_RESPONSE_BYTES);
    return {
      bytes,
      contentType: res.headers.get("content-type") ?? "",
      finalUrl: currentUrl,
    };
  }
  throw new Error(`リダイレクト回数が上限（${MAX_REDIRECTS}回）を超えました: ${initialUrl}`);
}

export class AozoraPlugin implements NovelSourcePlugin {
  readonly id = "aozora";
  readonly name = "青空文庫 (XHTML)";
  readonly description =
    "青空文庫のXHTMLページ(https://www.aozora.gr.jp/cards/.../files/...html)を取得し、ルビ辞書と仮想エピソードへ正規化します。";

  canHandle(input: string): boolean {
    try {
      const u = new URL(input.trim());
      return (
        (u.protocol === "http:" || u.protocol === "https:") &&
        ALLOWED_HOSTS.has(u.hostname.toLowerCase())
      );
    } catch {
      return false;
    }
  }

  async fetchWork(url: string): Promise<NormalizedWork> {
    const { bytes, contentType, finalUrl } = await fetchAozoraWithRedirectCheck(url);

    // 青空文庫XHTMLの多くはShift_JISだが、BOM / meta charset / headerを見て判定する
    let encoding = "shift_jis";
    const hasUtf8Bom =
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    if (hasUtf8Bom || contentType.toLowerCase().includes("utf-8")) {
      encoding = "utf-8";
    } else {
      const asciiHead = new TextDecoder("ascii", { fatal: false }).decode(bytes.subarray(0, 1024));
      if (/charset\s*=\s*["']?utf-8/i.test(asciiHead)) {
        encoding = "utf-8";
      }
    }

    const html = new TextDecoder(encoding).decode(bytes);
    const $ = cheerio.load(html);

    const title = $("h1.title").first().text().trim() || $("title").first().text().trim() || "無題";
    const author = $("h2.author").first().text().trim() || "不明";

    const mainTextEl = $(".main_text").first();
    if (mainTextEl.length === 0) {
      throw new Error(
        "青空文庫の本文要素(.main_text)が見つかりませんでした。作品カードページではなく「いますぐXHTML版で読む」のURLを指定してください。",
      );
    }

    // 読み上げ不要な組版注記を除去
    mainTextEl.find(".notes, .jisage_note, .bibliographical_information").remove();

    // <ruby> から作品別ルビ辞書を抽出
    const rubyMap = new Map<string, string>();
    mainTextEl.find("ruby").each((_, el) => {
      const $ruby = $(el);
      const rb =
        $ruby.find("rb").text().trim() ||
        $ruby.clone().children("rt,rp").remove().text().trim();
      const rt = $ruby.find("rt").text().trim();
      if (rb && rt && !rubyMap.has(rb)) {
        rubyMap.set(rb, rt);
      }
    });
    const rubyDict: RubyEntry[] = [...rubyMap.entries()].map(([surface, reading]) => ({
      surface,
      reading,
    }));

    // <br> およびブロック単位で段落行に分解
    const rawHtmlContent = mainTextEl.html() ?? "";
    const rawLines = rawHtmlContent
      .replace(/<\/(p|div|h[1-6])>/gi, "<br />")
      .replace(/<(p|div|h[1-6])[^>]*>/gi, "")
      .split(/<br\s*\/?>/i)
      .map((line) => line.trim())
      .filter(Boolean);

    const episodes: EpisodeChunk[] = [];
    let htmlBuf: string[] = [];
    let textBuf: string[] = [];
    let charCount = 0;

    const flush = () => {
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

    for (const lineHtml of rawLines) {
      const $line = cheerio.load(lineHtml, null, false);
      $line("ruby").each((_, el) => {
        const $r = $line(el);
        const rb =
          $r.find("rb").text().trim() || $r.clone().children("rt,rp").remove().text().trim();
        const rt = $r.find("rt").text().trim();
        $r.replaceWith(rt ? `${rb}(${rt})` : rb);
      });

      const plain = $line.text().replace(/　+/g, " ").replace(/\s+/g, " ").trim();
      if (!plain) continue;

      htmlBuf.push(lineHtml);
      textBuf.push(plain);
      charCount += plain.length;

      if (charCount >= EPISODE_TARGET_CHARS) {
        flush();
      }
    }
    flush();

    if (episodes.length === 0) {
      throw new Error("青空文庫の本文(.main_text)から読み上げ可能なテキストを抽出できませんでした。");
    }

    const idMatch = finalUrl.match(/(\d+(?:_ruby)?_\d+)\.x?html/i);
    const workId = idMatch
      ? idMatch[1].toLowerCase()
      : crypto.createHash("sha1").update(finalUrl).digest("hex").slice(0, 10);

    return {
      workKey: `aozora_${workId}`,
      sourceId: this.id,
      sourceUrl: finalUrl,
      title,
      author,
      fetchedAt: new Date().toISOString(),
      rubyDict,
      episodes,
    };
  }
}
