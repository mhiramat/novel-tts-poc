import * as cheerio from "cheerio";
import type {
  FetchMoreEpisodesParams,
  FetchMoreEpisodesResult,
  NovelSourcePlugin,
} from "./base.js";
import type { EpisodeChunk, NormalizedWork, RubyEntry } from "../types.js";

const DEFAULT_MAX_EPISODES = 5;
const DEFAULT_FETCH_DELAY_MS = 1200;
const EPISODES_PER_TOC_PAGE = 100;
const USER_AGENT = "novel-tts-mcp/0.1.0 (local PoC)";

interface NarouEpisodeRef {
  num: number;
  id: string;
  title: string;
}

interface ParsedTocPage {
  title: string;
  author: string;
  episodes: NarouEpisodeRef[];
  lastPage: number;
  hasBodyText: boolean;
}

interface ParsedEpisodePage {
  workTitle: string;
  author: string;
  episodeTitle: string;
  rawHtml: string;
  plainText: string;
  rubyDict: RubyEntry[];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("取得がキャンセルされました"),
    );
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error("取得がキャンセルされました"),
      );
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const ALLOWED_NAROU_HOSTS = new Set(["ncode.syosetu.com"]);

function assertAllowedNarouUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`無効ななろうURLです: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`許可されていないURLスキームです: ${parsed.protocol}`);
  }
  if (!ALLOWED_NAROU_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`小説家になろう以外のホストにはアクセスできません: ${parsed.hostname}`);
  }
  return parsed;
}

async function readTextWithLimit(res: Response, maxBytes: number): Promise<string> {
  const cl = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`レスポンスサイズが上限（${Math.round(maxBytes / (1024 * 1024))}MB）を超えています。`);
  }
  if (!res.body) return "";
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
  return new TextDecoder("utf-8").decode(out);
}

function parseNarouUrl(input: string): { ncode: string; episodeNum?: number } | null {
  const m = input
    .trim()
    .match(/^https?:\/\/ncode\.syosetu\.com\/(n[0-9a-z]{4,16})(?:\/(\d+))?(?:\/)?(?:[?#].*)?$/i);
  if (!m) return null;
  const ncode = m[1].toLowerCase();
  const episodeNum = m[2] ? Number(m[2]) : undefined;
  if (
    episodeNum !== undefined &&
    (!Number.isSafeInteger(episodeNum) || episodeNum <= 0 || episodeNum > 100000)
  ) {
    return null;
  }
  return { ncode, episodeNum };
}

async function fetchHtml(url: string, signal?: AbortSignal): Promise<string> {
  let currentUrl = assertAllowedNarouUrl(url).toString();
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
      : AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const res = await fetch(currentUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en;q=0.8",
      },
      redirect: "manual",
      signal: reqSignal,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc) {
        throw new Error(`リダイレクト先が空です (${res.status}): ${currentUrl}`);
      }
      currentUrl = assertAllowedNarouUrl(new URL(loc, currentUrl).toString()).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Failed to fetch Narou page (${res.status} ${res.statusText}): ${currentUrl}`);
    }
    return await readTextWithLimit(res, MAX_RESPONSE_BYTES);
  }
  throw new Error(`リダイレクト回数が上限（${MAX_REDIRECTS}回）を超えました: ${url}`);
}

