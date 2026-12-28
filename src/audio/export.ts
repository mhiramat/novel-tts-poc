import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { JobPhase } from "../types.js";
import type { WorkStore } from "../store.js";
import { applyId3v23TagToMp3, type Id3ChapterInput } from "./id3.js";
import { buildEpub3Entries, type EpubEpisodeInput } from "./epub3.js";
import {
  buildStandaloneHtmlPlayer,
  type StandalonePlayerEpisode,
} from "./html_player.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_SEGMENT_OPUS_BITRATE = 48000;

export type AudioExportFormat = "wav" | "mp3" | "opus" | "ogg" | "flac";

export const AUDIO_EXPORT_FORMATS: readonly AudioExportFormat[] = [
  "wav",
  "mp3",
  "opus",
  "ogg",
  "flac",
] as const;

export function mimeTypeForAudioExt(ext: string): string {
  switch (ext.toLowerCase().replace(/^\./, "")) {
    case "mp3":
      return "audio/mpeg";
    case "opus":
      return "audio/opus";
    case "ogg":
      return "audio/ogg";
    case "flac":
      return "audio/flac";
    case "zip":
      return "application/zip";
    case "epub":
      return "application/epub+zip";
    case "html":
      return "text/html; charset=utf-8";
    case "wav":
    default:
      return "audio/wav";
  }
}

export type MultiEpisodeExportMode =
  | "merged"
  | "zip"
  | "html_single"
  | "html_zip"
  | "epub3";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

const MAX_ZIP_ENTRIES = 0xffff;
const MAX_UINT32 = 0xffffffff;

function formatGstLocation(filePath: string): string {
  if (!filePath || /[\0\r\n]/.test(filePath)) {
    throw new Error("GStreamer file path contains invalid control characters");
  }
  const escaped = filePath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `location="${escaped}"`;
}

