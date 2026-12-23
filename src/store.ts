import fs from "node:fs/promises";
import path from "node:path";
import type {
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
import { normalizeSpeechDirection } from "./direction/presets.js";
import { mergeReadingDicts, type ScopedReadingDicts } from "./reading_dict.js";
import { cleanUnsupportedTagsFromTtsText } from "./tts/irodori_tags.js";

type EventListener = (event: PlayerEvent) => void;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

function assertSafeId(label: string, value: string): void {
  if (!SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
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

function normalizeSpeakerVariant(v: SpeakerVariant): SpeakerVariant {
  const aliases = normalizeAliases(v.aliases, v.label);
  const defaultDirection = normalizeSpeechDirection(v.defaultDirection);
  return {
    ...v,
    id: v.id.trim(),
    label: v.label.trim(),
    attributes: v.attributes.trim(),
    ...(aliases ? { aliases } : { aliases: undefined }),
    ...(defaultDirection ? { defaultDirection } : { defaultDirection: undefined }),
    voiceCaption: v.voiceCaption?.trim() || undefined,
  };
}

function normalizeSpeakerProfile(sp: SpeakerProfile): SpeakerProfile {
  const name = sp.name.trim();
  const aliases = normalizeAliases(sp.aliases, name);
  const rawAliasOf = sp.aliasOf?.trim();
  const aliasOf = rawAliasOf && rawAliasOf !== sp.id ? rawAliasOf : undefined;
  const variants = Array.isArray(sp.variants) && sp.variants.length > 0
    ? sp.variants.map(normalizeSpeakerVariant)
    : undefined;
  return {
    ...sp,
    name,
    aliases,
    ...(aliasOf ? { aliasOf } : { aliasOf: undefined }),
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
    assertSafeId("workKey", workKey);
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
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    await fs.rename(tmpPath, filePath);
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
    const nextVariants = (current.variants ?? []).filter((v) => v.id !== variantId);
    const updated = normalizeSpeakerProfile({
      ...current,
      variants: nextVariants.length > 0 ? nextVariants : undefined,
      updatedAt: new Date().toISOString(),
    });
    list[idx] = updated;
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    await this.writeJsonAtomic(filePath, list);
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
    for (const sv of source.variants ?? []) {
      let vid = sv.id;
      let suffix = 2;
      while (usedVariantIds.has(vid)) {
        vid = `${sv.id}_${suffix++}`;
      }
      usedVariantIds.add(vid);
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
                  ? { ...s, speakerId: params.targetSpeakerId }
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

    // 声ファイル・サンプルWAVを削除（失敗しても処理は継続）
    const voiceDir = this.getVoiceDir(params.workKey);
    const filesToDelete = new Set<string>([
      target.voiceFile,
      path.join(voiceDir, `${target.id}_sample.wav`),
      path.join(voiceDir, `${target.id}.voice.gguf`),
    ]);
    for (const v of target.variants ?? []) {
      if (v.voiceFile) filesToDelete.add(v.voiceFile);
      filesToDelete.add(path.join(voiceDir, `${target.id}__${v.id}_sample.wav`));
      filesToDelete.add(path.join(voiceDir, `${target.id}__${v.id}.voice.gguf`));
    }
    for (const f of filesToDelete) {
      if (f) {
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
    try {
      const raw = await fs.readFile(this.getAuthorDictsPath(), "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, ReadingDictEntry[]>;
      }
      return {};
    } catch {
      return {};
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
    return allAuthors[authorName] ?? [];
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
    const author = resolvedAuthor
      ? ((await this.loadAllAuthorDicts())[resolvedAuthor] ?? [])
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
          if (/^episodes\/[^/]+\/exports\//.test(rel)) {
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
}
