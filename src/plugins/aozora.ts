import * as cheerio from "cheerio";
import type { NovelSourcePlugin } from "./base.js";
import type { EpisodeChunk, NormalizedWork, RubyEntry } from "../types.js";

const EPISODE_TARGET_CHARS = 2000;

export class AozoraPlugin implements NovelSourcePlugin {
  readonly id = "aozora";
  readonly name = "青空文庫 (XHTML)";
  readonly description =
    "青空文庫のXHTMLページ(https://www.aozora.gr.jp/cards/.../files/...html)を取得し、ルビ辞書と仮想エピソードへ正規化します。";

  canHandle(input: string): boolean {
    return /^https?:\/\/(www\.)?aozora\.gr\.jp\//i.test(input);
  }

  async fetchWork(url: string): Promise<NormalizedWork> {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "novel-tts-mcp/0.1.0 (local PoC)",
      },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Aozora XHTML (${res.status} ${res.statusText}): ${url}`);
    }

    const buf = await res.arrayBuffer();
    const contentType = res.headers.get("content-type") ?? "";

    // 青空文庫XHTMLの多くはShift_JISだが、meta charset / headerを見て判定する
    let encoding = "shift_jis";
    if (contentType.toLowerCase().includes("utf-8")) {
      encoding = "utf-8";
    } else {
      const asciiHead = new TextDecoder("ascii", { fatal: false }).decode(buf.slice(0, 1024));
      if (/charset\s*=\s*["']?utf-8/i.test(asciiHead)) {
        encoding = "utf-8";
      }
    }

    const html = new TextDecoder(encoding).decode(buf);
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

    const idMatch = url.match(/(\d+_\d+)\.html/i);
    const workId = idMatch ? idMatch[1] : String(Date.now());

    return {
      workKey: `aozora_${workId}`,
      sourceId: this.id,
      sourceUrl: url,
      title,
      author,
      fetchedAt: new Date().toISOString(),
      rubyDict,
      episodes,
    };
  }
}
