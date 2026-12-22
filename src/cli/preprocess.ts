import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { LocalLlmClient } from "../llm/client.js";
import { AozoraPlugin } from "../plugins/aozora.js";
import { KakuyomuPlugin } from "../plugins/kakuyomu.js";
import { NarouPlugin } from "../plugins/narou.js";
import { NarouPdfPlugin } from "../plugins/narou_pdf.js";
import { PluginRegistry } from "../plugins/base.js";
import { LocalFilePlugin } from "../plugins/local_file.js";
import { NovelPreprocessPipeline } from "../preprocess/pipeline.js";
import { WorkStore } from "../store.js";
import { IrodoriClient } from "../tts/irodori.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, "../..");

function printHelp(): void {
  console.log(`使い方:
  npm run preprocess -- [オプション] [小説URL または ローカルファイルパス(.txt/.md/.pdf)]

例:
  npm run preprocess -- "https://www.aozora.gr.jp/cards/000035/files/1567_14913.html"
  npm run preprocess -- "/path/to/N1459NE.pdf"
  npm run preprocess -- --work aozora_1567_14913 --ep ep_001 --step script --script-model qwen3:4b
  npm run preprocess -- --work aozora_1567_14913 --ep ep_001 --step synthesize --all

オプション:
  --work <workKey>          既存作品キーを指定
  --ep <episodeId>          対象エピソードID（既定: ep_001）
  --step <mode>             実行段階: prepare | cast | script | synthesize（既定: prepare）
  --annotation-mode <mode>  台本注釈モード: speaker_only（既定・Irodori任せ） | expressive（要所演出）
  --speaker-only            --annotation-mode speaker_only の短縮指定
  --limit <N>               最初に合成するセグメント数（既定: 5）
  --all                     全セグメントを音声合成する
  --overwrite               既存WAVも上書き再合成する
  --model <name>            共通ローカルLLMモデル名（例: qwen3:8b）
  --cast-model <name>       キャスト設計用モデル名
  --script-model <name>     台本注釈用モデル名
  --chunk-size <N>          台本演出注釈の1チャンクあたりのセグメント数（既定: 20）
  --approve-work-dict       形態素解析で抽出された読み候補を自動で作品辞書(work)へ登録する
  --source <sourceId>       小説ソースプラグインを明示指定
  -h, --help                このヘルプを表示
`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      work: { type: "string" },
      ep: { type: "string" },
      step: { type: "string" },
      "annotation-mode": { type: "string" },
      "speaker-only": { type: "boolean", default: false },
      limit: { type: "string" },
      all: { type: "boolean", default: false },
      overwrite: { type: "boolean", default: false },
      model: { type: "string" },
      "cast-model": { type: "string" },
      "script-model": { type: "string" },
      "chunk-size": { type: "string" },
      "approve-work-dict": { type: "boolean", default: false },
      source: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    printHelp();
    return;
  }

  const input = positionals[0];
  if (!input && !values.work) {
    printHelp();
    process.exit(1);
  }

  const stepRaw = values.step ?? "prepare";
  if (!["prepare", "cast", "script", "synthesize"].includes(stepRaw)) {
    throw new Error(`不正な --step 指定です: "${stepRaw}" (prepare | cast | script | synthesize)`);
  }

  let annotationMode: "speaker_only" | "expressive" | undefined;
  if (values["speaker-only"]) {
    annotationMode = "speaker_only";
  } else if (values["annotation-mode"]) {
    if (
      values["annotation-mode"] !== "speaker_only" &&
      values["annotation-mode"] !== "expressive"
    ) {
      throw new Error(
        `不正な --annotation-mode 指定です: "${values["annotation-mode"]}" (speaker_only | expressive)`,
      );
    }
    annotationMode = values["annotation-mode"];
  }

  const dataDir = process.env.NOVEL_DATA_DIR
    ? path.resolve(process.env.NOVEL_DATA_DIR)
    : path.join(PACKAGE_ROOT, "data");
  const playerPort = Number(process.env.PLAYER_PORT ?? 3456);
  const playerHost = process.env.PLAYER_HOST ?? "127.0.0.1";

  const store = new WorkStore(dataDir);
  const plugins = new PluginRegistry(new AozoraPlugin());
  plugins.register(new KakuyomuPlugin());
  plugins.register(new NarouPlugin());
  plugins.register(new NarouPdfPlugin());
  plugins.register(new LocalFilePlugin());
  const tts = new IrodoriClient();
  const llm = new LocalLlmClient();
  const pipeline = new NovelPreprocessPipeline({ plugins, store, tts, llm });

  const abortController = new AbortController();
  const onSignal = () => {
    console.error("\n[preprocess] キャンセル要求を受け付けました...");
    abortController.abort(new Error("中断されました"));
    tts.dispose();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const result = await pipeline.run({
      input,
      sourceId: values.source,
      workKey: values.work,
      episodeId: values.ep,
      step: stepRaw as "prepare" | "cast" | "script" | "synthesize",
      annotationMode,
      initialSegmentLimit: values.limit ? Number(values.limit) : undefined,
      synthesizeAll: values.all,
      overwriteAudio: values.overwrite,
      model: values.model,
      castModel: values["cast-model"],
      scriptModel: values["script-model"],
      chunkSize: values["chunk-size"] ? Number(values["chunk-size"]) : undefined,
      autoApproveWorkDict: values["approve-work-dict"],
      signal: abortController.signal,
      onProgress: (info) => {
        const ratio =
          info.total && info.total > 0
            ? ` [${info.completed ?? 0}/${info.total}]`
            : "";
        console.error(`[${info.phase}]${ratio} ${info.message}`);
      },
    });

    console.log(
      JSON.stringify(
        {
          status: "completed",
          workKey: result.workKey,
          episodeId: result.episodeId,
          title: result.title,
          author: result.author,
          modelsUsed: result.modelsUsed,
          speakerCount: result.speakers.length,
          newSpeakersCount: result.newSpeakersCount,
          totalSegments: result.totalSegments,
          generatedAudioCount: result.generatedAudioCount,
          readyAudioCount: result.readyAudioCount,
          readingSuggestionsCount: result.readingSuggestions.length,
          warnings: result.warnings,
          playerUrl: `http://${playerHost}:${playerPort}/?work=${result.workKey}&ep=${result.episodeId}`,
        },
        null,
        2,
      ),
    );
  } finally {
    tts.dispose();
  }
}

main().catch((err) => {
  console.error("[preprocess] エラー:", err instanceof Error ? err.message : err);
  process.exit(1);
});
