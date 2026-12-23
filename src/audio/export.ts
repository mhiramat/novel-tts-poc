import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { JobPhase } from "../types.js";
import type { WorkStore } from "../store.js";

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
    case "wav":
    default:
      return "audio/wav";
  }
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
): Promise<void> {
  const tmpPath = `${outputOpusPath}.${process.pid}.${Date.now()}.tmp`;
  const args = [
    "-q",
    "filesrc",
    `location=${inputWavPath}`,
    "!",
    "wavparse",
    "!",
    "audioconvert",
    "!",
    "audioresample",
    "!",
    "opusenc",
    `bitrate=${bitrate}`,
    "!",
    "oggmux",
    "!",
    "filesink",
    `location=${tmpPath}`,
  ];
  try {
    await execFileAsync("gst-launch-1.0", args, {
      timeout: 5 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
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
    `location=${filePath}`,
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
    `location=${tmpWav}`,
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
    `location=${inputWavPath}`,
    "!",
    "wavparse",
    "!",
    "audioconvert",
    "!",
    "audioresample",
    "!",
  ];

  if (format === "mp3") {
    args.push("lamemp3enc", "target=quality", "quality=4", "!", "id3v2mux");
  } else if (format === "opus") {
    args.push("opusenc", "bitrate=64000", "!", "oggmux");
  } else if (format === "ogg") {
    args.push("vorbisenc", "quality=0.5", "!", "oggmux");
  } else if (format === "flac") {
    args.push("flacenc");
  }

  args.push("!", "filesink", `location=${outputPath}`);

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
      parsed.sampleRate !== baseFmt.sampleRate ||
      parsed.numChannels !== baseFmt.numChannels ||
      parsed.bitsPerSample !== baseFmt.bitsPerSample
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

  const suffix =
    fromId !== undefined || toId !== undefined
      ? `_${fromId ?? 1}-${toId ?? filtered[filtered.length - 1].id}`
      : "";
  const wavBuf = buildWavBuffer({ ...baseFmt, pcmChunks });

  let finalPath: string;
  if (format === "wav") {
    finalPath = path.join(exportDir, `${episodeId}${suffix}.wav`);
    await fs.writeFile(finalPath, wavBuf);
  } else {
    // 圧縮フォーマット出力時は中間結合 WAV を OS 一時領域に作成し、変換後に即削除する
    finalPath = path.join(exportDir, `${episodeId}${suffix}.${format}`);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "novel-tts-exp-"));
    const tmpWavPath = path.join(tmpDir, `${episodeId}${suffix}.wav`);
    try {
      await fs.writeFile(tmpWavPath, wavBuf);
      const ep = work.episodes.find((e) => e.episodeId === episodeId);
      await transcodeWithGstreamer({
        inputWavPath: tmpWavPath,
        outputPath: finalPath,
        format,
        title: ep ? `${work.title} - ${ep.title}` : work.title,
        artist: work.author,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const stat = await fs.stat(finalPath);
  const relativePath = path.relative(store.dataRoot, finalPath).split(path.sep).join("/");
  const fileName = `${workKey}_${episodeId}${suffix}.${format}`;
  const mediaPath = `/media/${relativePath}`;
  const downloadPath = `/api/works/${encodeURIComponent(workKey)}/episodes/${encodeURIComponent(episodeId)}/export?format=${format}&download=1${fromId !== undefined ? `&fromId=${fromId}` : ""}${toId !== undefined ? `&toId=${toId}` : ""}`;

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
        const wavPath = path.join(epDir, f.name);
        const opusPath = path.join(epDir, `seg_${m[1]}.opus`);
        const st = await fs.stat(wavPath).catch(() => null);
        if (!st) continue;
        segTasks.push({
          workKey: w.workKey,
          episodeId,
          segId: Number(m[1]),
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
      await transcodeWavToOpus(task.wavPath, task.opusPath, DEFAULT_SEGMENT_OPUS_BITRATE);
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
      await transcodeWavToOpus(task.wavPath, task.opusPath, DEFAULT_SEGMENT_OPUS_BITRATE);
      const outStat = await fs.stat(task.opusPath);
      bytesAfter += outStat.size;
      await fs.rm(task.wavPath, { force: true });
      updatedIds.add(task.segId);
      compressedSegments++;
      completed++;
    }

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
