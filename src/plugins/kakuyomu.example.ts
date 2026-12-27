import type { NovelSourcePlugin } from "./base.js";
import type { NormalizedWork } from "../types.js";

/**
 * 新規小説サイト対応プラグインの実装テンプレート。
 * 必要に応じて fetchWork 内を実装し、src/index.ts の PluginRegistry に register() してください。
 * （※カクヨム本番プラグインは src/plugins/kakuyomu.ts に実装済みです）
 * 個人検証で利用する際は、リクエスト間隔を十分に空け、対象サイトの利用規約を遵守してください。
 */
export class ExampleSitePlugin implements NovelSourcePlugin {
  readonly id = "example_site";
  readonly name = "カスタム小説サイト (拡張テンプレート)";
  readonly description = "新規小説サイトの作品・エピソードURLを扱うためのプラグイン雛形";

  canHandle(input: string): boolean {
    return /^https?:\/\/example\.com\/works\/\d+/i.test(input.trim());
  }

  async fetchWork(_url: string): Promise<NormalizedWork> {
    throw new Error(
      "ExampleSitePlugin は雛形です。HTMLパース処理と待機制御を実装してから有効化してください。",
    );
  }
}