function cleanAuthorName(raw: string): string {
  return raw
    .replace(/^作者[：:]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function selectMainBodyElement($: cheerio.CheerioAPI) {
  // 現行DOMではまえがき(--preface)・あとがき(--afterword)を除外した本編 .p-novel__text を選ぶ
  const modern = $(
    ".p-novel__text:not(.p-novel__text--preface):not(.p-novel__text--afterword)",
  ).first();
  if (modern.length > 0) return modern;
  // 旧DOMフォールバック
  return $("#novel_honbun").first();
}

function extractRubyBase($ruby: cheerio.Cheerio<any>): string {
  const rbEl = $ruby.find("rb");
  if (rbEl.length > 0) {
    return rbEl.text().trim();
  }
  const $clone = $ruby.clone();
  $clone.find("rt,rp").remove();
  return $clone.text().trim();
}

function parseEpisodeHtml(html: string, ncode: string): ParsedEpisodePage {
  const $ = cheerio.load(html);

  const pageTitle = $("title").first().text().trim();
  let episodeTitle = $("h1.p-novel__title, .novel_subtitle").first().text().trim();

  // 連載エピソードページのヘッダ (.c-announce) から作品名・作者名を抽出
  let workTitle = $(`.c-announce a[href="/${ncode}/"], .contents1 a[href="/${ncode}/"]`)
    .first()
    .text()
    .trim();
  let author = cleanAuthorName(
    $(
      '.c-announce a[href*="mypage.syosetu.com"], .p-novel__author a, .p-novel__author, .novel_writername a, .novel_writername',
    )
      .first()
      .text(),
  );

  // <title> からのフォールバック: "作品名 - エピソードタイトル"
  if (!workTitle && pageTitle.includes(" - ")) {
    const idx = pageTitle.indexOf(" - ");
    workTitle = pageTitle.slice(0, idx).trim();
    if (!episodeTitle) {
      episodeTitle = pageTitle.slice(idx + 3).trim();
    }
  }
  if (!workTitle) {
    workTitle = episodeTitle || pageTitle || "無題";
  }

  const bodyEl = selectMainBodyElement($);
  if (bodyEl.length === 0) {
    throw new Error("小説家になろうの本文要素(.p-novel__text / #novel_honbun)が見つかりませんでした。");
  }

  // <ruby> からルビ辞書を抽出
  const rubyMap = new Map<string, string>();
  bodyEl.find("ruby").each((_, el) => {
    const $ruby = $(el);
    const rb = extractRubyBase($ruby);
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
    const lineHtml = ($p.html() ?? "").trim();
    if (!lineHtml) return;

    const $line = cheerio.load(lineHtml, null, false);
    $line("br").replaceWith(" ");
    $line("ruby").each((__, rEl) => {
      const $r = $line(rEl);
      const rb = extractRubyBase($r);
      const rt = $r.find("rt").text().trim();
      $r.replaceWith(rt ? `${rb}(${rt})` : rb);
    });

    const plain = $line.text().replace(/　+/g, " ").replace(/\s+/g, " ").trim();
    if (!plain) return;

    htmlLines.push(`<p>${lineHtml}</p>`);
    textLines.push(plain);
  });

  if (textLines.length === 0) {
    throw new Error("小説家になろうのエピソード本文が空でした。");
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

function parseTocPage(html: string, ncode: string): ParsedTocPage {
  const $ = cheerio.load(html);
  const title =
    $("h1.p-novel__title, .novel_title").first().text().trim() ||
    $("title").first().text().trim() ||
    "無題";
  const author =
    cleanAuthorName(
      $(".p-novel__author a, .p-novel__author, .novel_writername a, .novel_writername")
        .first()
        .text(),
    ) || "不明";

  const epRe = new RegExp(`^/${ncode}/(\\d+)/?$`, "i");
  const episodes: NarouEpisodeRef[] = [];
  const seen = new Set<number>();

  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") ?? "").trim();
    const m = href.match(epRe);
    if (!m) return;
    const num = Number(m[1]);
    if (!Number.isInteger(num) || num <= 0 || seen.has(num)) return;
    seen.add(num);
    const epTitle = $(el).text().trim() || `第${num}話`;
    episodes.push({ num, id: String(num), title: epTitle });
  });

  episodes.sort((a, b) => a.num - b.num);

  let lastPage = 1;
  const pageRe = new RegExp(`^/${ncode}/\\?p=(\\d+)$`, "i");
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") ?? "").trim();
    const m = href.match(pageRe);
    if (m) {
      const p = Number(m[1]);
      if (Number.isInteger(p) && p > lastPage) {
        lastPage = p;
      }
    }
  });

  const hasBodyText = selectMainBodyElement($).length > 0;

  return {
    title,
    author,
    episodes,
    lastPage,
    hasBodyText,
  };
}