async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    if (typeof data === "string") {
      await fs.writeFile(tmpPath, data, "utf-8");
    } else {
      await fs.writeFile(tmpPath, data);
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 依存ゼロの標準 ZIP アーカイブビルダー（UTF-8 ファイル名対応）。
 * 既に圧縮済みの音声形式 (mp3/opus/ogg/flac) は STORE(無圧縮) で高速に格納し、
 * 非圧縮 WAV のみ DEFLATE で圧縮する。
 */
function buildZipBuffer(
  entries: Array<{ name: string; data: Buffer; compress?: boolean; forceRawName?: boolean }>,
): Buffer {
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP entry count exceeds 16-bit limit (${MAX_ZIP_ENTRIES})`);
  }
  const { dosTime, dosDate } = toDosTimeDate(new Date());
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    if (nameBuf.length > 0xffff) {
      throw new Error(`ZIP entry name too long: ${entry.name.slice(0, 64)}`);
    }
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed);
    const useDeflate = Boolean(entry.compress);
    const payload = useDeflate ? zlib.deflateRawSync(uncompressed, { level: 6 }) : uncompressed;
    if (
      uncompressed.length > MAX_UINT32 ||
      payload.length > MAX_UINT32 ||
      offset > MAX_UINT32
    ) {
      throw new Error("ZIP archive exceeds 4GiB standard ZIP limit (ZIP64 is not supported)");
    }
    const method = useDeflate ? 8 : 0;
    const flags = entry.forceRawName ? 0x0000 : 0x0800; // UTF-8 filename encoding (EPUB mimetype uses 0x0000)

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central directory file header signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  if (centralDirBuf.length > MAX_UINT32 || offset > MAX_UINT32) {
    throw new Error("ZIP archive exceeds 4GiB standard ZIP limit (ZIP64 is not supported)");
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function sanitizeZipEntryTitle(title: string): string {
  return title
    .replace(/[\x00-\x1f\x7f\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 50);
}

interface ParsedWav {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  pcmData: Buffer;
}

function parseWavBuffer(buf: Buffer): ParsedWav {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Invalid WAV file header");
  }

  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let blockAlign = 2;
  let foundFmt = false;
  let pcmData: Buffer | null = null;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + chunkSize, buf.length);

    if (chunkId === "fmt " && chunkSize >= 16) {
      if (dataStart + 16 > buf.length) {
        throw new Error("Truncated WAV fmt chunk");
      }
      audioFormat = buf.readUInt16LE(dataStart);
      numChannels = buf.readUInt16LE(dataStart + 2);
      sampleRate = buf.readUInt32LE(dataStart + 4);
      blockAlign = buf.readUInt16LE(dataStart + 12);
      bitsPerSample = buf.readUInt16LE(dataStart + 14);
      foundFmt = true;
    } else if (chunkId === "data") {
      pcmData = buf.subarray(dataStart, dataEnd);
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (!foundFmt || !pcmData) {
    throw new Error("WAV file missing fmt or data chunk");
  }
  if (
    audioFormat !== 1 ||
    numChannels <= 0 ||
    sampleRate <= 0 ||
    bitsPerSample <= 0 ||
    bitsPerSample % 8 !== 0 ||
    blockAlign !== (numChannels * bitsPerSample) / 8
  ) {
    throw new Error(
      `Unsupported or invalid WAV fmt parameters (format=${audioFormat}, ch=${numChannels}, rate=${sampleRate}, bits=${bitsPerSample}, blockAlign=${blockAlign})`,
    );
  }

  return {
    audioFormat,
    numChannels,
    sampleRate,
    bitsPerSample,
    blockAlign,
    pcmData,
  };
}

function buildWavBuffer(params: {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcmChunks: Buffer[];
}): Buffer {
  const { audioFormat, numChannels, sampleRate, bitsPerSample, pcmChunks } = params;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmChunks.reduce((acc, c) => acc + c.length, 0);
  if (dataSize > MAX_UINT32 - 36) {
    throw new Error("WAV output exceeds 4GiB RIFF size limit. Please export in MP3/Opus or split episodes.");
  }

  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(audioFormat, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, ...pcmChunks]);
}

/**
 * WAVファイルを Opus (Oggコンテナ) へ原子的に変換する。
 */
export async function transcodeWavToOpus(
  inputWavPath: string,
  outputOpusPath: string,
  bitrate = DEFAULT_SEGMENT_OPUS_BITRATE,
  signal?: AbortSignal,
): Promise<void> {
  const safeBitrate = Math.round(bitrate);
  if (!Number.isFinite(safeBitrate) || safeBitrate < 6000 || safeBitrate > 512000) {
    throw new Error(`Invalid Opus bitrate: ${bitrate}`);
  }
  const tmpPath = `${outputOpusPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const args = [
    "-q",
    "filesrc",
    formatGstLocation(inputWavPath),
    "!",
    "wavparse",
    "!",
    "audioconvert",
    "!",
    "audioresample",
    "!",
    "opusenc",
    `bitrate=${safeBitrate}`,
    "!",
    "oggmux",
    "!",
    "filesink",
    formatGstLocation(tmpPath),
  ];
  try {
    await execFileAsync("gst-launch-1.0", args, {
      timeout: 5 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
      signal,
    });
    await fs.rename(tmpPath, outputOpusPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    const e = err as { stderr?: string; message?: string };
    throw new Error(
      `GStreamer conversion to opus failed: ${e.stderr?.trim() || e.message || String(err)}`,
    );
  }
}

/**
 * 音声合成直後の WAV を Opus 圧縮保存して元 WAV を削除する。
 * GStreamer が使えない環境では警告を出して WAV のままフォールバックする。
 */
export async function finalizeSegmentAudioAsOpus(params: {
  wavPath: string;
  opusPath: string;
  bitrate?: number;
}): Promise<"opus" | "wav"> {
  try {
    await transcodeWavToOpus(params.wavPath, params.opusPath, params.bitrate);
    await fs.rm(params.wavPath, { force: true });
    return "opus";
  } catch (err) {
    console.error(
      `[audio] Opus圧縮にフォールバックしました (WAVを保持): ${err instanceof Error ? err.message : String(err)}`,
    );
    await fs.rm(params.opusPath, { force: true }).catch(() => {});
    return "wav";
  }
}

async function decodeAudioFileToWavBuffer(filePath: string): Promise<Buffer> {
  if (/\.wav$/i.test(filePath)) {
    return fs.readFile(filePath);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "novel-tts-dec-"));
  const tmpWav = path.join(tmpDir, "decoded.wav");
  const args = [
    "-q",
    "filesrc",
    formatGstLocation(filePath),
    "!",
    "decodebin",
    "!",
    "audioconvert",
    "!",
    "audioresample",
    "!",
    "audio/x-raw,rate=48000,channels=1,format=S16LE",
    "!",
    "wavenc",
    "!",
    "filesink",
    formatGstLocation(tmpWav),
  ];
  try {
    await execFileAsync("gst-launch-1.0", args, {
      timeout: 2 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return await fs.readFile(tmpWav);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function transcodeWithGstreamer(params: {
  inputWavPath: string;
  outputPath: string;
  format: Exclude<AudioExportFormat, "wav">;
  title?: string;
  artist?: string;
}): Promise<void> {
  const { inputWavPath, outputPath, format } = params;

  const args: string[] = [
    "-q",
    "filesrc",
    formatGstLocation(inputWavPath),
    "!",
    "wavparse",
    "!",
    "audioconvert",
    "!",
    "audioresample",
    "!",
  ];

  if (format === "mp3") {
    // ブラウザや電子書籍リーダーでのシーク位置ズレ（ヘッダなしVBR / Xing TOC 粗粒度）を防ぐため
    // 固定ビットレート (CBR 96kbps・モノラル音声) でエンコードする
    args.push("lamemp3enc", "target=bitrate", "bitrate=96", "cbr=true");
  } else if (format === "opus") {
    args.push("opusenc", "bitrate=64000", "!", "oggmux");
  } else if (format === "ogg") {
    args.push("vorbisenc", "quality=0.5", "!", "oggmux");
  } else if (format === "flac") {
    args.push("flacenc");
  }

  args.push("!", "filesink", formatGstLocation(outputPath));

  try {
    await execFileAsync("gst-launch-1.0", args, {
      timeout: 5 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new Error(
      `GStreamer conversion to ${format} failed: ${e.stderr?.trim() || e.message || String(err)}`,
    );
  }
}

export interface ExportEpisodeAudioResult {
  workKey: string;
  episodeId: string;
  format: AudioExportFormat;
  mimeType: string;
  fileName: string;
  filePath: string;
  relativePath: string;
  mediaUrl: string;
  downloadUrl: string;
  bytes: number;
  segmentCount: number;
  missingSegmentIds: number[];
  totalDurationSec: number;
}

export async function exportEpisodeAudio(params: {
  store: WorkStore;
  workKey: string;
  episodeId: string;
  format?: AudioExportFormat;
  fromId?: number;
  toId?: number;
  playerBaseUrl?: string;
}): Promise<ExportEpisodeAudioResult> {
  const { store, workKey, episodeId, fromId, toId, playerBaseUrl } = params;
  const format: AudioExportFormat = params.format ?? "mp3";

  const work = await store.loadWork(workKey);
  const segments = await store.loadScript(workKey, episodeId);

  const filtered = segments
    .filter((s) => {
      if (fromId !== undefined && s.id < fromId) return false;
      if (toId !== undefined && s.id > toId) return false;
      return true;
    })
    .sort((a, b) => a.id - b.id);

  if (filtered.length === 0) {
    throw new Error(`No segments found for ${workKey}/${episodeId}`);
  }

  const epDir = store.getEpisodeDir(workKey, episodeId);
  const pcmChunks: Buffer[] = [];
  const missingSegmentIds: number[] = [];
  let baseFmt: {
    audioFormat: number;
    numChannels: number;
    sampleRate: number;
    bitsPerSample: number;
    blockAlign: number;
  } | null = null;
  let includedCount = 0;

  for (let i = 0; i < filtered.length; i++) {
    const seg = filtered[i];
    const baseName = `seg_${String(seg.id).padStart(4, "0")}`;
    const opusPath = path.join(epDir, `${baseName}.opus`);
    const wavPath = path.join(epDir, `${baseName}.wav`);
    let buf: Buffer | null = null;
    try {
      buf = await decodeAudioFileToWavBuffer(opusPath);
    } catch {
      try {
        buf = await fs.readFile(wavPath);
      } catch {
        missingSegmentIds.push(seg.id);
        continue;
      }
    }

    const parsed = parseWavBuffer(buf);
    if (!baseFmt) {
      baseFmt = {
        audioFormat: parsed.audioFormat,
        numChannels: parsed.numChannels,
        sampleRate: parsed.sampleRate,
        bitsPerSample: parsed.bitsPerSample,
        blockAlign: parsed.blockAlign,
      };
    } else if (
      parsed.audioFormat !== baseFmt.audioFormat ||
      parsed.sampleRate !== baseFmt.sampleRate ||
      parsed.numChannels !== baseFmt.numChannels ||
      parsed.bitsPerSample !== baseFmt.bitsPerSample ||
      parsed.blockAlign !== baseFmt.blockAlign
    ) {
      throw new Error(
        `WAV format mismatch at segment ${seg.id}: expected ${baseFmt.sampleRate}Hz/${baseFmt.numChannels}ch/${baseFmt.bitsPerSample}bit, got ${parsed.sampleRate}Hz/${parsed.numChannels}ch/${parsed.bitsPerSample}bit`,
      );
    }

    pcmChunks.push(parsed.pcmData);
    includedCount++;

    const pauseMs = Math.max(0, Math.min(5000, seg.pauseAfterMs ?? 300));
    if (pauseMs > 0 && i < filtered.length - 1) {
      const silenceFrames = Math.round((baseFmt.sampleRate * pauseMs) / 1000);
      const silenceBytes = silenceFrames * baseFmt.blockAlign;
      if (silenceBytes > 0) {
        pcmChunks.push(Buffer.alloc(silenceBytes));
      }
    }
  }

  if (!baseFmt || includedCount === 0) {
    throw new Error(
      `No synthesized segment WAV files found for ${workKey}/${episodeId}. Run synthesize_segments first.`,
    );
  }

  const totalPcmBytes = pcmChunks.reduce((acc, c) => acc + c.length, 0);
  const totalDurationSec = Number(
    (totalPcmBytes / (baseFmt.sampleRate * baseFmt.blockAlign)).toFixed(2),
  );

  const exportDir = path.join(epDir, "exports");
  await fs.mkdir(exportDir, { recursive: true });

  const safeFromId =
    fromId !== undefined && Number.isSafeInteger(fromId) && fromId > 0 ? fromId : undefined;
  const safeToId =
    toId !== undefined && Number.isSafeInteger(toId) && toId > 0 ? toId : undefined;
  const suffix =
    safeFromId !== undefined || safeToId !== undefined
      ? `_${safeFromId ?? 1}-${safeToId ?? filtered[filtered.length - 1].id}`
      : "";
  const wavBuf = buildWavBuffer({ ...baseFmt, pcmChunks });

  let finalPath: string;
  if (format === "wav") {
    finalPath = path.join(exportDir, `${episodeId}${suffix}.wav`);
    await writeFileAtomic(finalPath, wavBuf);
  } else {
    // 圧縮フォーマット出力時は中間結合 WAV・変換出力とも OS 一時領域で完結させてから原子的に置換する
    finalPath = path.join(exportDir, `${episodeId}${suffix}.${format}`);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "novel-tts-exp-"));
    const tmpWavPath = path.join(tmpDir, `${episodeId}${suffix}.wav`);
    const tmpOutPath = path.join(tmpDir, `${episodeId}${suffix}.${format}`);
    try {
      await fs.writeFile(tmpWavPath, wavBuf);
      const ep = work.episodes.find((e) => e.episodeId === episodeId);
      const epTitle = ep ? ep.title : episodeId;
      await transcodeWithGstreamer({
        inputWavPath: tmpWavPath,
        outputPath: tmpOutPath,
        format,
        title: `${work.title} - ${epTitle}`,
        artist: work.author,
      });
      let outBuf: Buffer = await fs.readFile(tmpOutPath);
      if (format === "mp3") {
        outBuf = applyId3v23TagToMp3(outBuf, {
          title: epTitle,
          artist: work.author,
          album: work.title,
          genre: "Audiobook",
        });
      }
      await writeFileAtomic(finalPath, outBuf);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  store.invalidateStorageCache();
  const stat = await fs.stat(finalPath);
  const relativePath = path.relative(store.dataRoot, finalPath).split(path.sep).join("/");
  const fileName = `${workKey}_${episodeId}${suffix}.${format}`;
  const mediaPath = `/media/${relativePath}`;
  const downloadPath = `/api/works/${encodeURIComponent(workKey)}/episodes/${encodeURIComponent(episodeId)}/export?format=${format}&download=1${safeFromId !== undefined ? `&fromId=${safeFromId}` : ""}${safeToId !== undefined ? `&toId=${safeToId}` : ""}`;

  return {
    workKey,
    episodeId,
    format,
    mimeType: mimeTypeForAudioExt(format),
    fileName,
    filePath: finalPath,
    relativePath,
    mediaUrl: playerBaseUrl ? `${playerBaseUrl}${mediaPath}` : mediaPath,
    downloadUrl: playerBaseUrl ? `${playerBaseUrl}${downloadPath}` : downloadPath,
    bytes: stat.size,
    segmentCount: includedCount,
    missingSegmentIds,
    totalDurationSec,
  };
}

export interface ExportEpisodesAudioResult {
  workKey: string;
  mode: MultiEpisodeExportMode;
  episodeIds: string[];
  includedEpisodeIds: string[];
  skippedEpisodeIds: string[];
  format: AudioExportFormat;
  mimeType: string;
  fileName: string;
  filePath: string;
  relativePath: string;
  mediaUrl: string;
  downloadUrl: string;
  bytes: number;
  fileCount: number;
  segmentCount: number;
  missingSegmentsByEpisode: Record<string, number[]>;
  totalDurationSec: number;
}

interface CollectedEpisodeAudio {
  episodeId: string;
  title: string;
  baseFmt: {
    audioFormat: number;
    numChannels: number;
    sampleRate: number;
    bitsPerSample: number;
    blockAlign: number;
  };
  pcmChunks: Buffer[];
  totalPcmBytes: number;
  durationMs: number;
  missingSegmentIds: number[];
  segments: Array<{
    id: number;
    type: "narration" | "dialogue";
    speakerName: string;
    displayText: string;
    startMs: number;
    endMs: number;
  }>;
}

async function collectEpisodeAudioWithTimings(params: {
  store: WorkStore;
  workKey: string;
  episodeId: string;
  episodeTitle: string;
  speakerNameMap: Map<string, string>;
}): Promise<CollectedEpisodeAudio | null> {
  const { store, workKey, episodeId, episodeTitle, speakerNameMap } = params;
  let segments;
  try {
    segments = await store.loadScript(workKey, episodeId);
  } catch {
    return null;
  }

  const sorted = [...segments].sort((a, b) => a.id - b.id);
  if (sorted.length === 0) return null;

  const epDir = store.getEpisodeDir(workKey, episodeId);
  const pcmChunks: Buffer[] = [];
  const missingSegmentIds: number[] = [];
  const timedSegments: CollectedEpisodeAudio["segments"] = [];
  let baseFmt: CollectedEpisodeAudio["baseFmt"] | null = null;
  let cursorBytes = 0;

  for (let i = 0; i < sorted.length; i++) {
    const seg = sorted[i];
    const baseName = `seg_${String(seg.id).padStart(4, "0")}`;
    const opusPath = path.join(epDir, `${baseName}.opus`);
    const wavPath = path.join(epDir, `${baseName}.wav`);
    let buf: Buffer | null = null;
    try {
      buf = await decodeAudioFileToWavBuffer(opusPath);
    } catch {
      try {
        buf = await fs.readFile(wavPath);
      } catch {
        missingSegmentIds.push(seg.id);
        continue;
      }
    }

    const parsed = parseWavBuffer(buf);
    if (!baseFmt) {
      baseFmt = {
        audioFormat: parsed.audioFormat,
        numChannels: parsed.numChannels,
        sampleRate: parsed.sampleRate,
        bitsPerSample: parsed.bitsPerSample,
        blockAlign: parsed.blockAlign,
      };
    } else if (
      parsed.audioFormat !== baseFmt.audioFormat ||
      parsed.sampleRate !== baseFmt.sampleRate ||
      parsed.numChannels !== baseFmt.numChannels ||
      parsed.bitsPerSample !== baseFmt.bitsPerSample ||
      parsed.blockAlign !== baseFmt.blockAlign
    ) {
      throw new Error(
        `WAV format mismatch at ${episodeId} segment ${seg.id}: expected ${baseFmt.sampleRate}Hz/${baseFmt.numChannels}ch/${baseFmt.bitsPerSample}bit, got ${parsed.sampleRate}Hz/${parsed.numChannels}ch/${parsed.bitsPerSample}bit`,
      );
    }

    const bytesPerSec = baseFmt.sampleRate * baseFmt.blockAlign;
    const startMs = Math.round((cursorBytes / bytesPerSec) * 1000);
    pcmChunks.push(parsed.pcmData);
    cursorBytes += parsed.pcmData.length;
    const endMs = Math.round((cursorBytes / bytesPerSec) * 1000);

    timedSegments.push({
      id: seg.id,
      type: seg.type,
      speakerName: speakerNameMap.get(seg.speakerId) ?? seg.speakerId,
      displayText: seg.displayText,
      startMs,
      endMs,
    });

    const pauseMs = Math.max(0, Math.min(5000, seg.pauseAfterMs ?? 300));
    if (pauseMs > 0 && i < sorted.length - 1) {
      const silenceFrames = Math.round((baseFmt.sampleRate * pauseMs) / 1000);
      const silenceBytes = silenceFrames * baseFmt.blockAlign;
      if (silenceBytes > 0) {
        pcmChunks.push(Buffer.alloc(silenceBytes));
        cursorBytes += silenceBytes;
      }
    }
  }

  if (!baseFmt || timedSegments.length === 0) return null;
  const bytesPerSec = baseFmt.sampleRate * baseFmt.blockAlign;
  const durationMs = Math.round((cursorBytes / bytesPerSec) * 1000);

  return {
    episodeId,
    title: episodeTitle,
    baseFmt,
    pcmChunks,
    totalPcmBytes: cursorBytes,
    durationMs,
    missingSegmentIds,
    segments: timedSegments,
  };
}

export interface PlaybackTrackSegmentTiming {
  id: number;
  startMs: number;
  endMs: number;
}

export interface EpisodePlaybackTrackResult {
  workKey: string;
  episodeId: string;
  format: "mp3" | "wav";
  mimeType: string;
  audioUrl: string;
  durationMs: number;
  segmentCount: number;
  totalSegments: number;
  complete: boolean;
  trackHash: string;
  cached: boolean;
  segments: PlaybackTrackSegmentTiming[];
}

interface CachedPlaybackTrackMeta {
  trackHash: string;
  format: "mp3" | "wav";
  durationMs: number;
  segmentCount: number;
  totalSegments: number;
  complete: boolean;
  segments: PlaybackTrackSegmentTiming[];
}

const inFlightPlaybackTracks = new Map<string, Promise<EpisodePlaybackTrackResult>>();

/**
 * スマホ等のバックグラウンド連続再生向けに、1エピソード内の生成済みセグメントを
 * pauseAfterMs 無音間隔付きで1本の連続音声ファイル (MP3、GStreamer不在時はWAV) へ結合し、
 * 各セグメントのタイムスタンプ (startMs/endMs) とともにキャッシュ返却する。
 */
export async function buildEpisodePlaybackTrack(params: {
  store: WorkStore;
  workKey: string;
  episodeId: string;
}): Promise<EpisodePlaybackTrackResult> {
  const inflightKey = `${params.workKey}::${params.episodeId}`;
  const existingPromise = inFlightPlaybackTracks.get(inflightKey);
  if (existingPromise) {
    return existingPromise;
  }

  const run = (async (): Promise<EpisodePlaybackTrackResult> => {
    const { store, workKey, episodeId } = params;
    const work = await store.loadWork(workKey);
    const segments = await store.loadScript(workKey, episodeId);
    const sorted = [...segments].sort((a, b) => a.id - b.id);
    if (sorted.length === 0) {
      throw new Error(`No script segments found for ${workKey}/${episodeId}`);
    }

    const epDir = store.getEpisodeDir(workKey, episodeId);
    const hash = crypto.createHash("sha1");
    hash.update("bgtrack-v2:mp3-cbr96\n");
    let availableCount = 0;

    for (const seg of sorted) {
      const baseName = `seg_${String(seg.id).padStart(4, "0")}`;
      const opusPath = path.join(epDir, `${baseName}.opus`);
      const wavPath = path.join(epDir, `${baseName}.wav`);
      const pauseMs = Math.max(0, Math.min(5000, seg.pauseAfterMs ?? 300));
      let st = await fs.stat(opusPath).catch(() => null);
      let ext = "opus";
      if (!st || !st.isFile()) {
        st = await fs.stat(wavPath).catch(() => null);
        ext = "wav";
      }
      if (st && st.isFile()) {
        availableCount++;
        hash.update(`${seg.id}:${ext}:${st.size}:${Math.trunc(st.mtimeMs)}:${pauseMs}\n`);
      } else {
        hash.update(`${seg.id}:missing\n`);
      }
    }

    if (availableCount === 0) {
      throw new Error(
        `No synthesized audio segments found for ${workKey}/${episodeId}. Run synthesize first.`,
      );
    }

    const trackHash = hash.digest("hex").slice(0, 16);
    const exportDir = path.join(epDir, "exports");
    const metaPath = path.join(exportDir, "_bg_track.json");

    // 既存キャッシュが最新であれば変換をスキップして即返却
    try {
      const rawMeta = await fs.readFile(metaPath, "utf-8");
      const meta = JSON.parse(rawMeta) as CachedPlaybackTrackMeta;
      if (
        meta &&
        meta.trackHash === trackHash &&
        (meta.format === "mp3" || meta.format === "wav") &&
        Array.isArray(meta.segments)
      ) {
        const audioFile = path.join(exportDir, `_bg_track.${meta.format}`);
        const st = await fs.stat(audioFile).catch(() => null);
        if (st && st.isFile() && st.size > 0) {
          const relativePath = path.relative(store.dataRoot, audioFile).split(path.sep).join("/");
          return {
            workKey,
            episodeId,
            format: meta.format,
            mimeType: mimeTypeForAudioExt(meta.format),
            audioUrl: `/media/${relativePath}?v=${trackHash}`,
            durationMs: meta.durationMs,
            segmentCount: meta.segmentCount,
            totalSegments: meta.totalSegments,
            complete: meta.complete,
            trackHash,
            cached: true,
            segments: meta.segments,
          };
        }
      }
    } catch {
      // キャッシュ未作成・破損時は再生成
    }

    const epMeta = work.episodes.find((e) => e.episodeId === episodeId);
    const episodeTitle = epMeta?.title ?? episodeId;
    const speakers = await store.loadSpeakers(workKey);
    const speakerNameMap = new Map(speakers.map((s) => [s.id, s.name]));

    const collected = await collectEpisodeAudioWithTimings({
      store,
      workKey,
      episodeId,
      episodeTitle,
      speakerNameMap,
    });
    if (!collected || collected.segments.length === 0) {
      throw new Error(`No synthesized audio segments found for ${workKey}/${episodeId}.`);
    }

    const wavBuf = buildWavBuffer({ ...collected.baseFmt, pcmChunks: collected.pcmChunks });
    let format: "mp3" | "wav" = "mp3";
    let outBuf: Buffer;
    try {
      outBuf = await encodeWavToFormatBuffer({
        wavBuf,
        format: "mp3",
        id3Tag: {
          title: episodeTitle,
          artist: work.author,
          album: work.title,
          genre: "Audiobook",
        },
      });
    } catch (err) {
      console.error(
        `[audio] 背景再生用MP3生成に失敗したためWAVにフォールバックします: ${err instanceof Error ? err.message : String(err)}`,
      );
      format = "wav";
      outBuf = wavBuf;
    }

    await fs.mkdir(exportDir, { recursive: true });
    const audioFile = path.join(exportDir, `_bg_track.${format}`);
    const otherFile = path.join(exportDir, `_bg_track.${format === "mp3" ? "wav" : "mp3"}`);
    await writeFileAtomic(audioFile, outBuf);
    await fs.rm(otherFile, { force: true }).catch(() => {});

    const timingList: PlaybackTrackSegmentTiming[] = collected.segments.map((s) => ({
      id: s.id,
      startMs: s.startMs,
      endMs: s.endMs,
    }));
    const complete = collected.missingSegmentIds.length === 0 && timingList.length === sorted.length;
    const meta: CachedPlaybackTrackMeta = {
      trackHash,
      format,
      durationMs: collected.durationMs,
      segmentCount: timingList.length,
      totalSegments: sorted.length,
      complete,
      segments: timingList,
    };
    await writeFileAtomic(metaPath, JSON.stringify(meta, null, 2));
    store.invalidateStorageCache();

    const relativePath = path.relative(store.dataRoot, audioFile).split(path.sep).join("/");
    return {
      workKey,
      episodeId,
      format,
      mimeType: mimeTypeForAudioExt(format),
      audioUrl: `/media/${relativePath}?v=${trackHash}`,
      durationMs: collected.durationMs,
      segmentCount: timingList.length,
      totalSegments: sorted.length,
      complete,
      trackHash,
      cached: false,
      segments: timingList,
    };
  })();

  inFlightPlaybackTracks.set(inflightKey, run);
  try {
    return await run;
  } finally {
    if (inFlightPlaybackTracks.get(inflightKey) === run) {
      inFlightPlaybackTracks.delete(inflightKey);
    }
  }
}

async function encodeWavToFormatBuffer(params: {
  wavBuf: Buffer;
  format: AudioExportFormat;
  id3Tag?: Parameters<typeof applyId3v23TagToMp3>[1];
}): Promise<Buffer> {
  if (params.format === "wav") return params.wavBuf;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "novel-tts-enc-"));
  const inWav = path.join(tmpDir, "in.wav");
  const outPath = path.join(tmpDir, `out.${params.format}`);
  try {
    await fs.writeFile(inWav, params.wavBuf);
    await transcodeWithGstreamer({
      inputWavPath: inWav,
      outputPath: outPath,
      format: params.format,
    });
    let outBuf: Buffer = await fs.readFile(outPath);
    if (params.format === "mp3" && params.id3Tag) {
      outBuf = applyId3v23TagToMp3(outBuf, params.id3Tag);
    }
    return outBuf;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function exportEpisodesAudio(params: {
  store: WorkStore;
  workKey: string;
  episodeIds: string[];
  format?: AudioExportFormat;
  mode?: MultiEpisodeExportMode;
  episodePauseMs?: number;
  playerBaseUrl?: string;
}): Promise<ExportEpisodesAudioResult> {
  const { store, workKey, playerBaseUrl } = params;
  const mode: MultiEpisodeExportMode =
    params.mode === "zip" ||
    params.mode === "html_single" ||
    params.mode === "html_zip" ||
    params.mode === "epub3"
      ? params.mode
      : "merged";
  // EPUB 3.3 Core Media Type 準拠のため epub3 モードは MP3 (audio/mpeg) 固定
  const format: AudioExportFormat = mode === "epub3" ? "mp3" : (params.format ?? "mp3");
  const episodePauseMs = Math.max(
    0,
    Math.min(10000, Math.trunc(params.episodePauseMs ?? 1500)),
  );

  // 重複除去しつつ指定順を保持
  const seenEp = new Set<string>();
  const uniqueEpisodeIds: string[] = [];
  for (const rawId of params.episodeIds) {
    const id = String(rawId ?? "").trim();
    if (!id || seenEp.has(id)) continue;
    seenEp.add(id);
    uniqueEpisodeIds.push(id);
  }
  if (uniqueEpisodeIds.length === 0) {
    throw new Error("連結するエピソードを1つ以上指定してください。");
  }

  const work = await store.loadWork(workKey);
  const speakers = await store.loadSpeakers(workKey);
  const speakerNameMap = new Map(speakers.map((s) => [s.id, s.name]));
  const workEpOrder = work.episodes.map((e) => e.episodeId);
  const workEpMap = new Map(work.episodes.map((e) => [e.episodeId, e]));
  for (const epId of uniqueEpisodeIds) {
    if (!workEpMap.has(epId)) {
      throw new Error(`エピソード "${epId}" は作品 "${workKey}" に存在しません。`);
    }
  }

  const computeRangeTag = (includedIds: string[]): string => {
    if (includedIds.length === 1) return includedIds[0];
    const indices = includedIds.map((id) => workEpOrder.indexOf(id));
    const isContiguous =
      indices[0] >= 0 &&
      indices.every((idx, i) => i === 0 || idx === indices[i - 1] + 1);
    const first = includedIds[0];
    const last = includedIds[includedIds.length - 1];
    if (isContiguous) return `${first}-${last}`;
    const hash = crypto
      .createHash("sha1")
      .update(includedIds.join(","))
      .digest("hex")
      .slice(0, 6);
    return `${first}_to_${last}_${includedIds.length}eps_${hash}`;
  };

  // 全選択エピソードの PCM と厳密セグメントタイムスタンプを収集
  const collected: CollectedEpisodeAudio[] = [];
  const skippedEpisodeIds: string[] = [];
  const missingSegmentsByEpisode: Record<string, number[]> = {};

  for (const epId of uniqueEpisodeIds) {
    const epMeta = workEpMap.get(epId);
    const epData = await collectEpisodeAudioWithTimings({
      store,
      workKey,
      episodeId: epId,
      episodeTitle: epMeta?.title || epId,
      speakerNameMap,
    });
    if (!epData) {
      skippedEpisodeIds.push(epId);
      continue;
    }
    if (epData.missingSegmentIds.length > 0) {
      missingSegmentsByEpisode[epId] = epData.missingSegmentIds;
    }
    collected.push(epData);
  }

  if (collected.length === 0) {
    throw new Error(
      `選択されたエピソード (${uniqueEpisodeIds.join(", ")}) に生成済み音声ファイルが見つかりません。先に音声合成を実行してください。`,
    );
  }

  const includedEpisodeIds = collected.map((c) => c.episodeId);
  const totalSegmentCount = collected.reduce((acc, c) => acc + c.segments.length, 0);
  const rangeTag = computeRangeTag(includedEpisodeIds);
  const exportDir = path.join(store.getWorkDir(workKey), "exports");
  await fs.mkdir(exportDir, { recursive: true });

  const finalizeResult = async (opts: {
    fileName: string;
    finalPath: string;
    mimeType: string;
    fileCount: number;
    totalDurationSec: number;
  }): Promise<ExportEpisodesAudioResult> => {
    store.invalidateStorageCache();
    const stat = await fs.stat(opts.finalPath);
    const relativePath = path.relative(store.dataRoot, opts.finalPath).split(path.sep).join("/");
    const mediaPath = `/media/${relativePath}`;
    const downloadPath = `/api/works/${encodeURIComponent(workKey)}/exports/${encodeURIComponent(opts.fileName)}?download=1`;
    return {
      workKey,
      mode,
      episodeIds: uniqueEpisodeIds,
      includedEpisodeIds,
      skippedEpisodeIds,
      format,
      mimeType: opts.mimeType,
      fileName: opts.fileName,
      filePath: opts.finalPath,
      relativePath,
      mediaUrl: playerBaseUrl ? `${playerBaseUrl}${mediaPath}` : mediaPath,
      downloadUrl: playerBaseUrl ? `${playerBaseUrl}${downloadPath}` : downloadPath,
      bytes: stat.size,
      fileCount: opts.fileCount,
      segmentCount: totalSegmentCount,
      missingSegmentsByEpisode,
      totalDurationSec: Number(opts.totalDurationSec.toFixed(2)),
    };
  };

  // --- 1. エピソード別 ZIP モード (MP3時はトラック番号・話タイトルID3自動付与) ---
  if (mode === "zip") {
    const zipEntries: Array<{ name: string; data: Buffer; compress?: boolean }> = [];
    const usedZipNames = new Set<string>();
    let totalDurationMs = 0;

    for (let i = 0; i < collected.length; i++) {
      const ep = collected[i];
      const wavBuf = buildWavBuffer({ ...ep.baseFmt, pcmChunks: ep.pcmChunks });
      const audioBuf = await encodeWavToFormatBuffer({
        wavBuf,
        format,
        id3Tag: {
          title: ep.title,
          artist: work.author,
          album: work.title,
          genre: "Audiobook",
          track: `${i + 1}/${collected.length}`,
        },
      });
      const cleanTitle = sanitizeZipEntryTitle(ep.title);
      const baseEntryName =
        cleanTitle && cleanTitle !== ep.episodeId ? `${ep.episodeId}_${cleanTitle}` : ep.episodeId;
      let entryFileName = `${baseEntryName}.${format}`;
      let dup = 2;
      while (usedZipNames.has(entryFileName)) {
        entryFileName = `${baseEntryName}_${dup++}.${format}`;
      }
      usedZipNames.add(entryFileName);

      zipEntries.push({
        name: entryFileName,
        data: audioBuf,
        compress: format === "wav",
      });
      totalDurationMs += ep.durationMs;
    }

    const fileName = `${workKey}_${rangeTag}_${format}.zip`;
    const finalPath = path.join(exportDir, fileName);
    await writeFileAtomic(finalPath, buildZipBuffer(zipEntries));
    return finalizeResult({
      fileName,
      finalPath,
      mimeType: "application/zip",
      fileCount: collected.length,
      totalDurationSec: totalDurationMs / 1000,
    });
  }

  // --- 2. 独立式 HTML プレイヤー（単一 .html / HTML＋音声フォルダ ZIP） ---
  if (mode === "html_single" || mode === "html_zip") {
    const audioMime = mimeTypeForAudioExt(format);
    const playerEpisodes: StandalonePlayerEpisode[] = [];
    const zipEntries: Array<{ name: string; data: Buffer; compress?: boolean }> = [];
    let totalDurationMs = 0;

    for (let i = 0; i < collected.length; i++) {
      const ep = collected[i];
      const wavBuf = buildWavBuffer({ ...ep.baseFmt, pcmChunks: ep.pcmChunks });
      const audioBuf = await encodeWavToFormatBuffer({
        wavBuf,
        format,
        id3Tag: {
          title: ep.title,
          artist: work.author,
          album: work.title,
          genre: "Audiobook",
          track: `${i + 1}/${collected.length}`,
        },
      });
      totalDurationMs += ep.durationMs;

      if (mode === "html_single") {
        playerEpisodes.push({
          episodeId: ep.episodeId,
          title: ep.title,
          durationSec: Number((ep.durationMs / 1000).toFixed(2)),
          mimeType: audioMime,
          audioSrc: `data:${audioMime};base64,${audioBuf.toString("base64")}`,
          segments: ep.segments,
        });
      } else {
        const relAudio = `audio/${ep.episodeId}.${format}`;
        zipEntries.push({
          name: relAudio,
          data: audioBuf,
          compress: format === "wav",
        });
        playerEpisodes.push({
          episodeId: ep.episodeId,
          title: ep.title,
          durationSec: Number((ep.durationMs / 1000).toFixed(2)),
          mimeType: audioMime,
          audioSrc: relAudio,
          segments: ep.segments,
        });
      }
    }

    const htmlStr = buildStandaloneHtmlPlayer({
      workKey,
      title: work.title,
      author: work.author,
      generatedAt: new Date().toISOString(),
      episodes: playerEpisodes,
    });

    if (mode === "html_single") {
      const fileName = `${workKey}_${rangeTag}_player.html`;
      const finalPath = path.join(exportDir, fileName);
      await writeFileAtomic(finalPath, htmlStr);
      return finalizeResult({
        fileName,
        finalPath,
        mimeType: "text/html; charset=utf-8",
        fileCount: 1,
        totalDurationSec: totalDurationMs / 1000,
      });
    }

    zipEntries.unshift({
      name: "index.html",
      data: Buffer.from(htmlStr, "utf-8"),
      compress: true,
    });
    const fileName = `${workKey}_${rangeTag}_player_${format}.zip`;
    const finalPath = path.join(exportDir, fileName);
    await writeFileAtomic(finalPath, buildZipBuffer(zipEntries));
    return finalizeResult({
      fileName,
      finalPath,
      mimeType: "application/zip",
      fileCount: collected.length + 1,
      totalDurationSec: totalDurationMs / 1000,
    });
  }

  // --- 3. オーディオ EPUB3 (W3C EPUB 3.3 Media Overlays / SMIL 3.0 + MP3) ---
  if (mode === "epub3") {
    const epubEpisodes: EpubEpisodeInput[] = [];
    let totalDurationMs = 0;

    for (let i = 0; i < collected.length; i++) {
      const ep = collected[i];
      const wavBuf = buildWavBuffer({ ...ep.baseFmt, pcmChunks: ep.pcmChunks });
      const mp3Data = await encodeWavToFormatBuffer({
        wavBuf,
        format: "mp3",
        id3Tag: {
          title: ep.title,
          artist: work.author,
          album: work.title,
          genre: "Audiobook",
          track: `${i + 1}/${collected.length}`,
        },
      });
      epubEpisodes.push({
        episodeId: ep.episodeId,
        title: ep.title,
        durationMs: ep.durationMs,
        mp3Data,
        segments: ep.segments,
      });
      totalDurationMs += ep.durationMs;
    }

    const bookUuid = crypto.randomUUID();
    const epubEntries = buildEpub3Entries({
      bookUuid,
      title: collected.length === work.episodes.length ? work.title : `${work.title} (${rangeTag})`,
      author: work.author,
      episodes: epubEpisodes,
    });

    const fileName = `${workKey}_${rangeTag}.epub`;
    const finalPath = path.join(exportDir, fileName);
    await writeFileAtomic(finalPath, buildZipBuffer(epubEntries));
    return finalizeResult({
      fileName,
      finalPath,
      mimeType: "application/epub+zip",
      fileCount: collected.length,
      totalDurationSec: totalDurationMs / 1000,
    });
  }

  // --- 4. 単一連結モード (merged): MP3選択時は ID3v2.3 CHAP/CTOC チャプターを自動埋め込み ---
  const baseFmt = collected[0].baseFmt;
  const bytesPerSec = baseFmt.sampleRate * baseFmt.blockAlign;
  const allPcmChunks: Buffer[] = [];
  const chapters: Id3ChapterInput[] = [];
  let cursorBytes = 0;

  for (let i = 0; i < collected.length; i++) {
    const ep = collected[i];
    if (
      ep.baseFmt.audioFormat !== baseFmt.audioFormat ||
      ep.baseFmt.sampleRate !== baseFmt.sampleRate ||
      ep.baseFmt.numChannels !== baseFmt.numChannels ||
      ep.baseFmt.bitsPerSample !== baseFmt.bitsPerSample ||
      ep.baseFmt.blockAlign !== baseFmt.blockAlign
    ) {
      throw new Error(`WAV format mismatch at episode ${ep.episodeId}`);
    }

    if (i > 0 && episodePauseMs > 0) {
      const silenceFrames = Math.round((baseFmt.sampleRate * episodePauseMs) / 1000);
      const silenceBytes = silenceFrames * baseFmt.blockAlign;
      if (silenceBytes > 0) {
        allPcmChunks.push(Buffer.alloc(silenceBytes));
        cursorBytes += silenceBytes;
      }
    }

    const startTimeMs = Math.round((cursorBytes / bytesPerSec) * 1000);
    allPcmChunks.push(...ep.pcmChunks);
    cursorBytes += ep.totalPcmBytes;
    const endTimeMs = Math.round((cursorBytes / bytesPerSec) * 1000);

    chapters.push({
      id: `ch_${String(i + 1).padStart(3, "0")}`,
      title: ep.title,
      startTimeMs,
      endTimeMs,
    });
  }

  const totalDurationSec = cursorBytes / bytesPerSec;
  const fileName = `${workKey}_${rangeTag}.${format}`;
  const finalPath = path.join(exportDir, fileName);
  const wavBuf = buildWavBuffer({ ...baseFmt, pcmChunks: allPcmChunks });
  const outBuf = await encodeWavToFormatBuffer({
    wavBuf,
    format,
    id3Tag: {
      title: collected.length === 1 ? collected[0].title : `${work.title} (${rangeTag})`,
      artist: work.author,
      album: work.title,
      genre: "Audiobook",
      chapters: chapters.length > 0 ? chapters : undefined,
    },
  });
  await writeFileAtomic(finalPath, outBuf);

  return finalizeResult({
    fileName,
    finalPath,
    mimeType: mimeTypeForAudioExt(format),
    fileCount: 1,
    totalDurationSec,
  });
}

export interface CompressDataResult {
  compressedSegments: number;
  removedRedundantExports: number;
  compressedExports: number;
  bytesBefore: number;
  bytesAfter: number;
  savedBytes: number;
  cancelled: boolean;
}

/**
 * data/ 配下の既存セグメントWAVおよびexports/*.wavをOpus(48kbps)へ一括圧縮し、
 * script.json の audioUrl を更新して元 WAV を削除する。
 */
export async function compressExistingDataToOpus(params: {
  store: WorkStore;
  signal?: AbortSignal;
  onProgress?: (u: {
    phase: JobPhase;
    message: string;
    completed?: number;
    total?: number;
  }) => void;
}): Promise<CompressDataResult> {
  const { store, signal, onProgress } = params;
  const works = await store.listWorks();

  type SegTask = {
    workKey: string;
    episodeId: string;
    segId: number;
    wavPath: string;
    opusPath: string;
    wavBytes: number;
  };
  type ExportTask = {
    wavPath: string;
    opusPath: string;
    hasCompressedSibling: boolean;
    wavBytes: number;
  };

  const segTasks: SegTask[] = [];
  const exportTasks: ExportTask[] = [];

  for (const w of works) {
    const episodesDir = path.join(store.getWorkDir(w.workKey), "episodes");
    let epEntries;
    try {
      epEntries = await fs.readdir(episodesDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const epEntry of epEntries) {
      if (!epEntry.isDirectory()) continue;
      const episodeId = epEntry.name;
      const epDir = path.join(episodesDir, episodeId);
      let files;
      try {
        files = await fs.readdir(epDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const f of files) {
        if (!f.isFile()) continue;
        const m = f.name.match(/^seg_(\d+)\.wav$/i);
        if (!m) continue;
        const segId = Number(m[1]);
        const wavPath = path.join(epDir, f.name);
        const opusPath = path.join(epDir, `seg_${String(segId).padStart(4, "0")}.opus`);
        const st = await fs.stat(wavPath).catch(() => null);
        if (!st) continue;
        segTasks.push({
          workKey: w.workKey,
          episodeId,
          segId,
          wavPath,
          opusPath,
          wavBytes: st.size,
        });
      }

      const expDir = path.join(epDir, "exports");
      let expFiles;
      try {
        expFiles = await fs.readdir(expDir, { withFileTypes: true });
      } catch {
        continue;
      }
      const expNames = new Set(expFiles.filter((f) => f.isFile()).map((f) => f.name));
      for (const f of expFiles) {
        if (!f.isFile() || !/\.wav$/i.test(f.name)) continue;
        const base = f.name.replace(/\.wav$/i, "");
        const hasSibling = [".mp3", ".opus", ".ogg", ".flac"].some((ext) =>
          expNames.has(`${base}${ext}`),
        );
        const wavPath = path.join(expDir, f.name);
        const st = await fs.stat(wavPath).catch(() => null);
        if (!st) continue;
        exportTasks.push({
          wavPath,
          opusPath: path.join(expDir, `${base}.opus`),
          hasCompressedSibling: hasSibling,
          wavBytes: st.size,
        });
      }
    }
  }

  const totalTasks = segTasks.length + exportTasks.length;
  if (totalTasks === 0) {
    onProgress?.({
      phase: "synthesize",
      message: "圧縮対象の WAV ファイルはありません",
      completed: 0,
      total: 0,
    });
    return {
      compressedSegments: 0,
      removedRedundantExports: 0,
      compressedExports: 0,
      bytesBefore: 0,
      bytesAfter: 0,
      savedBytes: 0,
      cancelled: false,
    };
  }

  let completed = 0;
  let compressedSegments = 0;
  let removedRedundantExports = 0;
  let compressedExports = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  let cancelled = false;

  // 1. 重複 exports/*.wav の削除 & 未圧縮 exports/*.wav の Opus 化
  for (const task of exportTasks) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    onProgress?.({
      phase: "synthesize",
      message: task.hasCompressedSibling
        ? `重複Export WAV削除中 (${completed + 1}/${totalTasks}): ${path.basename(task.wavPath)}`
        : `Export WAV圧縮中 (${completed + 1}/${totalTasks}): ${path.basename(task.wavPath)}`,
      completed,
      total: totalTasks,
    });

    bytesBefore += task.wavBytes;
    if (task.hasCompressedSibling) {
      await fs.rm(task.wavPath, { force: true });
      removedRedundantExports++;
    } else {
      await transcodeWavToOpus(task.wavPath, task.opusPath, DEFAULT_SEGMENT_OPUS_BITRATE, signal);
      const outStat = await fs.stat(task.opusPath);
      bytesAfter += outStat.size;
      await fs.rm(task.wavPath, { force: true });
      compressedExports++;
    }
    completed++;
  }

  // 2. セグメント WAV をエピソード単位でまとめて Opus 化 & script.json 更新
  const tasksByEp = new Map<string, SegTask[]>();
  for (const t of segTasks) {
    const key = `${t.workKey}::${t.episodeId}`;
    const list = tasksByEp.get(key) ?? [];
    list.push(t);
    tasksByEp.set(key, list);
  }

  for (const [, epTasks] of tasksByEp) {
    if (cancelled || signal?.aborted) {
      cancelled = true;
      break;
    }
    const { workKey, episodeId } = epTasks[0];
    let segments;
    try {
      segments = await store.loadScript(workKey, episodeId);
    } catch {
      segments = null;
    }
    const updatedIds = new Set<number>();

    try {
      for (const task of epTasks) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }
        onProgress?.({
          phase: "synthesize",
          message: `WAV圧縮中 (${completed + 1}/${totalTasks}): ${workKey}/${episodeId} #${task.segId}`,
          completed,
          total: totalTasks,
        });

        bytesBefore += task.wavBytes;
        await transcodeWavToOpus(task.wavPath, task.opusPath, DEFAULT_SEGMENT_OPUS_BITRATE, signal);
        const outStat = await fs.stat(task.opusPath);
        bytesAfter += outStat.size;
        await fs.rm(task.wavPath, { force: true });
        updatedIds.add(task.segId);
        compressedSegments++;
        completed++;
      }
    } finally {
      if (segments && updatedIds.size > 0) {
        let changed = false;
        for (const seg of segments) {
          if (updatedIds.has(seg.id)) {
            const expected = `/media/${workKey}/episodes/${episodeId}/seg_${String(seg.id).padStart(4, "0")}.opus`;
            if (seg.audioUrl !== expected) {
              seg.audioUrl = expected;
              changed = true;
            }
          }
        }
        if (changed) {
          await store.saveScript(workKey, episodeId, segments, false);
        }
      }
    }
  }

  store.invalidateStorageCache();
  const savedBytes = Math.max(0, bytesBefore - bytesAfter);
  onProgress?.({
    phase: "synthesize",
    message: cancelled
      ? `圧縮を中断しました (${compressedSegments} 件圧縮済み)`
      : `圧縮完了: セグメント ${compressedSegments} 件 / Export重複削除 ${removedRedundantExports} 件`,
    completed,
    total: totalTasks,
  });

  return {
    compressedSegments,
    removedRedundantExports,
    compressedExports,
    bytesBefore,
    bytesAfter,
    savedBytes,
    cancelled,
  };
}
