import type { EpisodeChunk, NormalizedWork } from "../types.js";

export interface FetchMoreEpisodesParams {
  work: NormalizedWork;
  /** 取得する最大話数（未指定または 0 以下の場合は未取得の全話を対象） */
  count?: number;
  signal?: AbortSignal;
  onProgress?: (info: {
    completed: number;
    total: number;
    addedCount: number;
    episodeTitle?: string;
    message: string;
  }) => void;
}

export interface FetchMoreEpisodesResult {
  updatedWork: NormalizedWork;
  addedEpisodes: EpisodeChunk[];
  totalRemoteEpisodes: number;
  remainingEpisodes: number;
  cancelled: boolean;
}

export interface NovelSourcePlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  canHandle(input: string): boolean;
  fetchWork(input: string): Promise<NormalizedWork>;
  canFetchMore?(work: NormalizedWork): boolean;
  fetchMoreEpisodes?(params: FetchMoreEpisodesParams): Promise<FetchMoreEpisodesResult>;
}

export class PluginRegistry {
  private plugins = new Map<string, NovelSourcePlugin>();
  private defaultId: string;

  constructor(defaultPlugin: NovelSourcePlugin) {
    this.defaultId = defaultPlugin.id;
    this.register(defaultPlugin);
  }

  register(plugin: NovelSourcePlugin): void {
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already registered`);
    }
    this.plugins.set(plugin.id, plugin);
  }

  list(): Array<{
    id: string;
    name: string;
    description: string;
    isDefault: boolean;
  }> {
    return [...this.plugins.values()].map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      isDefault: p.id === this.defaultId,
    }));
  }

  get(sourceId: string): NovelSourcePlugin | undefined {
    return this.plugins.get(sourceId);
  }

  resolve(input: string, explicitSourceId?: string): NovelSourcePlugin {
    const trimmed = input.trim();
    if (explicitSourceId) {
      const found = this.plugins.get(explicitSourceId);
      if (!found) {
        throw new Error(
          `Unknown plugin "${explicitSourceId}". Available: ${[...this.plugins.keys()].join(", ")}`,
        );
      }
      if (!found.canHandle(trimmed)) {
        throw new Error(
          `Plugin "${explicitSourceId}" cannot handle input: ${trimmed}`,
        );
      }
      return found;
    }

    for (const plugin of this.plugins.values()) {
      if (plugin.canHandle(trimmed)) {
        return plugin;
      }
    }

    throw new Error(
      `対応する小説ソースプラグインが見つかりません: ${trimmed}（対応: 青空文庫・カクヨム・小説家になろう URL、または .md/.txt/.pdf ファイル）`,
    );
  }
}