export class NarouPlugin implements NovelSourcePlugin {
  readonly id = "narou";
  readonly name = "小説家になろう";
  readonly description =
    "小説家になろうの作品URL(https://ncode.syosetu.com/<ncode>/)またはエピソードURLを取得し、ルビ辞書とエピソード一覧へ正規化します。";

  private readonly maxEpisodes: number;
  private readonly fetchDelayMs: number;

  constructor(options?: { maxEpisodes?: number; fetchDelayMs?: number }) {
    const envMax = Number(process.env.NAROU_MAX_EPISODES);
    const envDelay = Number(process.env.NAROU_FETCH_DELAY_MS);
    this.maxEpisodes =
      options?.maxEpisodes ??
      (Number.isFinite(envMax) && envMax > 0 ? Math.min(envMax, 50) : DEFAULT_MAX_EPISODES);
    this.fetchDelayMs =
      options?.fetchDelayMs ??
      (Number.isFinite(envDelay) && envDelay >= 300 ? envDelay : DEFAULT_FETCH_DELAY_MS);
  }

  canHandle(input: string): boolean {
    return parseNarouUrl(input) !== null;
  }

  canFetchMore(work: NormalizedWork): boolean {
    if (work.sourceId !== this.id) return false;
    if (parseNarouUrl(work.sourceUrl) === null) return false;
    if (work.episodes.length === 1 && work.episodes[0]?.sourceEpisodeId === "short") {
      return false;
    }
    return true;
  }

  /**
   * ページネーションを考慮して、指定開始話数以降の目次と総話数を最小限のリクエストで取得する。
   */
  private async loadTocPages(params: {
    ncode: string;
    startFromEpisodeNum?: number;
    maxNeededCount?: number;
    signal?: AbortSignal;
  }): Promise<{
    title: string;
    author: string;
    episodes: NarouEpisodeRef[];
    totalRemoteEpisodes: number;
    isShortStory: boolean;
    firstPageHtml: string;
  }> {
    const workUrl = `https://ncode.syosetu.com/${params.ncode}/`;
    const firstHtml = await fetchHtml(workUrl, params.signal);
    const firstToc = parseTocPage(firstHtml, params.ncode);

    // 短編小説（目次リンクがなくトップページに直接本文がある）
    if (firstToc.episodes.length === 0 && firstToc.hasBodyText) {
      return {
        title: firstToc.title,
        author: firstToc.author,
        episodes: [],
        totalRemoteEpisodes: 1,
        isShortStory: true,
        firstPageHtml: firstHtml,
      };
    }

    if (firstToc.episodes.length === 0) {
      throw new Error(
        `小説家になろう作品(${params.ncode})のエピソード一覧を取得できませんでした。`,
      );
    }

    const pageCache = new Map<number, ParsedTocPage>([[1, firstToc]]);
    const fetchPage = async (pageNum: number): Promise<ParsedTocPage> => {
      const cached = pageCache.get(pageNum);
      if (cached) return cached;
      await sleep(Math.min(500, this.fetchDelayMs), params.signal);
      const html = await fetchHtml(`${workUrl}?p=${pageNum}`, params.signal);
      const parsed = parseTocPage(html, params.ncode);
      pageCache.set(pageNum, parsed);
      return parsed;
    };

    const startEp = Math.max(1, params.startFromEpisodeNum ?? 1);
    const startPage = Math.min(
      firstToc.lastPage,
      Math.floor((startEp - 1) / EPISODES_PER_TOC_PAGE) + 1,
    );

    const collectedMap = new Map<number, NarouEpisodeRef>();
    const addPageEpisodes = (tocPage: ParsedTocPage) => {
      for (const ep of tocPage.episodes) {
        if (!collectedMap.has(ep.num)) {
          collectedMap.set(ep.num, ep);
        }
      }
    };

    addPageEpisodes(firstToc);

    const hasEnoughMatching = (maxNeeded?: number) => {
      if (maxNeeded === undefined || maxNeeded <= 0) return false;
      let count = 0;
      for (const e of collectedMap.values()) {
        if (e.num >= startEp) count++;
      }
      return count >= maxNeeded;
    };

    if (firstToc.lastPage > 1) {
      const maxNeeded = params.maxNeededCount;
      if (!hasEnoughMatching(maxNeeded)) {
        // 削除済み話（欠番）により startPage が startEp を飛び越えている場合は前ページへ補正する
        let actualStartPage = Math.max(2, startPage);
        if (actualStartPage > 2) {
          const probe = await fetchPage(actualStartPage);
          addPageEpisodes(probe);
          while (
            actualStartPage > 2 &&
            probe.episodes.length > 0 &&
            probe.episodes[0].num > startEp
          ) {
            actualStartPage--;
            const prevData = await fetchPage(actualStartPage);
            addPageEpisodes(prevData);
            if (prevData.episodes.length > 0 && prevData.episodes[0].num <= startEp) {
              break;
            }
          }
        }

        for (let p = Math.max(2, actualStartPage); p <= firstToc.lastPage; p++) {
          if (hasEnoughMatching(maxNeeded)) break;
          const pageData = await fetchPage(p);
          addPageEpisodes(pageData);
          if (hasEnoughMatching(maxNeeded)) break;
        }
      }

      // 総話数を正確に算出するため最終ページだけ未取得なら確認する
      if (!pageCache.has(firstToc.lastPage)) {
        const lastData = await fetchPage(firstToc.lastPage);
        addPageEpisodes(lastData);
      }
    }

    const allCollected = [...collectedMap.values()].sort((a, b) => a.num - b.num);
    const lastPageData = pageCache.get(firstToc.lastPage);
    const maxEpisodeNum =
      lastPageData && lastPageData.episodes.length > 0
        ? lastPageData.episodes[lastPageData.episodes.length - 1].num
        : allCollected[allCollected.length - 1]?.num ?? allCollected.length;

    return {
      title: firstToc.title,
      author: firstToc.author,
      episodes: allCollected,
      totalRemoteEpisodes: Math.max(allCollected.length, maxEpisodeNum),
      isShortStory: false,
      firstPageHtml: firstHtml,
    };
  }

