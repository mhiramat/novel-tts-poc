import * as cheerio from "cheerio";
import type {
  FetchMoreEpisodesParams,
  FetchMoreEpisodesResult,
  NovelSourcePlugin,
} from "./base.js";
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

function parseKakuyomuUrl(input: string): { workId: string; episodeId?: string } | null {
  const m = input
    .trim()
    .match(/^https?:\/\/kakuyomu\.jp\/works\/(\d+)(?:\/episodes\/(\d+))?(?:[/?#].*)?$/i);
  if (!m) return null;
  return { workId: m[1], episodeId: m[2] };
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const ALLOWED_KAKUYOMU_HOSTS = new Set(["kakuyomu.jp", "www.kakuyomu.jp"]);

function assertAllowedKakuyomuUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`無効なカクヨムURLです: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`許可されていないURLスキームです: ${parsed.protocol}`);
  }
  if (!ALLOWED_KAKUYOMU_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`カクヨム以外のホストにはアクセスできません: ${parsed.hostname}`);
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

async function fetchHtml(url: string, signal?: AbortSignal): Promise<string> {
  let currentUrl = assertAllowedKakuyomuUrl(url).toString();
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
      currentUrl = assertAllowedKakuyomuUrl(new URL(loc, currentUrl).toString()).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Failed to fetch Kakuyomu page (${res.status} ${res.statusText}): ${currentUrl}`);
    }
    return await readTextWithLimit(res, MAX_RESPONSE_BYTES);
  }
  throw new Error(`リダイレクト回数が上限（${MAX_REDIRECTS}回）を超えました: ${url}`);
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
    $line("br").replaceWith(" ");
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
      if (apollo && typeof apollo === "object") {
        const workKeyRef = `Work:${workId}`;
        const workObj = Object.hasOwn(apollo, workKeyRef) ? apollo[workKeyRef] : undefined;
        if (workObj) {
          const title = typeof workObj.title === "string" ? workObj.title.trim() : "無題";
          let author = "不明";
          const authorRef = workObj.author as { __ref?: string } | undefined;
          if (authorRef?.__ref && Object.hasOwn(apollo, authorRef.__ref)) {
            const act = apollo[authorRef.__ref]?.activityName;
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
              if (!tocRef?.__ref || !Object.hasOwn(apollo, tocRef.__ref)) continue;
              const chapterObj = apollo[tocRef.__ref];
              const epUnions = chapterObj?.episodeUnions as
                | Array<{ __ref?: string }>
                | undefined;
              if (!Array.isArray(epUnions)) continue;
              for (const eu of epUnions) {
                if (!eu?.__ref || !Object.hasOwn(apollo, eu.__ref)) continue;
                const epObj = apollo[eu.__ref];
                const epId =
                  typeof epObj?.id === "string" && /^\d+$/.test(epObj.id) ? epObj.id : "";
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

  canFetchMore(work: NormalizedWork): boolean {
    return work.sourceId === this.id && parseKakuyomuUrl(work.sourceUrl) !== null;
  }

  async fetchWork(url: string): Promise<NormalizedWork> {
    const parsed = parseKakuyomuUrl(url);
    if (!parsed) {
      throw new Error(`Invalid Kakuyomu URL: ${url}`);
    }

    // 1. 個別エピソードURLの場合はその1話のみ取得（後から続き取得も可能）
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
            sourceEpisodeId: parsed.episodeId,
            sourceUrl: epUrl,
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
        sourceEpisodeId: ref.id,
        sourceUrl: epUrl,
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
      totalRemoteEpisodes: toc.episodes.length,
      rubyDict,
      episodes,
    };
  }

  /**
   * 既存作品の目次(TOC)を再取得し、未取得の続きエピソード（または連載の新着エピソード）を順次ダウンロードして追記する。
   * 途中キャンセル時も、それまでに取得完了したエピソードは破棄せず保存用データへ反映する。
   */
  async fetchMoreEpisodes(params: FetchMoreEpisodesParams): Promise<FetchMoreEpisodesResult> {
    const parsed = parseKakuyomuUrl(params.work.sourceUrl);
    if (!parsed) {
      throw new Error(`カクヨムURLを解釈できませんでした: ${params.work.sourceUrl}`);
    }

    params.onProgress?.({
      completed: 0,
      total: 1,
      addedCount: 0,
      message: "カクヨムの目次ページからエピソード一覧を確認中...",
    });

    const workUrl = `https://kakuyomu.jp/works/${parsed.workId}`;
    const workHtml = await fetchHtml(workUrl, params.signal);
    const toc = parseWorkToc(workHtml, parsed.workId);

    // 既存エピソード配列を複製し、旧データで sourceEpisodeId が未設定のものは目次から後方互換補完する
    const existingEpisodes: EpisodeChunk[] = params.work.episodes.map((ep) => ({ ...ep }));
    const knownSourceIds = new Set<string>();
    for (const ep of existingEpisodes) {
      if (ep.sourceEpisodeId) {
        knownSourceIds.add(ep.sourceEpisodeId);
      }
    }

    for (let i = 0; i < existingEpisodes.length; i++) {
      const ep = existingEpisodes[i];
      if (ep.sourceEpisodeId) continue;

      if (parsed.episodeId && i === 0 && !knownSourceIds.has(parsed.episodeId)) {
        ep.sourceEpisodeId = parsed.episodeId;
        ep.sourceUrl = `https://kakuyomu.jp/works/${parsed.workId}/episodes/${parsed.episodeId}`;
        knownSourceIds.add(parsed.episodeId);
        continue;
      }

      // 1) 同インデックスかつタイトル一致、2) TOC全体で未割当タイトル一致、3) 同インデックス未割当 の順で照合
      const normTitle = ep.title.trim();
      let matchedRef: KakuyomuEpisodeRef | undefined;
      const sameIdxRef = toc.episodes[i];
      if (
        sameIdxRef &&
        !knownSourceIds.has(sameIdxRef.id) &&
        sameIdxRef.title.trim() === normTitle
      ) {
        matchedRef = sameIdxRef;
      } else {
        matchedRef = toc.episodes.find(
          (r) => !knownSourceIds.has(r.id) && r.title.trim() === normTitle,
        );
      }
      if (!matchedRef && sameIdxRef && !knownSourceIds.has(sameIdxRef.id)) {
        matchedRef = sameIdxRef;
      }

      if (matchedRef) {
        ep.sourceEpisodeId = matchedRef.id;
        ep.sourceUrl = `https://kakuyomu.jp/works/${parsed.workId}/episodes/${matchedRef.id}`;
        knownSourceIds.add(matchedRef.id);
      }
    }

    // 個別エピソードURLから始めた作品はその開始話以降の目次を対象とし、作品URLなら目次全体から未取得分を対象とする
    let searchStartIdx = 0;
    if (parsed.episodeId) {
      const anchorIdx = toc.episodes.findIndex((r) => r.id === parsed.episodeId);
      if (anchorIdx >= 0) {
        searchStartIdx = anchorIdx + 1;
      } else {
        // 開始話が削除/非公開化されていた場合は、既存の既知エピソード末尾の位置を起点にする
        let lastKnownIdx = -1;
        for (let i = toc.episodes.length - 1; i >= 0; i--) {
          if (knownSourceIds.has(toc.episodes[i].id)) {
            lastKnownIdx = i;
            break;
          }
        }
        if (lastKnownIdx >= 0) {
          searchStartIdx = lastKnownIdx + 1;
        } else {
          throw new Error(
            `開始エピソード (${parsed.episodeId}) が作品の目次から見つからないため続きを特定できませんでした。作品トップURLから再取得してください。`,
          );
        }
      }
    }

    const availableScopeRefs = toc.episodes.slice(searchStartIdx);
    const pendingRefs = availableScopeRefs.filter((r) => !knownSourceIds.has(r.id));
    const totalRemoteEpisodes = parsed.episodeId
      ? existingEpisodes.length + pendingRefs.length
      : toc.episodes.length;

    if (pendingRefs.length === 0) {
      const updatedWork: NormalizedWork = {
        ...params.work,
        title: toc.title || params.work.title,
        author: toc.author || params.work.author,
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

    const requestedLimit =
      params.count && Number.isFinite(params.count) && params.count > 0
        ? Math.trunc(params.count)
        : pendingRefs.length;
    const targetRefs = pendingRefs.slice(0, requestedLimit);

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
        const epUrl = `https://kakuyomu.jp/works/${parsed.workId}/episodes/${ref.id}`;
        const epHtml = await fetchHtml(epUrl, params.signal);
        const epData = parseEpisodeHtml(epHtml);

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
        knownSourceIds.add(ref.id);
      } catch (err) {
        if (params.signal?.aborted) {
          cancelled = true;
          break;
        }
        throw err;
      }
    }

    const finalEpisodes = [...existingEpisodes, ...addedEpisodes];
    const remainingEpisodes = availableScopeRefs.filter((r) => !knownSourceIds.has(r.id)).length;
    const mergedRubyDict: RubyEntry[] = [...rubyMap.entries()].map(([surface, reading]) => ({
      surface,
      reading,
    }));

    const updatedWork: NormalizedWork = {
      ...params.work,
      title: toc.title || params.work.title,
      author: toc.author || params.work.author,
      fetchedAt: addedEpisodes.length > 0 ? new Date().toISOString() : params.work.fetchedAt,
      totalRemoteEpisodes: parsed.episodeId
        ? finalEpisodes.length + remainingEpisodes
        : toc.episodes.length,
      rubyDict: mergedRubyDict,
      episodes: finalEpisodes,
    };

    return {
      updatedWork,
      addedEpisodes,
      totalRemoteEpisodes: updatedWork.totalRemoteEpisodes ?? finalEpisodes.length,
      remainingEpisodes,
      cancelled,
    };
  }
}
