import fs from "node:fs/promises";
import path from "node:path";
import type {
  NormalizedWork,
  PlayerEvent,
  ReadingDictEntry,
  ReadingDictScope,
  ResolvedReadingDictEntry,
  ScriptSegment,
  SpeakerProfile,
} from "./types.js";
import { mergeReadingDicts, type ScopedReadingDicts } from "./reading_dict.js";

type EventListener = (event: PlayerEvent) => void;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

function assertSafeId(label: string, value: string): void {
  if (!SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

export class WorkStore {
  public readonly dataRoot: string;
  private listeners = new Set<EventListener>();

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
      return JSON.parse(raw) as SpeakerProfile[];
    } catch {
      return [];
    }
  }

  async upsertSpeaker(workKey: string, speaker: SpeakerProfile): Promise<SpeakerProfile[]> {
    const list = await this.loadSpeakers(workKey);
    const idx = list.findIndex((s) => s.id === speaker.id);
    if (idx >= 0) {
      list[idx] = speaker;
    } else {
      list.push(speaker);
    }
    const filePath = path.join(this.getWorkDir(workKey), "characters.json");
    await this.writeJsonAtomic(filePath, list);
    this.emitEvent({ type: "speaker_updated", workKey, speakerId: speaker.id });
    return list;
  }

  async saveScript(
    workKey: string,
    episodeId: string,
    segments: ScriptSegment[],
    emit = true,
  ): Promise<void> {
    const filePath = path.join(this.getEpisodeDir(workKey, episodeId), "script.json");
    await this.writeJsonAtomic(filePath, segments);
    if (emit) {
      this.emitEvent({
        type: "script_updated",
        workKey,
        episodeId,
        count: segments.length,
      });
    }
  }

  async loadScript(workKey: string, episodeId: string): Promise<ScriptSegment[]> {
    const filePath = path.join(this.getEpisodeDir(workKey, episodeId), "script.json");
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw) as ScriptSegment[];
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
}
