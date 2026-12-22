import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { NovelSourcePlugin } from "./base.js";
import type { EpisodeChunk, NormalizedWork, RubyEntry } from "../types.js";

const EPISODE_TARGET_CHARS = 2000;
const RUBY_RE = /[｜|]([^《》\n]+)《([^《》\n]+)》/g;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export class LocalFilePlugin implements NovelSourcePlugin {
  readonly id = "local_file";
  readonly name = "ローカルテキスト (.txt / .md)";
  readonly description =
    "PC上のローカルテキストファイルを読み込みます。青空文庫/Web小説形式の「｜漢字《よみ》」ルビにも対応します。";

  canHandle(input: string): boolean {
    if (input.startsWith("file://")) {
      try {
        const pathname = new URL(input).pathname;
        return !/\.pdf$/i.test(pathname);
      } catch {
        return false;
      }
    }
    return !/^https?:\/\//i.test(input) && /\.(txt|md)$/i.test(input);
  }

  async fetchWork(input: string): Promise<NormalizedWork> {
    const filePath = input.startsWith("file://")
      ? new URL(input).pathname
      : path.resolve(input);
    const rawText = await fs.readFile(filePath, "utf-8");

    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const title = path.basename(filePath, path.extname(filePath));

    const rubyMap = new Map<string, string>();
    for (const match of rawText.matchAll(RUBY_RE)) {
      const surface = match[1].trim();
      const reading = match[2].trim();
      if (surface && reading && !rubyMap.has(surface)) {
        rubyMap.set(surface, reading);
      }
    }
    const rubyDict: RubyEntry[] = [...rubyMap.entries()].map(([surface, reading]) => ({
      surface,
      reading,
    }));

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

    for (const line of lines) {
      const lineHtml = escapeHtml(line).replace(
        /[｜|]([^《》\n]+)《([^《》\n]+)》/g,
        "<ruby>$1<rt>$2</rt></ruby>",
      );
      const plain = line.replace(RUBY_RE, "$1($2)");

      htmlBuf.push(lineHtml);
      textBuf.push(plain);
      charCount += plain.length;

      if (charCount >= EPISODE_TARGET_CHARS) {
        flush();
      }
    }
    flush();

    const hash = crypto.createHash("sha1").update(filePath).digest("hex").slice(0, 10);

    return {
      workKey: `local_${hash}`,
      sourceId: this.id,
      sourceUrl: filePath,
      title,
      author: "ローカルファイル",
      fetchedAt: new Date().toISOString(),
      rubyDict,
      episodes,
    };
  }
}
