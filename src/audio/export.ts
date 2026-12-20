import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkStore } from "../store.js";

const execFileAsync = promisify(execFile);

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
    const wavPath = path.join(epDir, `seg_${String(seg.id).padStart(4, "0")}.wav`);
    let buf: Buffer;
    try {
      buf = await fs.readFile(wavPath);
    } catch {
      missingSegmentIds.push(seg.id);
      continue;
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
  const combinedWavPath = path.join(exportDir, `${episodeId}${suffix}.wav`);
  const wavBuf = buildWavBuffer({ ...baseFmt, pcmChunks });
  await fs.writeFile(combinedWavPath, wavBuf);

  let finalPath = combinedWavPath;
  if (format !== "wav") {
    finalPath = path.join(exportDir, `${episodeId}${suffix}.${format}`);
    const ep = work.episodes.find((e) => e.episodeId === episodeId);
    await transcodeWithGstreamer({
      inputWavPath: combinedWavPath,
      outputPath: finalPath,
      format,
      title: ep ? `${work.title} - ${ep.title}` : work.title,
      artist: work.author,
    });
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