  async fetchWork(url: string): Promise<NormalizedWork> {
    const parsed = parseNarouUrl(url);
    if (!parsed) {
      throw new Error(`Invalid Narou URL: ${url}`);
    }

    // 1. 個別エピソードURLの場合はその1話のみ取得（後から続き取得も可能）
    if (parsed.episodeNum !== undefined) {
      const epUrl = `https://ncode.syosetu.com/${parsed.ncode}/${parsed.episodeNum}/`;
      const epHtml = await fetchHtml(epUrl);
      const epData = parseEpisodeHtml(epHtml, parsed.ncode);

      return {
        workKey: `narou_${parsed.ncode}_${parsed.episodeNum}`,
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
            sourceEpisodeId: String(parsed.episodeNum),
            sourceUrl: epUrl,
          },
        ],
      };
    }

    // 2. 作品トップURL（連載 or 短編）
    const workUrl = `https://ncode.syosetu.com/${parsed.ncode}/`;
    const tocInfo = await this.loadTocPages({
      ncode: parsed.ncode,
      startFromEpisodeNum: 1,
      maxNeededCount: this.maxEpisodes,
    });

    if (tocInfo.isShortStory) {
      const epData = parseEpisodeHtml(tocInfo.firstPageHtml, parsed.ncode);
      return {
        workKey: `narou_${parsed.ncode}`,
        sourceId: this.id,
        sourceUrl: workUrl,
        title: tocInfo.title || epData.workTitle,
        author: tocInfo.author || epData.author,
        fetchedAt: new Date().toISOString(),
        totalRemoteEpisodes: 1,
        rubyDict: epData.rubyDict,
        episodes: [
          {
            episodeId: "ep_001",
            title: epData.episodeTitle || tocInfo.title,
            rawHtml: epData.rawHtml,
            plainText: epData.plainText,
            sourceEpisodeId: "short",
            sourceUrl: workUrl,
          },
        ],
      };
    }

    const targetRefs = tocInfo.episodes.slice(0, this.maxEpisodes);
    const rubyMap = new Map<string, string>();
    const episodes: EpisodeChunk[] = [];

    for (let i = 0; i < targetRefs.length; i++) {
      if (i > 0) {
        await sleep(this.fetchDelayMs);
      }
      const ref = targetRefs[i];
      const epUrl = `https://ncode.syosetu.com/${parsed.ncode}/${ref.num}/`;
      const epHtml = await fetchHtml(epUrl);
      const epData = parseEpisodeHtml(epHtml, parsed.ncode);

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
        sourceEpisodeId: ref.id,
        sourceUrl: epUrl,
      });
    }

    const rubyDict: RubyEntry[] = [...rubyMap.entries()].map(([surface, reading]) => ({
      surface,
      reading,
    }));

    return {
      workKey: `narou_${parsed.ncode}`,
      sourceId: this.id,
      sourceUrl: workUrl,
      title: tocInfo.title,
      author: tocInfo.author,
      fetchedAt: new Date().toISOString(),
      totalRemoteEpisodes: tocInfo.totalRemoteEpisodes,
      rubyDict,
      episodes,
    };
  }

  /**
   * 既存作品の目次を再確認し、未取得の続きエピソードや新着更新分を順次ダウンロードして追記する。
   * 100話超のページネーションと途中キャンセル時の完了分保護に対応する。
   */
  async fetchMoreEpisodes(params: FetchMoreEpisodesParams): Promise<FetchMoreEpisodesResult> {
    const parsed = parseNarouUrl(params.work.sourceUrl);
    if (!parsed) {
      throw new Error(`小説家になろうURLを解釈できませんでした: ${params.work.sourceUrl}`);
    }

    params.onProgress?.({
      completed: 0,
      total: 1,
      addedCount: 0,
      message: "小説家になろうの目次ページからエピソード一覧を確認中...",
    });

    const existingEpisodes: EpisodeChunk[] = params.work.episodes.map((ep) => ({ ...ep }));
    const knownNums = new Set<number>();
    let maxKnownNum = 0;

    for (let i = 0; i < existingEpisodes.length; i++) {
      const ep = existingEpisodes[i];
      if (!ep.sourceEpisodeId && parsed.episodeNum !== undefined && i === 0) {
        ep.sourceEpisodeId = String(parsed.episodeNum);
        ep.sourceUrl = `https://ncode.syosetu.com/${parsed.ncode}/${parsed.episodeNum}/`;
      }
      const n = Number(ep.sourceEpisodeId);
      if (Number.isInteger(n) && n > 0) {
        knownNums.add(n);
        maxKnownNum = Math.max(maxKnownNum, n);
      }
    }

    const nextStartNum =
      maxKnownNum > 0
        ? maxKnownNum + 1
        : parsed.episodeNum !== undefined
          ? parsed.episodeNum + 1
          : existingEpisodes.length + 1;

    const requestedLimit =
      params.count && Number.isFinite(params.count) && params.count > 0
        ? Math.trunc(params.count)
        : undefined;

    const tocInfo = await this.loadTocPages({
      ncode: parsed.ncode,
      startFromEpisodeNum: nextStartNum,
      maxNeededCount: requestedLimit,
      signal: params.signal,
    });

    if (tocInfo.isShortStory) {
      return {
        updatedWork: {
          ...params.work,
          totalRemoteEpisodes: 1,
          episodes: existingEpisodes,
        },
        addedEpisodes: [],
        totalRemoteEpisodes: 1,
        remainingEpisodes: 0,
        cancelled: false,
      };
    }

    // 未設定の旧データがあれば連番補完
    for (let i = 0; i < existingEpisodes.length; i++) {
      const ep = existingEpisodes[i];
      if (!ep.sourceEpisodeId) {
        const fallbackNum = parsed.episodeNum !== undefined ? parsed.episodeNum + i : i + 1;
        ep.sourceEpisodeId = String(fallbackNum);
        ep.sourceUrl = `https://ncode.syosetu.com/${parsed.ncode}/${fallbackNum}/`;
        knownNums.add(fallbackNum);
      }
    }

    const minAllowedNum = parsed.episodeNum !== undefined ? parsed.episodeNum + 1 : 1;
    const pendingRefs = tocInfo.episodes.filter(
      (r) => r.num >= minAllowedNum && !knownNums.has(r.num),
    );

    const totalRemoteEpisodes =
      parsed.episodeNum !== undefined
        ? Math.max(existingEpisodes.length, tocInfo.totalRemoteEpisodes - parsed.episodeNum + 1)
        : tocInfo.totalRemoteEpisodes;

    if (pendingRefs.length === 0) {
      const updatedWork: NormalizedWork = {
        ...params.work,
        title: tocInfo.title || params.work.title,
        author: tocInfo.author || params.work.author,
        totalRemoteEpisodes,
        episodes: existingEpisodes,
      };
      return {
        updatedWork,
        addedEpisodes: [],
        totalRemoteEpisodes,
        remainingEpisodes: 0,
        cancelled: false,
      };
    }

    const targetRefs =
      requestedLimit !== undefined ? pendingRefs.slice(0, requestedLimit) : pendingRefs;

    let maxEpNum = 0;
    for (const ep of existingEpisodes) {
      const m = ep.episodeId.match(/^ep_(\d+)$/);
      if (m) {
        maxEpNum = Math.max(maxEpNum, Number(m[1]));
      }
    }
    if (maxEpNum < existingEpisodes.length) {
      maxEpNum = existingEpisodes.length;
    }

    const rubyMap = new Map<string, string>(
      params.work.rubyDict.map((r) => [r.surface, r.reading]),
    );
    const addedEpisodes: EpisodeChunk[] = [];
    let cancelled = false;

    for (let i = 0; i < targetRefs.length; i++) {
      const ref = targetRefs[i];
      params.onProgress?.({
        completed: i,
        total: targetRefs.length,
        addedCount: addedEpisodes.length,
        episodeTitle: ref.title,
        message: `続きを取得中 (${i + 1}/${targetRefs.length}): ${ref.title}`,
      });

      try {
        await sleep(i === 0 ? Math.min(400, this.fetchDelayMs) : this.fetchDelayMs, params.signal);
        const epUrl = `https://ncode.syosetu.com/${parsed.ncode}/${ref.num}/`;
        const epHtml = await fetchHtml(epUrl, params.signal);
        const epData = parseEpisodeHtml(epHtml, parsed.ncode);

        for (const r of epData.rubyDict) {
          if (!rubyMap.has(r.surface)) {
            rubyMap.set(r.surface, r.reading);
          }
        }

        const nextEpId = `ep_${String(maxEpNum + addedEpisodes.length + 1).padStart(3, "0")}`;
        addedEpisodes.push({
          episodeId: nextEpId,
          title: epData.episodeTitle || ref.title,
          rawHtml: epData.rawHtml,
          plainText: epData.plainText,
          sourceEpisodeId: ref.id,
          sourceUrl: epUrl,
        });
        knownNums.add(ref.num);
      } catch (err) {
        if (params.signal?.aborted) {
          cancelled = true;
          break;
        }
        throw err;
      }
    }

    const finalEpisodes = [...existingEpisodes, ...addedEpisodes];
    const remainingEpisodes = Math.max(0, totalRemoteEpisodes - finalEpisodes.length);
    const mergedRubyDict: RubyEntry[] = [...rubyMap.entries()].map(([surface, reading]) => ({
      surface,
      reading,
    }));

    const updatedWork: NormalizedWork = {
      ...params.work,
      title: tocInfo.title || params.work.title,
      author: tocInfo.author || params.work.author,
      fetchedAt: addedEpisodes.length > 0 ? new Date().toISOString() : params.work.fetchedAt,
      totalRemoteEpisodes,
      rubyDict: mergedRubyDict,
      episodes: finalEpisodes,
    };

    return {
      updatedWork,
      addedEpisodes,
      totalRemoteEpisodes,
      remainingEpisodes,
      cancelled,
    };
  }
}
