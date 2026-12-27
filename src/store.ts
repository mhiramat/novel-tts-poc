import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CastLibraryBundleItem,
  CastLibraryBundleV1,
  CastLibraryEntry,
  CastLibraryLinkMode,
  CastLibrarySourceInfo,
  EpisodeCastConfig,
  NormalizedWork,
  PlayerEvent,
  ReadingDictEntry,
  ReadingDictScope,
  ReadingDictSuggestion,
  ResolvedReadingDictEntry,
  ScriptSegment,
  SpeakerProfile,
  SpeakerVariant,
} from "./types.js";
import { finalizeSegmentAudioAsOpus } from "./audio/export.js";
import { normalizeSpeechDirection } from "./direction/presets.js";
import { mergeReadingDicts, type ScopedReadingDicts } from "./reading_dict.js";
import { cleanUnsupportedTagsFromTtsText } from "./tts/irodori_tags.js";

type EventListener = (event: PlayerEvent) => void;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_WORK_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const MAX_CAST_IMPORT_ENTRIES = 100;
const MAX_CAST_IMPORT_GGUF_BYTES = 64 * 1024 * 1024;
const MAX_CAST_IMPORT_SAMPLE_BYTES = 20 * 1024 * 1024;

function assertSafeId(label: string, value: string): void {
  if (!SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

function assertSafeWorkKey(value: string): void {
  if (!SAFE_WORK_KEY_RE.test(value)) {
    throw new Error(`Invalid workKey: "${value}"`);
  }
}

function normalizeAliases(aliases: string[] | undefined, excludeName?: string): string[] | undefined {
  if (!Array.isArray(aliases) || aliases.length === 0) return undefined;
  const seen = new Set<string>();
  const exclude = excludeName?.trim();
  const out: string[] = [];
  for (const raw of aliases) {
    const clean = String(raw ?? "").trim();
    if (!clean || clean === exclude || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeTags(tags: string[] | undefined): string[] | undefined {
  if (!Array.isArray(tags) || tags.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = String(raw ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeCastLibraryEntry(entry: CastLibraryEntry): CastLibraryEntry {
  const tags = normalizeTags(entry.tags);
  const description = entry.description?.trim() || undefined;
  const rawParent = entry.parentCastId?.trim();
  const parentCastId = rawParent && rawParent !== entry.id.trim() ? rawParent : undefined;
  const actingInstructions = entry.actingInstructions?.trim() || undefined;
  const sampleText = entry.sampleText?.trim() || undefined;
  const seed =
    typeof entry.seed === "number" && Number.isInteger(entry.seed) && entry.seed >= 0
      ? entry.seed
      : undefined;
  return {
    ...entry,
    id: entry.id.trim(),
    name: entry.name.trim(),
    ...(tags ? { tags } : { tags: undefined }),
    ...(description ? { description } : { description: undefined }),
    ...(parentCastId ? { parentCastId } : { parentCastId: undefined }),
    ...(actingInstructions ? { actingInstructions } : { actingInstructions: undefined }),
    voiceCaption: entry.voiceCaption.trim(),
    defaultInstructions: entry.defaultInstructions.trim(),
    ...(seed !== undefined ? { seed } : { seed: undefined }),
    ...(sampleText ? { sampleText } : { sampleText: undefined }),
  };
}

export interface CastLibraryUsageItem {
  workKey: string;
  workTitle: string;
  speakerId: string;
  speakerName: string;
  variantId?: string;
  variantLabel?: string;
  mode: CastLibraryLinkMode;
}

function normalizeSpeakerVariant(v: SpeakerVariant): SpeakerVariant {
  const aliases = normalizeAliases(v.aliases, v.label);
  const defaultDirection = normalizeSpeechDirection(v.defaultDirection);
  const voiceSeed =
    typeof v.voiceSeed === "number" && Number.isInteger(v.voiceSeed) && v.voiceSeed >= 0
      ? v.voiceSeed
      : undefined;
  const libraryCastId = v.libraryCastId?.trim() || undefined;
  const libraryLinkMode: CastLibraryLinkMode | undefined =
    libraryCastId && (v.libraryLinkMode === "link" || v.libraryLinkMode === "copy")
      ? v.libraryLinkMode
      : undefined;
  return {
    ...v,
    id: v.id.trim(),
    label: v.label.trim(),
    attributes: v.attributes.trim(),
    ...(aliases ? { aliases } : { aliases: undefined }),
    ...(defaultDirection ? { defaultDirection } : { defaultDirection: undefined }),
    voiceCaption: v.voiceCaption?.trim() || undefined,
    defaultInstructions: v.defaultInstructions?.trim() || undefined,
    ...(voiceSeed !== undefined ? { voiceSeed } : { voiceSeed: undefined }),
    sampleText: v.sampleText?.trim() || undefined,
    ...(libraryCastId ? { libraryCastId } : { libraryCastId: undefined }),
    ...(libraryLinkMode ? { libraryLinkMode } : { libraryLinkMode: undefined }),
  };
}

function normalizeSpeakerProfile(sp: SpeakerProfile): SpeakerProfile {
  const name = sp.name.trim();
  const aliases = normalizeAliases(sp.aliases, name);
  const rawAliasOf = sp.aliasOf?.trim();
  const aliasOf = rawAliasOf && rawAliasOf !== sp.id ? rawAliasOf : undefined;
  const voiceSeed =
    typeof sp.voiceSeed === "number" && Number.isInteger(sp.voiceSeed) && sp.voiceSeed >= 0
      ? sp.voiceSeed
      : undefined;
  const libraryCastId = sp.libraryCastId?.trim() || undefined;
  const libraryLinkMode: CastLibraryLinkMode | undefined =
    libraryCastId && (sp.libraryLinkMode === "link" || sp.libraryLinkMode === "copy")
      ? sp.libraryLinkMode
      : undefined;
  const variants = Array.isArray(sp.variants) && sp.variants.length > 0
    ? sp.variants.map(normalizeSpeakerVariant)
    : undefined;
  return {
    ...sp,
    name,
    aliases,
    ...(aliasOf ? { aliasOf } : { aliasOf: undefined }),
    ...(voiceSeed !== undefined ? { voiceSeed } : { voiceSeed: undefined }),
    sampleText: sp.sampleText?.trim() || undefined,
    ...(libraryCastId ? { libraryCastId } : { libraryCastId: undefined }),
    ...(libraryLinkMode ? { libraryLinkMode } : { libraryLinkMode: undefined }),
    variants,
  };
}

export interface StorageCategoryStat {
  bytes: number;
  count: number;
}

export interface WorkStorageUsage {
  workKey: string;
  title: string;
  totalBytes: number;
  totalFiles: number;
  segmentWavs: StorageCategoryStat;
  exports: StorageCategoryStat;
  voiceModels: StorageCategoryStat;
  other: StorageCategoryStat;
}

export interface StorageUsageSummary {
  dataRoot: string;
  totalBytes: number;
  totalFiles: number;
  categories: {
    segmentWavs: StorageCategoryStat;
    exports: StorageCategoryStat;
    voiceModels: StorageCategoryStat;
    other: StorageCategoryStat;
  };
  uncompressedWav: StorageCategoryStat;
  disk: {
    totalBytes: number;
    freeBytes: number;
    usedBytes: number;
    usedPercent: number;
    dataPercentOfDisk: number;
  } | null;
  works: WorkStorageUsage[];
  computedAt: string;
}

export class WorkStore {
  public readonly dataRoot: string;
  private listeners = new Set<EventListener>();
  private storageCache: { data: StorageUsageSummary; expiresAt: number } | null = null;

  constructor(dataRoot: string) {
    this.dataRoot = path.resolve(dataRoot);
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitEvent(event: PlayerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error("[WorkStore] Event listener error:", err);
      }
    }
  }

  getWorkDir(workKey: string): string {
    assertSafeWorkKey(workKey);
    return path.join(this.dataRoot, workKey);
  }

  getVoiceDir(workKey: string): string {
    return path.join(this.getWorkDir(workKey), "voices");
  }

  getEpisodeDir(workKey: string, episodeId: string): string {
    assertSafeId("episodeId", episodeId);
    return path.join(this.getWorkDir(workKey), "episodes", episodeId);
  }

  private getDictDir(): string {
    return path.join(this.dataRoot, "_dictionaries");
  }

  getCastLibraryDir(): string {
    return path.join(this.dataRoot, "_cast_library");
  }

  private getCastLibraryRegistryPath(): string {
    return path.join(this.getCastLibraryDir(), "registry.json");
  }

  getCastLibraryVoicePath(castId: string): string {
    assertSafeId("castId", castId);
    return path.join(this.getCastLibraryDir(), `${castId}.voice.gguf`);
  }

  resolveMediaUrlToPath(mediaUrl: string | undefined): string | null {
    if (!mediaUrl || !mediaUrl.startsWith("/media/")) return null;
    const rawRel = mediaUrl.replace(/^\/media\//, "").split("?")[0];
    if (!rawRel) return null;
    let rel: string;
    try {
      rel = decodeURIComponent(rawRel);
    } catch {
      return null;
    }
    if (!rel || rel.includes("\0")) return null;
    const abs = path.resolve(this.dataRoot, rel);
    const rootWithSep = `${path.resolve(this.dataRoot)}${path.sep}`;
    if (!abs.startsWith(rootWithSep)) return null;
    return abs;
  }

  private getGlobalDictPath(): string {
    return path.join(this.getDictDir(), "global.json");
  }

  private getAuthorDictsPath(): string {
    return path.join(this.getDictDir(), "authors.json");
  }

  private getWorkDictPath(workKey: string): string {
    return path.join(this.getWorkDir(workKey), "reading_dict.json");
  }

  private getReadingSuggestionsPath(workKey: string): string {
    return path.join(this.getWorkDir(workKey), "reading_suggestions.json");
  }

  private async writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async saveWork(work: NormalizedWork): Promise<void> {
    const filePath = path.join(this.getWorkDir(work.workKey), "work.json");
    await this.writeJsonAtomic(filePath, work);
    this.emitEvent({ type: "work_updated", workKey: work.workKey, title: work.title });
  }

  async loadWork(workKey: string): Promise<NormalizedWork> {
    const filePath = path.join(this.getWorkDir(workKey), "work.json");
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw) as NormalizedWork;
  }

  async listWorks(): Promise<
    Array<{
      workKey: string;
      sourceId: string;
      title: string;
      author: string;
      episodeCount: number;
      fetchedAt: string;
    }>
  > {
    await fs.mkdir(this.dataRoot, { recursive: true });
    const entries = await fs.readdir(this.dataRoot, { withFileTypes: true });
    const results = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!SAFE_ID_RE.test(entry.name)) continue;
      try {
        const work = await this.loadWork(entry.name);
        results.push({
          workKey: work.workKey,
          sourceId: work.sourceId,
          title: work.title,
          author: work.author,
          episodeCount: work.episodes.length,
          fetchedAt: work.fetchedAt,
        });
      } catch {
        // Incomplete or non-work directory; ignore.
      }
    }

    return results.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
  }

  async loadSpeakers(workKey: string): Promise<SpeakerProfile[]> {
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw) as SpeakerProfile[];
      return Array.isArray(parsed) ? parsed.map(normalizeSpeakerProfile) : [];
    } catch {
      return [];
    }
  }

  async saveSpeakers(workKey: string, speakers: SpeakerProfile[]): Promise<SpeakerProfile[]> {
    const normalized = speakers.map(normalizeSpeakerProfile);
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    await this.writeJsonAtomic(filePath, normalized);
    this.emitEvent({ type: "speakers_updated", workKey });
    return normalized;
  }

  async upsertSpeaker(workKey: string, speaker: SpeakerProfile): Promise<SpeakerProfile[]> {
    const list = await this.loadSpeakers(workKey);
    const clean = normalizeSpeakerProfile(speaker);
    const idx = list.findIndex((s) => s.id === clean.id);
    if (idx >= 0) {
      list[idx] = clean;
    } else {
      list.push(clean);
    }
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    await this.writeJsonAtomic(filePath, list);
    this.emitEvent({ type: "speaker_updated", workKey, speakerId: clean.id });
    return list;
  }

  async updateSpeakerMetadata(
    workKey: string,
    speakerId: string,
    patch: {
      name?: string;
      aliases?: string[];
      addAliases?: string[];
      attributes?: string;
      defaultInstructions?: string;
      keepOldNameAsAlias?: boolean;
    },
  ): Promise<SpeakerProfile> {
    const list = await this.loadSpeakers(workKey);
    const idx = list.findIndex((s) => s.id === speakerId);
    if (idx < 0) {
      throw new Error(`話者 "${speakerId}" が見つかりません。`);
    }
    const current = list[idx];
    const nextName = patch.name?.trim() || current.name;
    const baseAliases =
      patch.aliases !== undefined ? [...patch.aliases] : [...(current.aliases ?? [])];
    if (patch.keepOldNameAsAlias !== false && nextName !== current.name) {
      baseAliases.push(current.name);
    }
    if (patch.addAliases) {
      baseAliases.push(...patch.addAliases);
    }

    const updated = normalizeSpeakerProfile({
      ...current,
      name: nextName,
      aliases: baseAliases,
      attributes: patch.attributes?.trim() || current.attributes,
      defaultInstructions:
        patch.defaultInstructions?.trim() || current.defaultInstructions,
      updatedAt: new Date().toISOString(),
    });
    list[idx] = updated;
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    await this.writeJsonAtomic(filePath, list);
    this.emitEvent({ type: "speaker_updated", workKey, speakerId: updated.id });
    return updated;
  }

  async upsertSpeakerVariant(
    workKey: string,
    speakerId: string,
    variant: SpeakerVariant,
  ): Promise<SpeakerProfile> {
    const list = await this.loadSpeakers(workKey);
    const idx = list.findIndex((s) => s.id === speakerId);
    if (idx < 0) {
      throw new Error(`話者 "${speakerId}" が見つかりません。`);
    }
    const current = list[idx];
    const cleanVariant = normalizeSpeakerVariant(variant);
    const nextVariants = [...(current.variants ?? [])];
    const vIdx = nextVariants.findIndex((v) => v.id === cleanVariant.id);
    if (vIdx >= 0) {
      nextVariants[vIdx] = cleanVariant;
    } else {
      nextVariants.push(cleanVariant);
    }
    const updated = normalizeSpeakerProfile({
      ...current,
      variants: nextVariants,
      updatedAt: new Date().toISOString(),
    });
    list[idx] = updated;
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    await this.writeJsonAtomic(filePath, list);
    this.emitEvent({ type: "speaker_updated", workKey, speakerId: updated.id });
    return updated;
  }

  async deleteSpeakerVariant(
    workKey: string,
    speakerId: string,
    variantId: string,
  ): Promise<SpeakerProfile> {
    const list = await this.loadSpeakers(workKey);
    const idx = list.findIndex((s) => s.id === speakerId);
    if (idx < 0) {
      throw new Error(`話者 "${speakerId}" が見つかりません。`);
    }
    const current = list[idx];
    const removedVariant = (current.variants ?? []).find((v) => v.id === variantId);
    const nextVariants = (current.variants ?? []).filter((v) => v.id !== variantId);
    const updated = normalizeSpeakerProfile({
      ...current,
      variants: nextVariants.length > 0 ? nextVariants : undefined,
      updatedAt: new Date().toISOString(),
    });
    list[idx] = updated;
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    await this.writeJsonAtomic(filePath, list);

    // 削除したバリアントの作品ローカル声ファイル・サンプル音声を削除（ライブラリ直参照ファイルは保護）
    const voiceDir = path.resolve(this.getVoiceDir(workKey));
    const voiceDirWithSep = `${voiceDir}${path.sep}`;
    const filesToDelete = new Set<string>([
      path.join(voiceDir, `${speakerId}__${variantId}_sample.wav`),
      path.join(voiceDir, `${speakerId}__${variantId}_sample.opus`),
      path.join(voiceDir, `${speakerId}__${variantId}.voice.gguf`),
    ]);
    if (removedVariant?.voiceFile) {
      filesToDelete.add(removedVariant.voiceFile);
    }
    for (const f of filesToDelete) {
      if (f && path.resolve(f).startsWith(voiceDirWithSep)) {
        await fs.unlink(f).catch(() => {});
      }
    }

    // 全エピソードの script.json / episode_cast.json から削除済み variantId 参照をクリア
    const episodesRoot = path.join(this.getWorkDir(workKey), "episodes");
    let epDirs: string[] = [];
    try {
      const entries = await fs.readdir(episodesRoot, { withFileTypes: true });
      epDirs = entries
        .filter((e) => e.isDirectory() && SAFE_ID_RE.test(e.name))
        .map((e) => e.name);
    } catch {
      epDirs = [];
    }

    for (const epId of epDirs) {
      try {
        const segments = await this.loadScript(workKey, epId);
        let segChanged = false;
        for (const seg of segments) {
          if (seg.speakerId === speakerId && seg.variantId === variantId) {
            seg.variantId = undefined;
            seg.audioUrl = undefined;
            seg.synthesizedSig = undefined;
            segChanged = true;
          }
        }
        if (segChanged) {
          await this.saveScript(workKey, epId, segments, true);
        }
      } catch {
        // ignore
      }
      try {
        const epCast = await this.loadEpisodeCast(workKey, epId);
        if (
          epCast.speakers.some(
            (s) => s.speakerId === speakerId && s.variantId === variantId,
          )
        ) {
          await this.saveEpisodeCast(workKey, epId, {
            episodeId: epId,
            speakers: epCast.speakers.map((s) =>
              s.speakerId === speakerId && s.variantId === variantId
                ? { ...s, variantId: undefined }
                : s,
            ),
            updatedAt: new Date().toISOString(),
          });
        }
      } catch {
        // ignore
      }
    }

    this.invalidateStorageCache();
    this.emitEvent({ type: "speaker_updated", workKey, speakerId: updated.id });
    return updated;
  }

  /**
   * 重複登録された話者 (sourceSpeakerId) を基本形話者 (targetSpeakerId) へ統合する。
   * 名前・エイリアス・バリアントを吸収し、全エピソードの台本・エピソード設定内の speakerId を一括置換する。
   */
  async mergeSpeakers(params: {
    workKey: string;
    sourceSpeakerId: string;
    targetSpeakerId: string;
  }): Promise<{
    target: SpeakerProfile;
    updatedEpisodes: string[];
    updatedSegmentCount: number;
  }> {
    if (params.sourceSpeakerId === params.targetSpeakerId) {
      throw new Error("統合元と統合先に同じ話者IDは指定できません。");
    }
    const list = await this.loadSpeakers(params.workKey);
    const source = list.find((s) => s.id === params.sourceSpeakerId);
    const targetIdx = list.findIndex((s) => s.id === params.targetSpeakerId);
    if (!source) {
      throw new Error(`統合元の話者 "${params.sourceSpeakerId}" が見つかりません。`);
    }
    if (targetIdx < 0) {
      throw new Error(`統合先の話者 "${params.targetSpeakerId}" が見つかりません。`);
    }

    const target = list[targetIdx];
    const mergedAliases = [
      ...(target.aliases ?? []),
      source.name,
      ...(source.aliases ?? []),
    ];

    const mergedVariants = [...(target.variants ?? [])];
    const usedVariantIds = new Set(mergedVariants.map((v) => v.id));
    const variantIdRenameMap = new Map<string, string>();
    for (const sv of source.variants ?? []) {
      let vid = sv.id;
      let suffix = 2;
      while (usedVariantIds.has(vid)) {
        vid = `${sv.id}_${suffix++}`;
      }
      usedVariantIds.add(vid);
      if (vid !== sv.id) {
        variantIdRenameMap.set(sv.id, vid);
      }
      mergedVariants.push({ ...sv, id: vid });
    }

    const updatedTarget = normalizeSpeakerProfile({
      ...target,
      aliases: mergedAliases,
      variants: mergedVariants.length > 0 ? mergedVariants : undefined,
      updatedAt: new Date().toISOString(),
    });

    const nextSpeakers = list
      .filter((s) => s.id !== params.sourceSpeakerId)
      .map((s) => {
        if (s.id === params.targetSpeakerId) return updatedTarget;
        if (s.aliasOf === params.sourceSpeakerId) {
          return normalizeSpeakerProfile({ ...s, aliasOf: params.targetSpeakerId });
        }
        return s;
      });

    await this.saveSpeakers(params.workKey, nextSpeakers);

    // 統合元話者自身の作品ローカル声ファイル・サンプル音声を削除（バリアントの専用声ファイルとライブラリ直参照は保持）
    const voiceDir = path.resolve(this.getVoiceDir(params.workKey));
    const voiceDirWithSep = `${voiceDir}${path.sep}`;
    const referencedVoiceFiles = new Set<string>();
    for (const sp of nextSpeakers) {
      if (sp.voiceFile) referencedVoiceFiles.add(path.resolve(sp.voiceFile));
      for (const v of sp.variants ?? []) {
        if (v.voiceFile) referencedVoiceFiles.add(path.resolve(v.voiceFile));
      }
    }
    const sourceLocalFiles = [
      source.voiceFile,
      path.join(voiceDir, `${source.id}.voice.gguf`),
      path.join(voiceDir, `${source.id}_sample.wav`),
      path.join(voiceDir, `${source.id}_sample.opus`),
    ];
    for (const f of sourceLocalFiles) {
      if (!f) continue;
      const abs = path.resolve(f);
      if (abs.startsWith(voiceDirWithSep) && !referencedVoiceFiles.has(abs)) {
        await fs.unlink(abs).catch(() => {});
      }
    }

    // 全エピソードの script.json / episode_cast.json を走査して speakerId を書き換え
    const episodesRoot = path.join(this.getWorkDir(params.workKey), "episodes");
    const updatedEpisodes: string[] = [];
    let updatedSegmentCount = 0;

    let epDirs: string[] = [];
    try {
      const entries = await fs.readdir(episodesRoot, { withFileTypes: true });
      epDirs = entries
        .filter((e) => e.isDirectory() && SAFE_ID_RE.test(e.name))
        .map((e) => e.name);
    } catch {
      epDirs = [];
    }

    for (const epId of epDirs) {
      let epChanged = false;
      try {
        const segments = await this.loadScript(params.workKey, epId);
        let segChanged = false;
        for (const seg of segments) {
          if (seg.speakerId === params.sourceSpeakerId) {
            seg.speakerId = params.targetSpeakerId;
            if (seg.variantId && variantIdRenameMap.has(seg.variantId)) {
              seg.variantId = variantIdRenameMap.get(seg.variantId);
            }
            seg.audioUrl = undefined;
            seg.synthesizedSig = undefined;
            segChanged = true;
            updatedSegmentCount++;
          }
        }
        if (segChanged) {
          await this.saveScript(params.workKey, epId, segments, true);
          epChanged = true;
        }
      } catch {
        // script.json 未作成エピソードは無視
      }

      try {
        const epCast = await this.loadEpisodeCast(params.workKey, epId);
        const hasSource = epCast.speakers.some(
          (s) => s.speakerId === params.sourceSpeakerId,
        );
        if (hasSource) {
          const hasTarget = epCast.speakers.some(
            (s) => s.speakerId === params.targetSpeakerId,
          );
          const nextEpSpeakers = hasTarget
            ? epCast.speakers.filter((s) => s.speakerId !== params.sourceSpeakerId)
            : epCast.speakers.map((s) =>
                s.speakerId === params.sourceSpeakerId
                  ? {
                      ...s,
                      speakerId: params.targetSpeakerId,
                      ...(s.variantId && variantIdRenameMap.has(s.variantId)
                        ? { variantId: variantIdRenameMap.get(s.variantId) }
                        : {}),
                    }
                  : s,
              );
          await this.saveEpisodeCast(params.workKey, epId, {
            episodeId: epId,
            speakers: nextEpSpeakers,
            updatedAt: new Date().toISOString(),
          });
          epChanged = true;
        }
      } catch {
        // ignore
      }

      if (epChanged) {
        updatedEpisodes.push(epId);
      }
    }

    return {
      target: updatedTarget,
      updatedEpisodes,
      updatedSegmentCount,
    };
  }

  /**
   * 既存話者 (speakerId) を別の既存話者 (targetSpeakerId) の別名として非破壊リンク、またはリンク解除 (null) する。
   * リンク時は対象話者の名前・別名を親話者の aliases にも反映し、当該話者セグメントのキャッシュ音声を無効化する。
   */
  async linkSpeakerAlias(params: {
    workKey: string;
    speakerId: string;
    targetSpeakerId: string | null;
  }): Promise<{
    speaker: SpeakerProfile;
    target?: SpeakerProfile;
    invalidatedEpisodes: string[];
    invalidatedSegmentCount: number;
  }> {
    const list = await this.loadSpeakers(params.workKey);
    const idx = list.findIndex((s) => s.id === params.speakerId);
    if (idx < 0) {
      throw new Error(`話者 "${params.speakerId}" が見つかりません。`);
    }

    const current = list[idx];
    let resolvedTarget: SpeakerProfile | undefined;

    if (params.targetSpeakerId === null || !params.targetSpeakerId.trim()) {
      list[idx] = normalizeSpeakerProfile({
        ...current,
        aliasOf: undefined,
        updatedAt: new Date().toISOString(),
      });
    } else {
      const requestedTargetId = params.targetSpeakerId.trim();
      if (requestedTargetId === params.speakerId) {
        throw new Error("自分自身を別名リンク先には指定できません。");
      }
      const byId = new Map(list.map((s) => [s.id, s]));
      let rootTarget = byId.get(requestedTargetId);
      if (!rootTarget) {
        throw new Error(`リンク先の話者 "${requestedTargetId}" が見つかりません。`);
      }

      // 循環リンクを防止しつつルート話者へ正規化
      const visited = new Set<string>([params.speakerId, rootTarget.id]);
      while (rootTarget.aliasOf) {
        if (visited.has(rootTarget.aliasOf)) {
          throw new Error("別名リンクが循環するため設定できません。");
        }
        const parent = byId.get(rootTarget.aliasOf);
        if (!parent) break;
        visited.add(parent.id);
        rootTarget = parent;
      }

      const now = new Date().toISOString();
      list[idx] = normalizeSpeakerProfile({
        ...current,
        aliasOf: rootTarget.id,
        updatedAt: now,
      });

      // リンク元を指していた別話者があればルートへ張り替え
      for (let i = 0; i < list.length; i++) {
        if (list[i].aliasOf === params.speakerId) {
          list[i] = normalizeSpeakerProfile({
            ...list[i],
            aliasOf: rootTarget.id,
            updatedAt: now,
          });
        }
      }

      // 親話者の aliases にもリンク元の名前・別名を自動反映
      const tIdx = list.findIndex((s) => s.id === rootTarget.id);
      if (tIdx >= 0) {
        list[tIdx] = normalizeSpeakerProfile({
          ...list[tIdx],
          aliases: [
            ...(list[tIdx].aliases ?? []),
            current.name,
            ...(current.aliases ?? []),
          ],
          updatedAt: now,
        });
        resolvedTarget = list[tIdx];
      }
    }

    await this.saveSpeakers(params.workKey, list);

    // 当該話者を参照している全エピソードセグメントの音声キャッシュを無効化
    const episodesRoot = path.join(this.getWorkDir(params.workKey), "episodes");
    const invalidatedEpisodes: string[] = [];
    let invalidatedSegmentCount = 0;

    let epDirs: string[] = [];
    try {
      const entries = await fs.readdir(episodesRoot, { withFileTypes: true });
      epDirs = entries
        .filter((e) => e.isDirectory() && SAFE_ID_RE.test(e.name))
        .map((e) => e.name);
    } catch {
      epDirs = [];
    }

    for (const epId of epDirs) {
      try {
        const segments = await this.loadScript(params.workKey, epId);
        let changed = false;
        for (const seg of segments) {
          if (seg.speakerId === params.speakerId && seg.audioUrl) {
            seg.audioUrl = undefined;
            seg.synthesizedSig = undefined;
            changed = true;
            invalidatedSegmentCount++;
          }
        }
        if (changed) {
          await this.saveScript(params.workKey, epId, segments, true);
          invalidatedEpisodes.push(epId);
        }
      } catch {
        // ignore
      }
    }

    return {
      speaker: list[idx],
      target: resolvedTarget,
      invalidatedEpisodes,
      invalidatedSegmentCount,
    };
  }

  /**
   * 登録済み話者を削除し、関連する声ファイル(.voice.gguf / _sample.wav)を削除する。
   * 既存エピソードの台本が削除対象話者を参照している場合は fallbackSpeakerId（既定: narrator 等）へ付け替える。
   */
  async deleteSpeaker(params: {
    workKey: string;
    speakerId: string;
    fallbackSpeakerId?: string;
  }): Promise<{
    deletedSpeakerId: string;
    fallbackSpeakerId: string | null;
    updatedEpisodes: string[];
    updatedSegmentCount: number;
  }> {
    const list = await this.loadSpeakers(params.workKey);
    const target = list.find((s) => s.id === params.speakerId);
    if (!target) {
      throw new Error(`話者 "${params.speakerId}" が見つかりません。`);
    }

    const remaining = list
      .filter((s) => s.id !== params.speakerId)
      .map((s) =>
        s.aliasOf === params.speakerId
          ? normalizeSpeakerProfile({ ...s, aliasOf: undefined })
          : s,
      );

    let fallbackId: string | null = null;
    if (params.fallbackSpeakerId?.trim()) {
      const reqId = params.fallbackSpeakerId.trim();
      if (!remaining.some((s) => s.id === reqId)) {
        throw new Error(`付け替え先の話者 "${reqId}" が見つかりません。`);
      }
      fallbackId = reqId;
    } else if (remaining.length > 0) {
      fallbackId =
        remaining.find((s) => s.id === "narrator")?.id ?? remaining[0].id;
    }

    await this.saveSpeakers(params.workKey, remaining);

    // 作品ローカルの声ファイル・サンプル音声のみを削除（キャストライブラリ直参照のファイルは絶対に消さない）
    const voiceDir = path.resolve(this.getVoiceDir(params.workKey));
    const voiceDirWithSep = `${voiceDir}${path.sep}`;
    const filesToDelete = new Set<string>([
      target.voiceFile,
      path.join(voiceDir, `${target.id}_sample.wav`),
      path.join(voiceDir, `${target.id}_sample.opus`),
      path.join(voiceDir, `${target.id}.voice.gguf`),
    ]);
    for (const v of target.variants ?? []) {
      if (v.voiceFile) filesToDelete.add(v.voiceFile);
      filesToDelete.add(path.join(voiceDir, `${target.id}__${v.id}_sample.wav`));
      filesToDelete.add(path.join(voiceDir, `${target.id}__${v.id}_sample.opus`));
      filesToDelete.add(path.join(voiceDir, `${target.id}__${v.id}.voice.gguf`));
    }
    for (const f of filesToDelete) {
      if (f && path.resolve(f).startsWith(voiceDirWithSep)) {
        await fs.unlink(f).catch(() => {});
      }
    }

    // 全エピソードの script.json / episode_cast.json から参照を付け替え・削除
    const episodesRoot = path.join(this.getWorkDir(params.workKey), "episodes");
    const updatedEpisodes: string[] = [];
    let updatedSegmentCount = 0;

    let epDirs: string[] = [];
    try {
      const entries = await fs.readdir(episodesRoot, { withFileTypes: true });
      epDirs = entries
        .filter((e) => e.isDirectory() && SAFE_ID_RE.test(e.name))
        .map((e) => e.name);
    } catch {
      epDirs = [];
    }

    for (const epId of epDirs) {
      let epChanged = false;
      if (fallbackId) {
        try {
          const segments = await this.loadScript(params.workKey, epId);
          let segChanged = false;
          for (const seg of segments) {
            if (seg.speakerId === params.speakerId) {
              seg.speakerId = fallbackId;
              seg.variantId = undefined;
              seg.audioUrl = undefined;
              seg.synthesizedSig = undefined;
              segChanged = true;
              updatedSegmentCount++;
            }
          }
          if (segChanged) {
            await this.saveScript(params.workKey, epId, segments, true);
            epChanged = true;
          }
        } catch {
          // ignore
        }
      }

      try {
        const epCast = await this.loadEpisodeCast(params.workKey, epId);
        if (epCast.speakers.some((s) => s.speakerId === params.speakerId)) {
          await this.saveEpisodeCast(params.workKey, epId, {
            episodeId: epId,
            speakers: epCast.speakers.filter((s) => s.speakerId !== params.speakerId),
            updatedAt: new Date().toISOString(),
          });
          epChanged = true;
        }
      } catch {
        // ignore
      }

      if (epChanged) {
        updatedEpisodes.push(epId);
      }
    }

    return {
      deletedSpeakerId: params.speakerId,
      fallbackSpeakerId: fallbackId,
      updatedEpisodes,
      updatedSegmentCount,
    };
  }

  async loadEpisodeCast(workKey: string, episodeId: string): Promise<EpisodeCastConfig> {
    const filePath = path.join(this.getEpisodeDir(workKey, episodeId), "episode_cast.json");
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw) as EpisodeCastConfig;
      const speakers = Array.isArray(parsed.speakers)
        ? parsed.speakers
            .filter((s) => s && typeof s.speakerId === "string" && s.speakerId.trim())
            .map((s) => ({
              speakerId: s.speakerId.trim(),
              variantId: s.variantId?.trim() || undefined,
              defaultDirection: normalizeSpeechDirection(s.defaultDirection),
              note: s.note?.trim() || undefined,
            }))
        : [];
      return {
        episodeId,
        speakers,
        updatedAt: parsed.updatedAt || "",
      };
    } catch {
      return {
        episodeId,
        speakers: [],
        updatedAt: "",
      };
    }
  }

  async saveEpisodeCast(
    workKey: string,
    episodeId: string,
    config: EpisodeCastConfig,
  ): Promise<EpisodeCastConfig> {
    const cleaned: EpisodeCastConfig = {
      episodeId,
      speakers: config.speakers
        .filter((s) => s.speakerId.trim())
        .map((s) => ({
          speakerId: s.speakerId.trim(),
          variantId: s.variantId?.trim() || undefined,
          defaultDirection: normalizeSpeechDirection(s.defaultDirection),
          note: s.note?.trim() || undefined,
        }))
        .filter((s) => s.variantId || s.defaultDirection || s.note),
      updatedAt: new Date().toISOString(),
    };
    const filePath = path.join(this.getEpisodeDir(workKey, episodeId), "episode_cast.json");
    await this.writeJsonAtomic(filePath, cleaned);
    this.emitEvent({ type: "episode_cast_updated", workKey, episodeId });
    return cleaned;
  }

  async saveScript(
    workKey: string,
    episodeId: string,
    segments: ScriptSegment[],
    emit = true,
  ): Promise<void> {
    const cleaned: ScriptSegment[] = segments.map((seg) => {
      const direction = normalizeSpeechDirection(seg.direction);
      const customInstructions = seg.customInstructions?.trim() || undefined;
      const ttsText = cleanUnsupportedTagsFromTtsText(seg.ttsText) || seg.ttsText.trim();
      const out: ScriptSegment = {
        id: seg.id,
        type: seg.type,
        speakerId: seg.speakerId,
        ...(seg.variantId?.trim() ? { variantId: seg.variantId.trim() } : {}),
        displayText: seg.displayText,
        ttsText,
        ...(direction ? { direction } : {}),
        ...(customInstructions ? { customInstructions } : {}),
        pauseAfterMs: seg.pauseAfterMs,
        ...(seg.audioUrl ? { audioUrl: seg.audioUrl } : {}),
        ...(seg.synthesizedSig ? { synthesizedSig: seg.synthesizedSig } : {}),
      };
      return out;
    });
    const filePath = path.join(this.getEpisodeDir(workKey, episodeId), "script.json");
    await this.writeJsonAtomic(filePath, cleaned);
    if (emit) {
      this.emitEvent({
        type: "script_updated",
        workKey,
        episodeId,
        count: cleaned.length,
      });
    }
  }

  async loadScript(workKey: string, episodeId: string): Promise<ScriptSegment[]> {
    const filePath = path.join(this.getEpisodeDir(workKey, episodeId), "script.json");
    const raw = await fs.readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as ScriptSegment[];
    if (!Array.isArray(parsed)) return [];

    // 旧データ互換正規化:
    // 1. ttsText から "[笑い]" 等の未対応タグを自動除去
    // 2. 旧仕様で焼き込まれていた話者の defaultInstructions と一致する instructions はデフォルト（未指定）へ解放
    const speakers = await this.loadSpeakers(workKey);
    const defaultInstSet = new Set(
      speakers.map((s) => s.defaultInstructions.trim()).filter(Boolean),
    );

    return parsed.map((seg) => {
      const cleanedTts = cleanUnsupportedTagsFromTtsText(seg.ttsText) || seg.ttsText;
      const direction = normalizeSpeechDirection(seg.direction);
      let customInstructions = seg.customInstructions?.trim() || undefined;

      if (!customInstructions && !direction && seg.instructions?.trim()) {
        const legacy = seg.instructions.trim();
        if (!defaultInstSet.has(legacy)) {
          customInstructions = legacy;
        }
      }

      return {
        id: seg.id,
        type: seg.type,
        speakerId: seg.speakerId,
        ...(seg.variantId?.trim() ? { variantId: seg.variantId.trim() } : {}),
        displayText: seg.displayText,
        ttsText: cleanedTts,
        ...(direction ? { direction } : {}),
        ...(customInstructions ? { customInstructions } : {}),
        pauseAfterMs: seg.pauseAfterMs,
        ...(seg.audioUrl ? { audioUrl: seg.audioUrl } : {}),
        ...(seg.synthesizedSig ? { synthesizedSig: seg.synthesizedSig } : {}),
      };
    });
  }

  private async loadEntryList(filePath: string): Promise<ReadingDictEntry[]> {
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ReadingDictEntry[]) : [];
    } catch {
      return [];
    }
  }

  private async loadAllAuthorDicts(): Promise<Record<string, ReadingDictEntry[]>> {
    const safeDict: Record<string, ReadingDictEntry[]> = Object.create(null);
    try {
      const raw = await fs.readFile(this.getAuthorDictsPath(), "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
          if (Array.isArray(v)) {
            safeDict[k] = v as ReadingDictEntry[];
          }
        }
      }
      return safeDict;
    } catch {
      return safeDict;
    }
  }

  async loadReadingDict(params: {
    scope: ReadingDictScope;
    workKey?: string;
    author?: string;
  }): Promise<ReadingDictEntry[]> {
    if (params.scope === "global") {
      return this.loadEntryList(this.getGlobalDictPath());
    }
    if (params.scope === "work") {
      if (!params.workKey) {
        throw new Error('scope="work" の場合は workKey が必要です。');
      }
      return this.loadEntryList(this.getWorkDictPath(params.workKey));
    }
    const authorName = params.author?.trim();
    if (!authorName) {
      throw new Error('scope="author" の場合は author または workKey が必要です。');
    }
    const allAuthors = await this.loadAllAuthorDicts();
    return Object.hasOwn(allAuthors, authorName) ? allAuthors[authorName] : [];
  }

  async upsertReadingDict(params: {
    scope: ReadingDictScope;
    workKey?: string;
    author?: string;
    entries: Array<{ surface: string; reading: string; note?: string }>;
  }): Promise<ReadingDictEntry[]> {
    const now = new Date().toISOString();
    const current = await this.loadReadingDict(params);
    const bySurface = new Map<string, ReadingDictEntry>(
      current.map((e) => [e.surface, e]),
    );

    for (const item of params.entries) {
      const surface = item.surface.trim();
      const reading = item.reading.trim();
      if (!surface || !reading) continue;
      const existing = bySurface.get(surface);
      bySurface.set(surface, {
        surface,
        reading,
        note: item.note !== undefined ? item.note : existing?.note,
        updatedAt: now,
      });
    }

    const updated = [...bySurface.values()].sort(
      (a, b) => b.surface.length - a.surface.length || a.surface.localeCompare(b.surface, "ja"),
    );

    if (params.scope === "global") {
      await this.writeJsonAtomic(this.getGlobalDictPath(), updated);
    } else if (params.scope === "work") {
      await this.writeJsonAtomic(this.getWorkDictPath(params.workKey!), updated);
    } else {
      const authorName = params.author!.trim();
      const allAuthors = await this.loadAllAuthorDicts();
      allAuthors[authorName] = updated;
      await this.writeJsonAtomic(this.getAuthorDictsPath(), allAuthors);
    }

    this.emitEvent({
      type: "reading_dict_updated",
      scope: params.scope,
      workKey: params.workKey,
      author: params.author?.trim(),
      count: updated.length,
    });
    return updated;
  }

  async deleteReadingDictEntries(params: {
    scope: ReadingDictScope;
    workKey?: string;
    author?: string;
    surfaces: string[];
  }): Promise<{ removedCount: number; entries: ReadingDictEntry[] }> {
    const removeSet = new Set(params.surfaces.map((s) => s.trim()).filter(Boolean));
    const current = await this.loadReadingDict(params);
    const updated = current.filter((e) => !removeSet.has(e.surface));
    const removedCount = current.length - updated.length;

    if (removedCount > 0) {
      if (params.scope === "global") {
        await this.writeJsonAtomic(this.getGlobalDictPath(), updated);
      } else if (params.scope === "work") {
        await this.writeJsonAtomic(this.getWorkDictPath(params.workKey!), updated);
      } else {
        const authorName = params.author!.trim();
        const allAuthors = await this.loadAllAuthorDicts();
        if (updated.length > 0) {
          allAuthors[authorName] = updated;
        } else {
          delete allAuthors[authorName];
        }
        await this.writeJsonAtomic(this.getAuthorDictsPath(), allAuthors);
      }

      this.emitEvent({
        type: "reading_dict_updated",
        scope: params.scope,
        workKey: params.workKey,
        author: params.author?.trim(),
        count: updated.length,
      });
    }

    return { removedCount, entries: updated };
  }

  async loadScopedReadingDicts(params: {
    workKey?: string;
    author?: string;
  }): Promise<{
    author?: string;
    scoped: ScopedReadingDicts;
    merged: ResolvedReadingDictEntry[];
  }> {
    let resolvedAuthor = params.author?.trim() || undefined;
    if (!resolvedAuthor && params.workKey) {
      try {
        const work = await this.loadWork(params.workKey);
        resolvedAuthor = work.author?.trim() || undefined;
      } catch {
        // work.json 未保存時は無視
      }
    }

    const global = await this.loadEntryList(this.getGlobalDictPath());
    const allAuthors = resolvedAuthor ? await this.loadAllAuthorDicts() : null;
    const author =
      resolvedAuthor && allAuthors && Object.hasOwn(allAuthors, resolvedAuthor)
        ? allAuthors[resolvedAuthor]
        : [];
    const work = params.workKey
      ? await this.loadEntryList(this.getWorkDictPath(params.workKey))
      : [];

    const scoped: ScopedReadingDicts = { global, author, work };
    const merged = mergeReadingDicts(scoped);
    return { author: resolvedAuthor, scoped, merged };
  }

  async loadReadingSuggestions(workKey: string): Promise<ReadingDictSuggestion[]> {
    try {
      const raw = await fs.readFile(this.getReadingSuggestionsPath(workKey), "utf-8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ReadingDictSuggestion[]) : [];
    } catch {
      return [];
    }
  }

  async saveReadingSuggestions(
    workKey: string,
    suggestions: ReadingDictSuggestion[],
  ): Promise<void> {
    await this.writeJsonAtomic(this.getReadingSuggestionsPath(workKey), suggestions);
    this.emitEvent({
      type: "reading_suggestions_updated",
      workKey,
      count: suggestions.length,
    });
  }

  async upsertReadingSuggestions(
    workKey: string,
    incoming: Array<{
      surface: string;
      reading: string;
      suggestedScope?: ReadingDictScope;
      note?: string;
      episodeId?: string;
      segmentIds?: number[];
    }>,
  ): Promise<ReadingDictSuggestion[]> {
    const existingDict = await this.loadScopedReadingDicts({ workKey });
    const existingDictMap = new Map(
      existingDict.merged.map((e) => [e.surface, e.reading]),
    );

    const current = await this.loadReadingSuggestions(workKey);
    const bySurface = new Map<string, ReadingDictSuggestion>(
      current.map((s) => [s.surface, s]),
    );
    const now = new Date().toISOString();

    for (const item of incoming) {
      const surface = item.surface.trim();
      const reading = item.reading.trim();
      if (!surface || !reading || surface === reading) continue;
      // 既に永続辞書に同じ読みで登録済みなら候補に出さない
      if (existingDictMap.get(surface) === reading) continue;

      const prev = bySurface.get(surface);
      const mergedIds = [
        ...new Set([...(prev?.segmentIds ?? []), ...(item.segmentIds ?? [])]),
      ].sort((a, b) => a - b);

      bySurface.set(surface, {
        surface,
        reading,
        suggestedScope: item.suggestedScope ?? prev?.suggestedScope ?? "work",
        note: item.note ?? prev?.note,
        episodeId: item.episodeId ?? prev?.episodeId,
        segmentIds: mergedIds,
        createdAt: prev?.createdAt ?? now,
      });
    }

    const updated = [...bySurface.values()].sort(
      (a, b) => b.surface.length - a.surface.length || a.surface.localeCompare(b.surface, "ja"),
    );
    await this.saveReadingSuggestions(workKey, updated);
    return updated;
  }

  async removeReadingSuggestions(
    workKey: string,
    surfaces: string[],
  ): Promise<{ removedCount: number; suggestions: ReadingDictSuggestion[] }> {
    const removeSet = new Set(surfaces.map((s) => s.trim()).filter(Boolean));
    const current = await this.loadReadingSuggestions(workKey);
    const updated = current.filter((s) => !removeSet.has(s.surface));
    const removedCount = current.length - updated.length;
    if (removedCount > 0) {
      await this.saveReadingSuggestions(workKey, updated);
    }
    return { removedCount, suggestions: updated };
  }

  async approveReadingSuggestion(params: {
    workKey: string;
    surface: string;
    scope: ReadingDictScope;
    reading?: string;
    note?: string;
  }): Promise<{
    approved: ReadingDictEntry;
    remainingSuggestions: ReadingDictSuggestion[];
  }> {
    const current = await this.loadReadingSuggestions(params.workKey);
    const target = current.find((s) => s.surface === params.surface.trim());
    const finalReading = (params.reading ?? target?.reading ?? "").trim();
    if (!finalReading) {
      throw new Error(`辞書候補 "${params.surface}" の読みが指定されていません。`);
    }

    let author: string | undefined;
    if (params.scope === "author") {
      const work = await this.loadWork(params.workKey);
      author = work.author?.trim();
      if (!author) {
        throw new Error(`作品 "${params.workKey}" に作者名が設定されていないため author 辞書へ登録できません。`);
      }
    }

    const updatedDict = await this.upsertReadingDict({
      scope: params.scope,
      workKey: params.scope === "work" ? params.workKey : undefined,
      author,
      entries: [
        {
          surface: params.surface.trim(),
          reading: finalReading,
          note: params.note ?? target?.note,
        },
      ],
    });
    const approved = updatedDict.find((e) => e.surface === params.surface.trim())!;

    const { suggestions: remainingSuggestions } = await this.removeReadingSuggestions(
      params.workKey,
      [params.surface],
    );

    return { approved, remainingSuggestions };
  }

  private async walkDirectoryStats(
    rootDir: string,
    onFile: (relPathPosix: string, bytes: number) => void,
  ): Promise<void> {
    const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];
    while (stack.length > 0) {
      const current = stack.pop()!;
      let entries;
      try {
        entries = await fs.readdir(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const abs = path.join(current.abs, entry.name);
        const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          stack.push({ abs, rel });
        } else if (entry.isFile()) {
          try {
            const st = await fs.stat(abs);
            onFile(rel, st.size);
          } catch {
            // 読み取り中に削除・差し替えされた一時ファイル等は無視
          }
        }
      }
    }
  }

  invalidateStorageCache(): void {
    this.storageCache = null;
  }

  async getStorageUsage(options?: { forceRefresh?: boolean }): Promise<StorageUsageSummary> {
    const now = Date.now();
    if (!options?.forceRefresh && this.storageCache && this.storageCache.expiresAt > now) {
      return this.storageCache.data;
    }

    await fs.mkdir(this.dataRoot, { recursive: true });
    const categories = {
      segmentWavs: { bytes: 0, count: 0 },
      exports: { bytes: 0, count: 0 },
      voiceModels: { bytes: 0, count: 0 },
      other: { bytes: 0, count: 0 },
    };
    const uncompressedWav: StorageCategoryStat = { bytes: 0, count: 0 };
    let totalBytes = 0;
    let totalFiles = 0;
    const works: WorkStorageUsage[] = [];

    const topEntries = await fs.readdir(this.dataRoot, { withFileTypes: true });
    for (const entry of topEntries) {
      const abs = path.join(this.dataRoot, entry.name);
      if (entry.isFile()) {
        try {
          const st = await fs.stat(abs);
          categories.other.bytes += st.size;
          categories.other.count += 1;
          totalBytes += st.size;
          totalFiles += 1;
        } catch {
          // ignore
        }
        continue;
      }
      if (!entry.isDirectory()) continue;

      const isInternal = entry.name.startsWith("_") || !SAFE_ID_RE.test(entry.name);
      const workStat: WorkStorageUsage = {
        workKey: entry.name,
        title: entry.name,
        totalBytes: 0,
        totalFiles: 0,
        segmentWavs: { bytes: 0, count: 0 },
        exports: { bytes: 0, count: 0 },
        voiceModels: { bytes: 0, count: 0 },
        other: { bytes: 0, count: 0 },
      };

      let isValidWork = false;
      if (!isInternal) {
        try {
          const work = await this.loadWork(entry.name);
          workStat.title = work.title || entry.name;
          isValidWork = true;
        } catch {
          // work.json が無いフォルダはその他集計に含める
        }
      }

      await this.walkDirectoryStats(abs, (rel, bytes) => {
        totalBytes += bytes;
        totalFiles += 1;
        workStat.totalBytes += bytes;
        workStat.totalFiles += 1;

        let bucket: keyof typeof categories = "other";
        if (isValidWork) {
          if (/^(?:episodes\/[^/]+\/)?exports\//.test(rel)) {
            bucket = "exports";
            if (/\.wav$/i.test(rel)) {
              uncompressedWav.bytes += bytes;
              uncompressedWav.count += 1;
            }
          } else if (/^episodes\/[^/]+\/.+\.(wav|opus|ogg|mp3|flac)$/i.test(rel)) {
            bucket = "segmentWavs";
            if (/\.wav$/i.test(rel)) {
              uncompressedWav.bytes += bytes;
              uncompressedWav.count += 1;
            }
          } else if (/^voices\//.test(rel)) {
            bucket = "voiceModels";
          }
        } else if (entry.name === "_cast_library" && /\.(gguf|opus|wav)$/i.test(rel)) {
          bucket = "voiceModels";
        }
        categories[bucket].bytes += bytes;
        categories[bucket].count += 1;
        workStat[bucket].bytes += bytes;
        workStat[bucket].count += 1;
      });

      if (isValidWork) {
        works.push(workStat);
      }
    }

    works.sort((a, b) => b.totalBytes - a.totalBytes);

    let disk: StorageUsageSummary["disk"] = null;
    try {
      const sfs = await fs.statfs(this.dataRoot);
      const blockSize = Number(sfs.bsize || 0);
      const totalDisk = Number(sfs.blocks || 0) * blockSize;
      const freeDisk = Number(sfs.bavail || sfs.bfree || 0) * blockSize;
      const usedDisk = Math.max(0, totalDisk - freeDisk);
      if (totalDisk > 0) {
        disk = {
          totalBytes: totalDisk,
          freeBytes: freeDisk,
          usedBytes: usedDisk,
          usedPercent: Math.min(100, (usedDisk / totalDisk) * 100),
          dataPercentOfDisk: Math.min(100, (totalBytes / totalDisk) * 100),
        };
      }
    } catch {
      disk = null;
    }

    const summary: StorageUsageSummary = {
      dataRoot: this.dataRoot,
      totalBytes,
      totalFiles,
      categories,
      uncompressedWav,
      disk,
      works,
      computedAt: new Date().toISOString(),
    };
    this.storageCache = {
      data: summary,
      expiresAt: Date.now() + 10_000,
    };
    return summary;
  }

  // ========== キャストライブラリ（作品横断で再利用したいキャストの明示登録） ==========

  async loadCastLibrary(): Promise<CastLibraryEntry[]> {
    try {
      const raw = await fs.readFile(this.getCastLibraryRegistryPath(), "utf-8");
      const parsed = JSON.parse(raw) as CastLibraryEntry[];
      return Array.isArray(parsed) ? parsed.map(normalizeCastLibraryEntry) : [];
    } catch {
      return [];
    }
  }

  async getCastLibraryEntry(castId: string): Promise<CastLibraryEntry | null> {
    assertSafeId("castId", castId);
    const list = await this.loadCastLibrary();
    return list.find((c) => c.id === castId) ?? null;
  }

  async saveCastLibrary(
    entries: CastLibraryEntry[],
    castId?: string,
  ): Promise<CastLibraryEntry[]> {
    const normalized = entries.map(normalizeCastLibraryEntry);
    await this.writeJsonAtomic(this.getCastLibraryRegistryPath(), normalized);
    this.invalidateStorageCache();
    this.emitEvent({
      type: "cast_library_updated",
      castId,
      count: normalized.length,
    });
    return normalized;
  }

  async upsertCastLibraryEntry(entry: CastLibraryEntry): Promise<CastLibraryEntry[]> {
    assertSafeId("castId", entry.id);
    const list = await this.loadCastLibrary();
    const clean = normalizeCastLibraryEntry(entry);
    const idx = list.findIndex((c) => c.id === clean.id);
    if (idx >= 0) {
      list[idx] = clean;
    } else {
      list.push(clean);
    }
    return this.saveCastLibrary(list, clean.id);
  }

  async updateCastLibraryMetadata(
    castId: string,
    patch: {
      name?: string;
      tags?: string[];
      description?: string;
      defaultInstructions?: string;
    },
  ): Promise<CastLibraryEntry> {
    assertSafeId("castId", castId);
    const list = await this.loadCastLibrary();
    const idx = list.findIndex((c) => c.id === castId);
    if (idx < 0) {
      throw new Error(`キャストライブラリ "${castId}" が見つかりません。`);
    }
    const current = list[idx];
    const updated = normalizeCastLibraryEntry({
      ...current,
      name: patch.name?.trim() || current.name,
      tags: patch.tags !== undefined ? patch.tags : current.tags,
      description:
        patch.description !== undefined ? patch.description : current.description,
      defaultInstructions:
        patch.defaultInstructions?.trim() || current.defaultInstructions,
      updatedAt: new Date().toISOString(),
    });
    list[idx] = updated;
    await this.saveCastLibrary(list, updated.id);
    return updated;
  }

  async listCastLibraryUsage(): Promise<Record<string, CastLibraryUsageItem[]>> {
    const works = await this.listWorks();
    const usage: Record<string, CastLibraryUsageItem[]> = Object.create(null);
    const addUsage = (castId: string, item: CastLibraryUsageItem) => {
      if (castId === "__proto__" || castId === "constructor" || castId === "prototype") return;
      if (!Object.hasOwn(usage, castId)) usage[castId] = [];
      usage[castId].push(item);
    };

    for (const w of works) {
      const speakers = await this.loadSpeakers(w.workKey);
      for (const sp of speakers) {
        if (sp.libraryCastId) {
          addUsage(sp.libraryCastId, {
            workKey: w.workKey,
            workTitle: w.title,
            speakerId: sp.id,
            speakerName: sp.name,
            mode: sp.libraryLinkMode ?? "copy",
          });
        }
        for (const v of sp.variants ?? []) {
          if (v.libraryCastId) {
            addUsage(v.libraryCastId, {
              workKey: w.workKey,
              workTitle: w.title,
              speakerId: sp.id,
              speakerName: sp.name,
              variantId: v.id,
              variantLabel: v.label,
              mode: v.libraryLinkMode ?? "copy",
            });
          }
        }
      }
    }

    return usage;
  }

  private async copySampleIntoCastLibrary(
    sourceSamplePath: string | null,
    castId: string,
  ): Promise<string> {
    const libDir = this.getCastLibraryDir();
    await fs.mkdir(libDir, { recursive: true });
    const opusPath = path.join(libDir, `${castId}_sample.opus`);
    const wavPath = path.join(libDir, `${castId}_sample.wav`);

    if (!sourceSamplePath) {
      return `/media/_cast_library/${castId}_sample.opus`;
    }

    try {
      await fs.access(sourceSamplePath);
    } catch {
      return `/media/_cast_library/${castId}_sample.opus`;
    }

    if (/\.opus$/i.test(sourceSamplePath)) {
      if (path.resolve(sourceSamplePath) !== path.resolve(opusPath)) {
        await fs.copyFile(sourceSamplePath, opusPath);
      }
      await fs.rm(wavPath, { force: true }).catch(() => {});
      return `/media/_cast_library/${castId}_sample.opus`;
    }

    // WAV ソースの場合は Opus 圧縮して保存（GStreamer不在時は WAV にフォールバック）
    const tmpWav = path.join(libDir, `${castId}_sample.${process.pid}.${Date.now()}.tmp.wav`);
    await fs.copyFile(sourceSamplePath, tmpWav);
    const ext = await finalizeSegmentAudioAsOpus({ wavPath: tmpWav, opusPath });
    if (ext === "opus") {
      await fs.rm(wavPath, { force: true }).catch(() => {});
      return `/media/_cast_library/${castId}_sample.opus`;
    }
    await fs.rename(tmpWav, wavPath);
    await fs.rm(opusPath, { force: true }).catch(() => {});
    return `/media/_cast_library/${castId}_sample.wav`;
  }

  /**
   * 既存作品の話者（または発展形バリアント）をキャストライブラリへ明示的に保存する。
   */
  async saveSpeakerToCastLibrary(params: {
    workKey: string;
    speakerId: string;
    variantId?: string;
    castId?: string;
    name?: string;
    tags?: string[];
    description?: string;
    overwrite?: boolean;
  }): Promise<CastLibraryEntry> {
    const work = await this.loadWork(params.workKey);
    const speakers = await this.loadSpeakers(params.workKey);
    const sp = speakers.find((s) => s.id === params.speakerId);
    if (!sp) {
      throw new Error(`話者 "${params.speakerId}" が見つかりません。`);
    }

    let sourceVoiceFile = sp.voiceFile;
    let sourceSampleUrl = sp.sampleAudioUrl;
    let voiceCaption = sp.voiceCaption;
    let defaultInstructions = sp.defaultInstructions;
    let seed = sp.voiceSeed;
    let sampleText = sp.sampleText;
    let defaultName = sp.name;
    let defaultDesc = sp.attributes;
    let variantLabel: string | undefined;

    if (params.variantId) {
      const variant = (sp.variants ?? []).find((v) => v.id === params.variantId);
      if (!variant) {
        throw new Error(`バリアント "${params.variantId}" が見つかりません。`);
      }
      if (variant.kind !== "evolution" || !variant.voiceFile) {
        throw new Error(
          `バリアント "${variant.label}" は専用声モデルを持たないため保存できません。基本形の話者から保存してください。`,
        );
      }
      sourceVoiceFile = variant.voiceFile;
      sourceSampleUrl = variant.sampleAudioUrl || sp.sampleAudioUrl;
      voiceCaption = variant.voiceCaption || sp.voiceCaption;
      defaultInstructions = variant.defaultInstructions || sp.defaultInstructions;
      seed = variant.voiceSeed ?? sp.voiceSeed;
      sampleText = variant.sampleText ?? sp.sampleText;
      defaultName = `${sp.name}（${variant.label}）`;
      defaultDesc = variant.attributes || sp.attributes;
      variantLabel = variant.label;
    }

    const resolvedSourceVoice = path.resolve(sourceVoiceFile);
    const dataRootWithSep = `${path.resolve(this.dataRoot)}${path.sep}`;
    if (!resolvedSourceVoice.startsWith(dataRootWithSep)) {
      throw new Error("声モデルファイルのパスがデータディレクトリ外を指しています。");
    }
    try {
      await fs.access(resolvedSourceVoice);
    } catch {
      throw new Error(`声モデルファイルが見つかりません: ${path.basename(sourceVoiceFile)}`);
    }

    const existingList = await this.loadCastLibrary();
    const existingIds = new Set(existingList.map((e) => e.id));

    let castId = params.castId?.trim() || "";
    if (castId) {
      assertSafeId("castId", castId);
      if (existingIds.has(castId) && !params.overwrite) {
        throw new Error(
          `キャストライブラリID "${castId}" は既に存在します。別IDを指定するか overwrite を有効にしてください。`,
        );
      }
    } else {
      const baseSlug = (params.variantId ? `${sp.id}_${params.variantId}` : sp.id)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "cast";
      castId = baseSlug;
      let suffix = 2;
      while (existingIds.has(castId)) {
        castId = `${baseSlug}_${suffix++}`;
      }
    }

    const libDir = this.getCastLibraryDir();
    await fs.mkdir(libDir, { recursive: true });
    const destVoicePath = this.getCastLibraryVoicePath(castId);
    if (path.resolve(sourceVoiceFile) !== path.resolve(destVoicePath)) {
      await fs.copyFile(sourceVoiceFile, destVoicePath);
    }

    const sourceSamplePath = this.resolveMediaUrlToPath(sourceSampleUrl);
    const sampleAudioUrl = await this.copySampleIntoCastLibrary(sourceSamplePath, castId);

    const prev = existingList.find((e) => e.id === castId);
    const now = new Date().toISOString();
    const entry = normalizeCastLibraryEntry({
      id: castId,
      name: params.name?.trim() || prev?.name || defaultName,
      tags: params.tags !== undefined ? params.tags : prev?.tags,
      description:
        params.description !== undefined
          ? params.description
          : prev?.description ?? defaultDesc,
      voiceCaption,
      defaultInstructions,
      seed,
      sampleText,
      voiceFile: destVoicePath,
      sampleAudioUrl,
      source: {
        workKey: work.workKey,
        workTitle: work.title,
        speakerId: sp.id,
        speakerName: sp.name,
        ...(params.variantId ? { variantId: params.variantId, variantLabel } : {}),
      },
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    });

    await this.upsertCastLibraryEntry(entry);
    return entry;
  }

  /**
   * キャストライブラリエントリを安全に削除する。
   * リンク参照中の作品話者・バリアントがあれば作品側 voices/ へ自動コピーして独立化してから削除する。
   */
  async deleteCastLibraryEntry(castId: string): Promise<{
    deleted: boolean;
    detachedCount: number;
    detachedTargets: Array<{ workKey: string; speakerId: string; variantId?: string }>;
  }> {
    assertSafeId("castId", castId);
    const list = await this.loadCastLibrary();
    const target = list.find((e) => e.id === castId);
    if (!target) {
      return { deleted: false, detachedCount: 0, detachedTargets: [] };
    }

    const targetVoiceAbs = path.resolve(target.voiceFile);
    const targetSamplePath = this.resolveMediaUrlToPath(target.sampleAudioUrl);
    const detachedTargets: Array<{ workKey: string; speakerId: string; variantId?: string }> = [];

    const works = await this.listWorks();
    for (const w of works) {
      const speakers = await this.loadSpeakers(w.workKey);
      let workChanged = false;
      const workVoiceDir = this.getVoiceDir(w.workKey);

      for (let i = 0; i < speakers.length; i++) {
        const sp = speakers[i];
        const isSpLinked =
          (sp.libraryCastId === castId && sp.libraryLinkMode === "link") ||
          path.resolve(sp.voiceFile) === targetVoiceAbs;

        if (isSpLinked) {
          await fs.mkdir(workVoiceDir, { recursive: true });
          const localVoicePath = path.join(workVoiceDir, `${sp.id}.voice.gguf`);
          try {
            await fs.copyFile(target.voiceFile, localVoicePath);
          } catch {
            // ライブラリ側ファイル欠損時はスキップ
          }
          let localSampleUrl = sp.sampleAudioUrl;
          if (targetSamplePath) {
            const ext = path.extname(targetSamplePath) || ".opus";
            const localSamplePath = path.join(workVoiceDir, `${sp.id}_sample${ext}`);
            try {
              await fs.copyFile(targetSamplePath, localSamplePath);
              localSampleUrl = `/media/${w.workKey}/voices/${sp.id}_sample${ext}`;
            } catch {
              // ignore
            }
          }
          speakers[i] = normalizeSpeakerProfile({
            ...sp,
            voiceFile: localVoicePath,
            sampleAudioUrl: localSampleUrl,
            libraryCastId: undefined,
            libraryLinkMode: undefined,
            updatedAt: new Date().toISOString(),
          });
          detachedTargets.push({ workKey: w.workKey, speakerId: sp.id });
          workChanged = true;
        } else if (sp.libraryCastId === castId) {
          // コピー参照だった出典IDも整理（ローカル音声はそのまま維持）
          speakers[i] = normalizeSpeakerProfile({
            ...sp,
            libraryCastId: undefined,
            libraryLinkMode: undefined,
          });
          workChanged = true;
        }

        const latestSp = speakers[i];
        if (latestSp.variants && latestSp.variants.length > 0) {
          let variantsChanged = false;
          const nextVariants = [...latestSp.variants];
          for (let vi = 0; vi < nextVariants.length; vi++) {
            const v = nextVariants[vi];
            const isVarLinked =
              (v.libraryCastId === castId && v.libraryLinkMode === "link") ||
              (v.voiceFile && path.resolve(v.voiceFile) === targetVoiceAbs);
            if (isVarLinked) {
              await fs.mkdir(workVoiceDir, { recursive: true });
              const fileBase = `${latestSp.id}__${v.id}`;
              const localVoicePath = path.join(workVoiceDir, `${fileBase}.voice.gguf`);
              try {
                await fs.copyFile(target.voiceFile, localVoicePath);
              } catch {
                // ignore
              }
              let localSampleUrl = v.sampleAudioUrl;
              if (targetSamplePath) {
                const ext = path.extname(targetSamplePath) || ".opus";
                const localSamplePath = path.join(workVoiceDir, `${fileBase}_sample${ext}`);
                try {
                  await fs.copyFile(targetSamplePath, localSamplePath);
                  localSampleUrl = `/media/${w.workKey}/voices/${fileBase}_sample${ext}`;
                } catch {
                  // ignore
                }
              }
              nextVariants[vi] = normalizeSpeakerVariant({
                ...v,
                voiceFile: localVoicePath,
                sampleAudioUrl: localSampleUrl,
                libraryCastId: undefined,
                libraryLinkMode: undefined,
                updatedAt: new Date().toISOString(),
              });
              detachedTargets.push({
                workKey: w.workKey,
                speakerId: latestSp.id,
                variantId: v.id,
              });
              variantsChanged = true;
            } else if (v.libraryCastId === castId) {
              nextVariants[vi] = normalizeSpeakerVariant({
                ...v,
                libraryCastId: undefined,
                libraryLinkMode: undefined,
              });
              variantsChanged = true;
            }
          }
          if (variantsChanged) {
            speakers[i] = normalizeSpeakerProfile({
              ...latestSp,
              variants: nextVariants,
              updatedAt: new Date().toISOString(),
            });
            workChanged = true;
          }
        }
      }

      if (workChanged) {
        await this.saveSpeakers(w.workKey, speakers);
      }
    }

    const nextList = list.filter((e) => e.id !== castId);
    await this.saveCastLibrary(nextList, castId);

    // ライブラリ側ファイルを削除
    const libDir = this.getCastLibraryDir();
    for (const f of [
      target.voiceFile,
      path.join(libDir, `${castId}.voice.gguf`),
      path.join(libDir, `${castId}_sample.opus`),
      path.join(libDir, `${castId}_sample.wav`),
    ]) {
      if (f && path.resolve(f).startsWith(`${path.resolve(libDir)}${path.sep}`)) {
        await fs.unlink(f).catch(() => {});
      }
    }

    return {
      deleted: true,
      detachedCount: detachedTargets.length,
      detachedTargets,
    };
  }

  /**
   * キャストライブラリを単一 JSON バンドル (.cast.json) としてエクスポートする。
   */
  async exportCastLibraryBundle(castIds?: string[]): Promise<CastLibraryBundleV1> {
    const all = await this.loadCastLibrary();
    const targets =
      castIds && castIds.length > 0
        ? all.filter((e) => castIds.includes(e.id))
        : all;

    if (castIds && castIds.length > 0 && targets.length === 0) {
      throw new Error(`指定されたキャストIDが見つかりません: ${castIds.join(", ")}`);
    }

    const items: CastLibraryBundleItem[] = [];
    for (const entry of targets) {
      const ggufBuf = await fs.readFile(entry.voiceFile);
      let sampleAudioBase64: string | undefined;
      let sampleAudioExt: "opus" | "wav" | undefined;
      const samplePath = this.resolveMediaUrlToPath(entry.sampleAudioUrl);
      if (samplePath) {
        try {
          const sampleBuf = await fs.readFile(samplePath);
          sampleAudioBase64 = sampleBuf.toString("base64");
          sampleAudioExt = /\.wav$/i.test(samplePath) ? "wav" : "opus";
        } catch {
          // サンプル音声欠損時は省略可
        }
      }

      items.push({
        id: entry.id,
        name: entry.name,
        ...(entry.tags ? { tags: entry.tags } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.parentCastId ? { parentCastId: entry.parentCastId } : {}),
        ...(entry.actingInstructions ? { actingInstructions: entry.actingInstructions } : {}),
        voiceCaption: entry.voiceCaption,
        defaultInstructions: entry.defaultInstructions,
        ...(entry.seed !== undefined ? { seed: entry.seed } : {}),
        ...(entry.sampleText ? { sampleText: entry.sampleText } : {}),
        ...(entry.source ? { source: entry.source } : {}),
        voiceGgufBase64: ggufBuf.toString("base64"),
        ...(sampleAudioBase64 ? { sampleAudioBase64, sampleAudioExt } : {}),
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      });
    }

    return {
      format: "novel-tts-cast-library-v1",
      exportedAt: new Date().toISOString(),
      entries: items,
    };
  }

  /**
   * 単一 JSON バンドル (.cast.json) からキャストライブラリへインポートする。
   */
  async importCastLibraryBundle(
    raw: unknown,
    options?: { conflictMode?: "rename" | "overwrite" | "skip" },
  ): Promise<{
    imported: CastLibraryEntry[];
    overwritten: CastLibraryEntry[];
    skipped: string[];
  }> {
    const conflictMode = options?.conflictMode ?? "rename";
    if (!raw || typeof raw !== "object") {
      throw new Error("不正なバンドル形式です（JSONオブジェクトではありません）。");
    }
    const obj = raw as Record<string, unknown>;
    if (obj.format !== "novel-tts-cast-library-v1" || !Array.isArray(obj.entries)) {
      throw new Error(
        `未対応のバンドル形式です（format="novel-tts-cast-library-v1" が必要です）。`,
      );
    }
    if (obj.entries.length > MAX_CAST_IMPORT_ENTRIES) {
      throw new Error(
        `インポート件数が上限（${MAX_CAST_IMPORT_ENTRIES}件）を超えています。`,
      );
    }

    const libDir = this.getCastLibraryDir();
    await fs.mkdir(libDir, { recursive: true });

    const currentList = await this.loadCastLibrary();
    const byId = new Map(currentList.map((e) => [e.id, e]));
    const imported: CastLibraryEntry[] = [];
    const overwritten: CastLibraryEntry[] = [];
    const skipped: string[] = [];

    for (const rawItem of obj.entries) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Partial<CastLibraryBundleItem>;
      const name = String(item.name ?? "").trim();
      const voiceCaption = String(item.voiceCaption ?? "").trim();
      const defaultInstructions = String(
        item.defaultInstructions ?? "自然な抑揚と明瞭な発音で落ち着いて話す。",
      ).trim();
      const ggufB64 = String(item.voiceGgufBase64 ?? "").trim();
      if (!name || !voiceCaption || !ggufB64) {
        throw new Error(
          `インポート項目に必須フィールド（name / voiceCaption / voiceGgufBase64）が不足しています。`,
        );
      }

      const rawId = String(item.id ?? "")
        .trim()
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "cast";
      let targetId = rawId;
      let isOverwrite = false;

      if (byId.has(targetId)) {
        if (conflictMode === "skip") {
          skipped.push(targetId);
          continue;
        }
        if (conflictMode === "overwrite") {
          isOverwrite = true;
        } else {
          let suffix = 2;
          while (byId.has(`${rawId}_${suffix}`)) suffix++;
          targetId = `${rawId}_${suffix}`;
        }
      }

      const ggufBuf = Buffer.from(ggufB64, "base64");
      if (ggufBuf.length < 16 || ggufBuf.subarray(0, 4).toString("ascii") !== "GGUF") {
        throw new Error(`キャスト "${targetId}" の .voice.gguf データが不正です（GGUFヘッダ不一致）。`);
      }
      if (ggufBuf.length > MAX_CAST_IMPORT_GGUF_BYTES) {
        throw new Error(
          `キャスト "${targetId}" の .voice.gguf サイズが上限（${Math.round(MAX_CAST_IMPORT_GGUF_BYTES / (1024 * 1024))}MB）を超えています。`,
        );
      }

      const voiceFile = this.getCastLibraryVoicePath(targetId);
      const tmpGguf = `${voiceFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        await fs.writeFile(tmpGguf, ggufBuf);
        await fs.rename(tmpGguf, voiceFile);
      } catch (err) {
        await fs.rm(tmpGguf, { force: true }).catch(() => {});
        throw err;
      }

      let sampleAudioUrl = `/media/_cast_library/${targetId}_sample.opus`;
      if (item.sampleAudioBase64) {
        const ext: "opus" | "wav" = item.sampleAudioExt === "wav" ? "wav" : "opus";
        const sampleBuf = Buffer.from(String(item.sampleAudioBase64), "base64");
        if (sampleBuf.length > MAX_CAST_IMPORT_SAMPLE_BYTES) {
          throw new Error(
            `キャスト "${targetId}" のサンプル音声サイズが上限（${Math.round(MAX_CAST_IMPORT_SAMPLE_BYTES / (1024 * 1024))}MB）を超えています。`,
          );
        }
        if (sampleBuf.length > 0) {
          const samplePath = path.join(libDir, `${targetId}_sample.${ext}`);
          const tmpSample = `${samplePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
          try {
            await fs.writeFile(tmpSample, sampleBuf);
            await fs.rename(tmpSample, samplePath);
          } catch (err) {
            await fs.rm(tmpSample, { force: true }).catch(() => {});
            throw err;
          }
          const otherExt = ext === "opus" ? "wav" : "opus";
          await fs.rm(path.join(libDir, `${targetId}_sample.${otherExt}`), { force: true }).catch(() => {});
          sampleAudioUrl = `/media/_cast_library/${targetId}_sample.${ext}`;
        }
      }

      const now = new Date().toISOString();
      const prev = byId.get(targetId);
      const entry = normalizeCastLibraryEntry({
        id: targetId,
        name,
        tags: Array.isArray(item.tags) ? item.tags.map(String) : undefined,
        description: item.description ? String(item.description) : undefined,
        parentCastId: item.parentCastId ? String(item.parentCastId) : undefined,
        actingInstructions: item.actingInstructions
          ? String(item.actingInstructions)
          : undefined,
        voiceCaption,
        defaultInstructions,
        seed: typeof item.seed === "number" ? item.seed : undefined,
        sampleText: item.sampleText ? String(item.sampleText) : undefined,
        voiceFile,
        sampleAudioUrl,
        source: item.source,
        createdAt: isOverwrite ? prev?.createdAt ?? item.createdAt ?? now : now,
        updatedAt: now,
      });

      byId.set(targetId, entry);
      if (isOverwrite) {
        overwritten.push(entry);
      } else {
        imported.push(entry);
      }
    }

    await this.saveCastLibrary([...byId.values()]);
    return { imported, overwritten, skipped };
  }
}
