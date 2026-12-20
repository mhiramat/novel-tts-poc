import type { NovelSourcePlugin } from "./base.js";
import type { NormalizedWork } from "../types.js";

/**
 * カクヨム対応プラグインの実装テンプレート。
 * 必要に応じて fetchWork 内を実装し、src/index.ts の PluginRegistry に register() してください。
 * 個人検証で利用する際は、リクエスト間隔を十分に空け、対象サイトの利用規約を遵守してください。
 */
export class KakuyomuPluginExample implements NovelSourcePlugin {
  readonly id = "kakuyomu";
  readonly name = "カクヨム (拡張テンプレート)";
  readonly description = "カクヨムの作品・エピソードURLを扱うためのプラグイン雛形";

  canHandle(input: string): boolean {
    return /^https?:\/\/kakuyomu\.jp\/works\//i.test(input);
  }

  async fetchWork(_url: string): Promise<NormalizedWork> {
    throw new Error(
      "KakuyomuPluginExample は雛形です。HTMLパース処理と待機制御を実装してから有効化してください。",
    );
  }
}
