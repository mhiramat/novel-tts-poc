/**
 * 依存ゼロの ID3v2.3 タグビルダー（UTF-16LE + BOM / CHAP・CTOC オーディオブックチャプター対応）。
 * Voice Audiobook Player / Smart AudioBook Player / VLC / AntennaPod / Apple Books 等の
 * 主要なオーディオブックプレイヤーでチャプター一覧・スキップ・作品メタデータが認識される。
 */

export interface Id3ChapterInput {
  id: string;
  title: string;
  startTimeMs: number;
  endTimeMs: number;
}

export interface Id3AudiobookTagOptions {
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  track?: string;
  chapters?: Id3ChapterInput[];
}

function encodeSynchsafe32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b[0] = (value >>> 21) & 0x7f;
  b[1] = (value >>> 14) & 0x7f;
  b[2] = (value >>> 7) & 0x7f;
  b[3] = value & 0x7f;
  return b;
}

function encodeUInt32BE(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value >>> 0, 0);
  return b;
}

function buildId3v23Frame(frameId: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(10);
  header.write(frameId, 0, 4, "ascii");
  header.writeUInt32BE(payload.length, 4);
  header.writeUInt16BE(0, 8); // flags
  return Buffer.concat([header, payload]);
}

function encodeUtf16LeWithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

function buildTextFrame(frameId: string, text: string): Buffer {
  // Encoding byte 0x01 = UTF-16 with BOM (ID3v2.3 最大互換)
  const payload = Buffer.concat([Buffer.from([0x01]), encodeUtf16LeWithBom(text)]);
  return buildId3v23Frame(frameId, payload);
}

function buildChapFrame(ch: Id3ChapterInput): Buffer {
  const elemId = Buffer.from(ch.id.replace(/[^a-zA-Z0-9_-]/g, "_"), "latin1");
  const startMs = Math.max(0, Math.round(ch.startTimeMs));
  const endMs = Math.max(startMs, Math.round(ch.endTimeMs));
  const subTit2 = buildTextFrame("TIT2", ch.title);
  const payload = Buffer.concat([
    elemId,
    Buffer.from([0x00]),
    encodeUInt32BE(startMs),
    encodeUInt32BE(endMs),
    encodeUInt32BE(0xffffffff), // start byte offset unused
    encodeUInt32BE(0xffffffff), // end byte offset unused
    subTit2,
  ]);
  return buildId3v23Frame("CHAP", payload);
}

function buildCtocFrame(chapters: Id3ChapterInput[], tocTitle?: string): Buffer {
  const elemId = Buffer.from("toc", "latin1");
  const childIds = chapters.map((ch) =>
    Buffer.concat([
      Buffer.from(ch.id.replace(/[^a-zA-Z0-9_-]/g, "_"), "latin1"),
      Buffer.from([0x00]),
    ]),
  );
  // flags: bit0=ordered (0x01), bit1=top-level (0x02) -> 0x03
  const parts: Buffer[] = [
    elemId,
    Buffer.from([0x00, 0x03, Math.min(255, chapters.length)]),
    ...childIds.slice(0, 255),
  ];
  if (tocTitle) {
    parts.push(buildTextFrame("TIT2", tocTitle));
  }
  return buildId3v23Frame("CTOC", Buffer.concat(parts));
}

export function buildId3v23Tag(options: Id3AudiobookTagOptions): Buffer {
  const frames: Buffer[] = [];
  if (options.title) frames.push(buildTextFrame("TIT2", options.title));
  if (options.artist) {
    frames.push(buildTextFrame("TPE1", options.artist));
    frames.push(buildTextFrame("TPE2", options.artist));
  }
  if (options.album) frames.push(buildTextFrame("TALB", options.album));
  if (options.genre) frames.push(buildTextFrame("TCON", options.genre));
  if (options.track) frames.push(buildTextFrame("TRCK", options.track));

  const chapters = options.chapters ?? [];
  if (chapters.length > 0) {
    const safeChapters = chapters.slice(0, 255);
    frames.push(buildCtocFrame(safeChapters, options.title || options.album || "目次"));
    for (const ch of safeChapters) {
      frames.push(buildChapFrame(ch));
    }
  }

  const body = Buffer.concat(frames);
  const header = Buffer.alloc(10);
  header.write("ID3", 0, 3, "ascii");
  header[3] = 3; // ID3v2.3
  header[4] = 0; // revision 0
  header[5] = 0; // flags
  encodeSynchsafe32(body.length).copy(header, 6);
  return Buffer.concat([header, body]);
}

/**
 * 既存の MP3 バッファ先頭の ID3v2 タグ（もしあれば）を取り除いて生の MP3 フレームを返す。
 */
export function stripLeadingId3v2(mp3Buf: Buffer): Buffer {
  if (mp3Buf.length >= 10 && mp3Buf.toString("ascii", 0, 3) === "ID3") {
    const size =
      ((mp3Buf[6] & 0x7f) << 21) |
      ((mp3Buf[7] & 0x7f) << 14) |
      ((mp3Buf[8] & 0x7f) << 7) |
      (mp3Buf[9] & 0x7f);
    const hasFooter = (mp3Buf[5] & 0x10) !== 0;
    const totalHeader = 10 + size + (hasFooter ? 10 : 0);
    if (totalHeader < mp3Buf.length) {
      return mp3Buf.subarray(totalHeader);
    }
  }
  return mp3Buf;
}

/**
 * MP3 バッファに新しい ID3v2.3 タグ（チャプター含む）を上書き付与して返す。
 */
export function applyId3v23TagToMp3(
  mp3Buf: Buffer,
  options: Id3AudiobookTagOptions,
): Buffer {
  const tag = buildId3v23Tag(options);
  const audioFrames = stripLeadingId3v2(mp3Buf);
  return Buffer.concat([tag, audioFrames]);
}
