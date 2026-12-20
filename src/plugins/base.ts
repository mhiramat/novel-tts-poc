import type { NormalizedWork } from "../types.js";

export interface NovelSourcePlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  canHandle(input: string): boolean;
  fetchWork(input: string): Promise<NormalizedWork>;
}

export class PluginRegistry {
  private plugins = new Map<string, NovelSourcePlugin>();
  private defaultId: string;

  constructor(defaultPlugin: NovelSourcePlugin) {
    this.defaultId = defaultPlugin.id;
    this.register(defaultPlugin);
  }

  register(plugin: NovelSourcePlugin): void {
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

  resolve(input: string, explicitSourceId?: string): NovelSourcePlugin {
    if (explicitSourceId) {
      const found = this.plugins.get(explicitSourceId);
      if (!found) {
        throw new Error(
          `Unknown plugin "${explicitSourceId}". Available: ${[...this.plugins.keys()].join(", ")}`,
        );
      }
      return found;
    }

    for (const plugin of this.plugins.values()) {
      if (plugin.canHandle(input)) {
        return plugin;
      }
    }

    const fallback = this.plugins.get(this.defaultId);
    if (!fallback) {
      throw new Error("No default plugin registered");
    }
    return fallback;
  }
}
