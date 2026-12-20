import * as cheerio from "cheerio";
import type { NovelSourcePlugin } from "./base.js";
import type { EpisodeChunk, NormalizedWork, RubyEntry } from "../types.js";

const DEFAULT_MAX_EPISODES = 5;
const DEFAULT_FETCH_DELAY_MS = 1200;
const USER_AGENT = "novel-tts-mcp/0.1.0 (local PoC)";

interface KakuyomuEpisodeRef {
  id: string;
  title: string;
}

interface ParsedEpisodePage {
  workTitle: string;
  author: string;
  episodeTitle: string;
  rawHtml: string;
  plainText: string;
  rubyDict: RubyEntry[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseKakuyomuUrl(input: string): { workId: string; episodeId?: string } | null {
  const m = input
    .trim()
    .match(/^https?:\/\/kakuyomu\.jp\/works\/(\d+)(?:\/episodes\/(\d+))?(?:[/?#].*)?$/i);
  if (!m) return null;
  return { workId: m[1], episodeId: m[2] };
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "ja,en;q=0.8",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Kakuyomu page (${res.status} ${res.statusText}): ${url}`);
  }
  return await res.text();
}

function parseEpisodeHtml(html: string): ParsedEpisodePage {
  const $ = cheerio.load(html);

  const pageTitle = $("title").first().text().trim();
  let workTitle = $(".contentMain-header-workTitle, #contentMain-header-workTitle")
    .first()
    .text()
    .trim();
  let author = $(".contentMain-header-author, #contentMain-header-author")
    .first()
    .text()
    .trim();
  let episodeTitle = $(".widget-episodeTitle").first().text().trim();

  // <title> からのフォールバック: "プロローグ - 作品名（作者名） - カクヨム"
  if (!workTitle || !author || !episodeTitle) {
    const titleMatch = pageTitle.match(/^(.+?)\s*-\s*(.+?)（([^（）]+)）\s*-\s*カクヨム$/);
    if (titleMatch) {
      if (!episodeTitle) episodeTitle = titleMatch[1].trim();
      if (!workTitle) workTitle = titleMatch[2].trim();
      if (!author) author = titleMatch[3].trim();
    }
  }

  const bodyEl = $(".widget-episodeBody").first();
  if (bodyEl.length === 0) {
    throw new Error("カクヨムの本文要素(.widget-episodeBody)が見つかりませんでした。");
  }

  // <ruby> からルビ辞書を抽出
  const rubyMap = new Map<string, string>();
  bodyEl.find("ruby").each((_, el) => {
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

  const htmlLines: string[] = [];
  const textLines: string[] = [];

  bodyEl.find("p").each((_, el) => {
    const $p = $(el);
    if ($p.hasClass("blank")) return;

    const lineHtml = ($p.html() ?? "").trim();
    if (!lineHtml) return;

    const $line = cheerio.load(lineHtml, null, false);
    $line("ruby").each((__, rEl) => {
      const $r = $line(rEl);
      const rb =
        $r.find("rb").text().trim() ||
        $r.clone().children("rt,rp").remove().text().trim();
      const rt = $r.find("rt").text().trim();
      $r.replaceWith(rt ? `${rb}(${rt})` : rb);
    });

    const plain = $line.text().replace(/　+/g, " ").replace(/\s+/g, " ").trim();
    if (!plain) return;

    htmlLines.push(`<p>${lineHtml}</p>`);
    textLines.push(plain);
  });

  if (textLines.length === 0) {
    throw new Error("カクヨムのエピソード本文が空でした。");
  }

  return {
    workTitle: workTitle || "無題",
    author: author || "不明",
    episodeTitle: episodeTitle || "エピソード",
    rawHtml: htmlLines.join("\n"),
    plainText: textLines.join("\n"),
    rubyDict,
  };
}

function parseWorkToc(
  html: string,
  workId: string,
): { title: string; author: string; episodes: KakuyomuEpisodeRef[] } {
  const $ = cheerio.load(html);
  const nextDataRaw = $("#__NEXT_DATA__").first().text();

  if (nextDataRaw) {
    try {
      const nextData = JSON.parse(nextDataRaw) as {
        props?: {
          pageProps?: {
            __APOLLO_STATE__?: Record<string, Record<string, unknown>>;
          };
        };
      };
      const apollo = nextData.props?.pageProps?.__APOLLO_STATE__;
      if (apollo) {
        const workObj = apollo[`Work:${workId}`];
        if (workObj) {
          const title = typeof workObj.title === "string" ? workObj.title.trim() : "無題";
          let author = "不明";
          const authorRef = workObj.author as { __ref?: string } | undefined;
          if (authorRef?.__ref && apollo[authorRef.__ref]) {
            const act = apollo[authorRef.__ref].activityName;
            if (typeof act === "string" && act.trim()) {
              author = act.trim();
            }
          }

          const tocRefs = (workObj.tableOfContentsV2 ?? workObj.tableOfContents) as
            | Array<{ __ref?: string }>
            | undefined;
          const episodes: KakuyomuEpisodeRef[] = [];
          const seen = new Set<string>();

          if (Array.isArray(tocRefs)) {
            for (const tocRef of tocRefs) {
              if (!tocRef?.__ref) continue;
              const chapterObj = apollo[tocRef.__ref];
              const epUnions = chapterObj?.episodeUnions as
                | Array<{ __ref?: string }>
                | undefined;
              if (!Array.isArray(epUnions)) continue;
              for (const eu of epUnions) {
                if (!eu?.__ref) continue;
                const epObj = apollo[eu.__ref];
                const epId = typeof epObj?.id === "string" ? epObj.id : "";
                const epTitle =
                  typeof epObj?.title === "string" ? epObj.title.trim() : `第${episodes.length + 1}話`;
                if (epId && !seen.has(epId)) {
                  seen.add(epId);
                  episodes.push({ id: epId, title: epTitle });
                }
              }
            }
          }

          if (episodes.length > 0) {
            return { title, author, episodes };
          }
        }
      }
    } catch {
      // Fall through to DOM fallback
    }
  }

  // DOM フォールバック
  const title =
    $("h1").first().text().trim() ||
    $("title").first().text().replace(/\s*-\s*カクヨム$/, "").trim() ||
    "無題";
  const author = $('[itemprop="author"]').first().text().trim() || "不明";
  const episodes: KakuyomuEpisodeRef[] = [];
  const seen = new Set<string>();

  $(`a[href*="/works/${workId}/episodes/"]`).each((_, el) => {
    const href = $(el).attr("href") ?? "";
    const m = href.match(/\/episodes\/(\d+)/);
    if (!m) return;
    const epId = m[1];
    if (seen.has(epId)) return;
    seen.add(epId);
    const epTitle = $(el).text().trim() || `第${episodes.length + 1}話`;
    episodes.push({ id: epId, title: epTitle });
  });

  if (episodes.length === 0) {
    throw new Error(
      `カクヨム作品(${workId})のエピソード一覧を取得できませんでした。個別エピソードURLを指定して再試行してください。`,
    );
  }

  return { title, author, episodes };
}

export class KakuyomuPlugin implements NovelSourcePlugin {
  readonly id = "kakuyomu";
  readonly name = "カクヨム";
  readonly description =
    "カクヨムの作品URL(https://kakuyomu.jp/works/<id>)またはエピソードURLを取得し、ルビ辞書とエピソード一覧へ正規化します。";

  private readonly maxEpisodes: number;
  private readonly fetchDelayMs: number;

  constructor(options?: { maxEpisodes?: number; fetchDelayMs?: number }) {
    const envMax = Number(process.env.KAKUYOMU_MAX_EPISODES);
    const envDelay = Number(process.env.KAKUYOMU_FETCH_DELAY_MS);
    this.maxEpisodes =
      options?.maxEpisodes ??
      (Number.isFinite(envMax) && envMax > 0 ? Math.min(envMax, 50) : DEFAULT_MAX_EPISODES);
    this.fetchDelayMs =
      options?.fetchDelayMs ??
      (Number.isFinite(envDelay) && envDelay >= 300 ? envDelay : DEFAULT_FETCH_DELAY_MS);
  }

  canHandle(input: string): boolean {
    return parseKakuyomuUrl(input) !== null;
  }

  async fetchWork(url: string): Promise<NormalizedWork> {
    const parsed = parseKakuyomuUrl(url);
    if (!parsed) {
      throw new Error(`Invalid Kakuyomu URL: ${url}`);
    }

    // 1. 個別エピソードURLの場合はその1話のみ取得
    if (parsed.episodeId) {
      const epUrl = `https://kakuyomu.jp/works/${parsed.workId}/episodes/${parsed.episodeId}`;
      const epHtml = await fetchHtml(epUrl);
      const epData = parseEpisodeHtml(epHtml);

      return {
        workKey: `kakuyomu_${parsed.workId}_${parsed.episodeId}`,
        sourceId: this.id,
        sourceUrl: epUrl,
        title: epData.workTitle,
        author: epData.author,
        fetchedAt: new Date().toISOString(),
        rubyDict: epData.rubyDict,
        episodes: [
          {
            episodeId: "ep_001",
            title: epData.episodeTitle,
            rawHtml: epData.rawHtml,
            plainText: epData.plainText,
          },
        ],
      };
    }

    // 2. 作品トップURLの場合は目次から先頭 maxEpisodes 話を間隔を空けて取得
    const workUrl = `https://kakuyomu.jp/works/${parsed.workId}`;
    const workHtml = await fetchHtml(workUrl);
    const toc = parseWorkToc(workHtml, parsed.workId);
    const targetRefs = toc.episodes.slice(0, this.maxEpisodes);

    const rubyMap = new Map<string, string>();
    const episodes: EpisodeChunk[] = [];

    for (let i = 0; i < targetRefs.length; i++) {
      if (i > 0) {
        await sleep(this.fetchDelayMs);
      }
      const ref = targetRefs[i];
      const epUrl = `https://kakuyomu.jp/works/${parsed.workId}/episodes/${ref.id}`;
      const epHtml = await fetchHtml(epUrl);
      const epData = parseEpisodeHtml(epHtml);

      for (const r of epData.rubyDict) {
        if (!rubyMap.has(r.surface)) {
          rubyMap.set(r.surface, r.reading);
        }
      }

      episodes.push({
        episodeId: `ep_${String(i + 1).padStart(3, "0")}`,
        title: epData.episodeTitle || ref.title,
        rawHtml: epData.rawHtml,
        plainText: epData.plainText,
      });
    }

    const rubyDict: RubyEntry[] = [...rubyMap.entries()].map(([surface, reading]) => ({
      surface,
      reading,
    }));

    return {
      workKey: `kakuyomu_${parsed.workId}`,
      sourceId: this.id,
      sourceUrl: workUrl,
      title: toc.title,
      author: toc.author,
      fetchedAt: new Date().toISOString(),
      rubyDict,
      episodes,
    };
  }
}
