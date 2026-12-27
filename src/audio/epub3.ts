/**
 * 依存ゼロの W3C EPUB 3.3 Media Overlays (オーディオ EPUB / SMIL 3.0) パッケージビルダー。
 * Thorium Reader / Apple Books / Readium / Storyteller / Calibre 等の
 * EPUB3 Media Overlays 対応リーダーで、本文の同期ハイライト再生・タップ再生・目次移動が行える。
 */

export interface EpubSegmentTiming {
  id: number;
  type: "narration" | "dialogue";
  speakerName: string;
  displayText: string;
  startMs: number;
  endMs: number;
}

export interface EpubEpisodeInput {
  episodeId: string;
  title: string;
  durationMs: number;
  mp3Data: Buffer;
  segments: EpubSegmentTiming[];
}

export interface EpubZipEntrySpec {
  name: string;
  data: Buffer;
  compress: boolean;
  forceRawName?: boolean;
}

const SAFE_EPUB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function escapeXml(text: string): string {
  // XML 1.0 で禁止されている制御文字および非文字を除去してからエスケープする
  return String(text ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * ミリ秒を SMIL 3.0 Clock Value ("HH:MM:SS.mmm") へ変換する。
 */
export function formatSmilClock(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  const hours = Math.floor(safe / 3600000);
  const minutes = Math.floor((safe % 3600000) / 60000);
  const seconds = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

function buildContainerXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;
}

function buildStyleCss(): string {
  return `@charset "UTF-8";
body {
  font-family: "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif;
  line-height: 1.85;
  margin: 1.2em;
  color: #1f2328;
}
h1.ep-title {
  font-size: 1.3em;
  margin: 0 0 1.2em;
  padding-bottom: 0.4em;
  border-bottom: 1px solid #d0d7de;
}
p.seg {
  margin: 0 0 0.9em;
  padding: 0.15em 0.35em;
  border-radius: 4px;
}
p.seg.dialogue {
  border-left: 3px solid #3d7a78;
  padding-left: 0.65em;
}
.-epub-media-overlay-active {
  background-color: #fff3c4 !important;
  color: #1f2328 !important;
}
`;
}

function buildEpisodeXhtml(workTitle: string, ep: EpubEpisodeInput): string {
  const paragraphs = ep.segments
    .map((seg) => {
      const segId = `seg_${String(seg.id).padStart(4, "0")}`;
      const cls = seg.type === "dialogue" ? "seg dialogue" : "seg narration";
      const escapedLines = escapeXml(seg.displayText).replace(/\r?\n/g, "<br/>");
      return `    <p id="${segId}" class="${cls}">${escapedLines}</p>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja" lang="ja">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(ep.title)} - ${escapeXml(workTitle)}</title>
  <link rel="stylesheet" type="text/css" href="../style.css"/>
</head>
<body>
  <section epub:type="chapter" id="ch_${escapeXml(ep.episodeId)}">
    <h1 class="ep-title">${escapeXml(ep.title)}</h1>
${paragraphs}
  </section>
</body>
</html>
`;
}

function buildEpisodeSmil(ep: EpubEpisodeInput): string {
  const safeEpId = escapeXml(encodeURIComponent(ep.episodeId));
  const xhtmlRef = `../text/${safeEpId}.xhtml`;
  const audioRef = `../audio/${safeEpId}.mp3`;
  const pars = ep.segments
    .map((seg) => {
      const segId = `seg_${String(seg.id).padStart(4, "0")}`;
      const parId = `par_${String(seg.id).padStart(4, "0")}`;
      const clipBeginMs = Number.isFinite(seg.startMs) ? Math.max(0, seg.startMs) : 0;
      const clipEndMs = Number.isFinite(seg.endMs)
        ? Math.max(clipBeginMs, seg.endMs)
        : clipBeginMs;
      return [
        `      <par id="${parId}">`,
        `        <text src="${xhtmlRef}#${segId}"/>`,
        `        <audio src="${audioRef}" clipBegin="${formatSmilClock(clipBeginMs)}" clipEnd="${formatSmilClock(clipEndMs)}"/>`,
        `      </par>`,
      ].join("\n");
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<smil xmlns="http://www.w3.org/ns/SMIL" xmlns:epub="http://www.idpf.org/2007/ops" version="3.0">
  <body>
    <seq id="seq_${escapeXml(ep.episodeId)}" epub:textref="${xhtmlRef}" epub:type="bodymatter chapter">
${pars}
    </seq>
  </body>
</smil>
`;
}

function buildNavXhtml(workTitle: string, episodes: EpubEpisodeInput[]): string {
  const items = episodes
    .map(
      (ep) =>
        `      <li><a href="text/${escapeXml(ep.episodeId)}.xhtml">${escapeXml(ep.title)}</a></li>`,
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja" lang="ja">
<head>
  <meta charset="UTF-8"/>
  <title>目次 - ${escapeXml(workTitle)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>目次</h1>
    <ol>
${items}
    </ol>
  </nav>
</body>
</html>
`;
}

function buildContentOpf(params: {
  bookUuid: string;
  title: string;
  author: string;
  modifiedIso: string;
  episodes: EpubEpisodeInput[];
}): string {
  const totalDurationMs = params.episodes.reduce((acc, ep) => acc + ep.durationMs, 0);

  const smilDurations = params.episodes
    .filter((ep) => ep.segments.length > 0)
    .map(
      (ep) =>
        `    <meta property="media:duration" refines="#smil_${escapeXml(ep.episodeId)}">${formatSmilClock(ep.durationMs)}</meta>`,
    )
    .join("\n");

  const manifestItems = [
    `    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `    <item id="css" href="style.css" media-type="text/css"/>`,
    ...params.episodes.flatMap((ep) => {
      const id = escapeXml(ep.episodeId);
      if (ep.segments.length === 0) {
        return [
          `    <item id="text_${id}" href="text/${id}.xhtml" media-type="application/xhtml+xml"/>`,
        ];
      }
      return [
        `    <item id="text_${id}" href="text/${id}.xhtml" media-type="application/xhtml+xml" media-overlay="smil_${id}"/>`,
        `    <item id="smil_${id}" href="smil/${id}.smil" media-type="application/smil+xml"/>`,
        `    <item id="audio_${id}" href="audio/${id}.mp3" media-type="audio/mpeg"/>`,
      ];
    }),
  ].join("\n");

  const spineItems = params.episodes
    .map((ep) => `    <itemref idref="text_${escapeXml(ep.episodeId)}"/>`)
    .join("\n");
  const creatorXml = params.author?.trim()
    ? `\n    <dc:creator>${escapeXml(params.author.trim())}</dc:creator>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="ja">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">urn:uuid:${escapeXml(params.bookUuid)}</dc:identifier>
    <dc:title>${escapeXml(params.title)}</dc:title>${creatorXml}
    <dc:language>ja</dc:language>
    <meta property="dcterms:modified">${escapeXml(params.modifiedIso)}</meta>
    <meta property="media:active-class">-epub-media-overlay-active</meta>
    <meta property="media:playback-active-class">-epub-media-overlay-playing</meta>
    <meta property="media:duration">${formatSmilClock(totalDurationMs)}</meta>
${smilDurations}
  </metadata>
  <manifest>
${manifestItems}
  </manifest>
  <spine>
${spineItems}
  </spine>
</package>
`;
}

/**
 * EPUB 3.3 規格に準拠した ZIP エントリ配列を構築する。
 * 先頭エントリは必ず無圧縮(STORE)の "mimetype" ("application/epub+zip")。
 */
export function buildEpub3Entries(params: {
  bookUuid: string;
  title: string;
  author: string;
  episodes: EpubEpisodeInput[];
}): EpubZipEntrySpec[] {
  const seenEpisodeIds = new Set<string>();
  for (const ep of params.episodes) {
    if (!SAFE_EPUB_ID_RE.test(ep.episodeId)) {
      throw new Error(`Invalid EPUB episodeId: "${ep.episodeId}"`);
    }
    if (seenEpisodeIds.has(ep.episodeId)) {
      throw new Error(`Duplicate EPUB episodeId: "${ep.episodeId}"`);
    }
    seenEpisodeIds.add(ep.episodeId);

    const seenSegIds = new Set<number>();
    for (const seg of ep.segments) {
      if (!Number.isInteger(seg.id) || seg.id < 0 || seenSegIds.has(seg.id)) {
        throw new Error(`Invalid or duplicate segment id ${seg.id} in episode "${ep.episodeId}"`);
      }
      seenSegIds.add(seg.id);
    }
  }

  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const entries: EpubZipEntrySpec[] = [
    // W3C EPUB OCF 仕様: 先頭ファイルは無圧縮 STORE の "mimetype" でなければならない
    {
      name: "mimetype",
      data: Buffer.from("application/epub+zip", "ascii"),
      compress: false,
      forceRawName: true,
    },
    {
      name: "META-INF/container.xml",
      data: Buffer.from(buildContainerXml(), "utf-8"),
      compress: true,
    },
    {
      name: "OEBPS/content.opf",
      data: Buffer.from(
        buildContentOpf({
          bookUuid: params.bookUuid,
          title: params.title,
          author: params.author,
          modifiedIso,
          episodes: params.episodes,
        }),
        "utf-8",
      ),
      compress: true,
    },
    {
      name: "OEBPS/nav.xhtml",
      data: Buffer.from(buildNavXhtml(params.title, params.episodes), "utf-8"),
      compress: true,
    },
    {
      name: "OEBPS/style.css",
      data: Buffer.from(buildStyleCss(), "utf-8"),
      compress: true,
    },
  ];

  for (const ep of params.episodes) {
    entries.push({
      name: `OEBPS/text/${ep.episodeId}.xhtml`,
      data: Buffer.from(buildEpisodeXhtml(params.title, ep), "utf-8"),
      compress: true,
    });
    if (ep.segments.length > 0) {
      entries.push({
        name: `OEBPS/smil/${ep.episodeId}.smil`,
        data: Buffer.from(buildEpisodeSmil(ep), "utf-8"),
        compress: true,
      });
      // MP3 は既に圧縮済みのため STORE で高速格納
      entries.push({
        name: `OEBPS/audio/${ep.episodeId}.mp3`,
        data: ep.mp3Data,
        compress: false,
      });
    }
  }

  return entries;
}
