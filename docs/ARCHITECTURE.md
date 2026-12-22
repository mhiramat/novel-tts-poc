# novel-tts-mcp 設計・実装ドキュメント

`novel-tts-mcp` の全体アーキテクチャ、各処理フェーズの仕組み、およびローカルに保存されるデータのディレクトリ構造・ファイル形式をまとめた技術リファレンスです。

---

## 1. システム全体像

本システムは、小説の取得・テキスト前処理（分割＋よみがな変換）・キャスト設計・台本注釈・音声合成・ブラウザ再生・音声書き出しまでを一貫して行う **TypeScript (Node.js ESM)** アプリケーションです。

```mermaid
flowchart LR
    subgraph Clients["操作インターフェース"]
        MCP["MCPクライアント\n(Antigravity 等 / stdio)"]
        Browser["ブラウザ Webプレイヤー\n(public/index.html / HTTP + SSE)"]
        CLI["CLI\n(src/cli/preprocess.ts)"]
    end

    subgraph Core["novel-tts-mcp コア"]
        MCPServer["MCP Server\n(src/mcp/server.ts)"]
        WebServer["Hono Web Server\n(src/web/server.ts)"]
        Pipeline["NovelPreprocessPipeline\n(src/preprocess/pipeline.ts)"]
        Jobs["JobManager\n(LLM/TTS 単一排他)"]
        Plugins["PluginRegistry\n(aozora / kakuyomu / narou / narou_pdf / local_file)"]
        Store["WorkStore\n(src/store.ts / アトミックJSON保存 + SSE EventBus)"]
    end

    subgraph Engines["外部エンジン・データ"]
        MeCab["MeCab + UniDic\n(形態素解析・よみがな変換)"]
        LLM["ローカルLLM\n(Ollama / OpenAI互換API)"]
        TTS["irodori-cpu\n(常駐 worker / WAV & .voice.gguf生成)"]
        GST["GStreamer\n(gst-launch-1.0 / MP3・Opus等変換)"]
        DataDir[("data/ ディレクトリ")]
    end

    MCP <-->|JSON-RPC stdio| MCPServer
    Browser <-->|REST / SSE| WebServer
    CLI --> Pipeline
    MCPServer --> Pipeline
    MCPServer --> Store
    WebServer --> Pipeline
    WebServer --> Jobs
    WebServer --> Store
    Pipeline --> Plugins
    Pipeline --> Store
    Pipeline --> MeCab
    Pipeline --> LLM
    Pipeline --> TTS
    WebServer --> GST
    MCPServer --> GST
    Store <--> DataDir
```

### 3つの起動モード

| モード | 起動コマンド | 特徴 |
| --- | --- | --- |
| **MCP＋Web併設** | `node dist/index.js` | MCPクライアントから子プロセスとして起動。`stdio` で JSON-RPC 通信しつつ、ローカル Web プレイヤーも同時起動（ポート競合時は自動フォールバック）。**`stdout` 保護のためログはすべて `stderr` (`console.error`) へ出力**。 |
| **単体Webプレイヤー** | `./novel-tts-web`（内部で `node dist/index.js --web-only`） | MCP stdio を無効化し、ブラウザだけで作品取得〜音声合成・再生まで完結させる常駐モード。`.env` を自動読込。 |
| **CLI前処理** | `npm run preprocess -- ...` | ターミナルから段階的／一括で前処理・音声合成を実行。 |

---

## 2. モジュール構成 (`src/`)

| パス | 主な責務 |
| --- | --- |
| `src/index.ts` | エントリポイント。各プラグイン・ストア・パイプライン・Webサーバ・MCPサーバの組み立てと終了時クリーンアップ。 |
| `src/types.ts` | 全ドメイン型定義（`NormalizedWork`, `SpeakerProfile`, `ScriptSegment`, `EpisodeCastConfig`, `PlayerEvent` 等）。 |
| `src/store.ts` | `WorkStore`。`data/` 配下の全 JSON 読み書き（アトミック保存）、話者マージ/削除時の全話参照更新、SSE 用のイベントバス。 |
| `src/plugins/base.ts` | `NovelSourcePlugin` インターフェース（`fetchWork`, `canFetchMore`, `fetchMoreEpisodes`）と `PluginRegistry`。 |
| `src/plugins/aozora.ts` | 青空文庫 XHTML プラグイン（Shift_JIS/UTF-8 自動判定、`<ruby>` 抽出、約2,000文字単位の仮想エピソード分割）。 |
| `src/plugins/kakuyomu.ts` | カクヨムプラグイン（`__NEXT_DATA__` Apollo State からの目次抽出、礼儀正しい待機間隔、続き追加・途中キャンセル対応）。 |
| `src/plugins/narou.ts` | 小説家になろうプラグイン（連載・短編・個別話URL、100話超のページネーション `?p=N`、まえがき/あとがき除外、続き追加対応）。 |
| `src/plugins/narou_pdf.ts` | 小説家になろう縦書きPDFプラグイン（`pdftohtml -xml` で右→左段組・ページ跨ぎ折り返し・太字見出し分割・ルビを復元し、表紙/注意事項/奥付を除外）。 |
| `src/plugins/local_file.ts` | ローカル `.txt` / `.md` 読み込みプラグイン（`｜漢字《よみ》` ルビ形式対応）。 |
| `src/preprocess/splitter.ts` | 段落から地の文 (`narration`) / 会話文 (`dialogue`) を決定論的に分離し、1〜2文（45〜140字・上限180字）のドラフトセグメントを生成。 |
| `src/preprocess/reading_converter.ts` | 単位・数値正規化 ＋ 多層辞書引き ＋ `MeCab + UniDic` による選択的カタカナ化（非JIS第1水準漢字・難読熟字訓）と未登録人名・多読語の候補抽出。 |
| `src/reading_dict.ts` | `work > author > global` の優先順位マージと最長一致1パス置換ロジック。 |
| `src/preprocess/cast_designer.ts` | ローカルLLMによる2段階キャスト設計（Step 1: 登場人物抽出、Step 2: 1名ずつの声質設計）。 |
| `src/preprocess/script_annotator.ts` | ローカルLLMによる台本注釈（`speaker_only` / `expressive`）、およびスパース演出パッチと変換済みドラフトの共通マージ処理。 |
| `src/preprocess/pipeline.ts` | 統合ワークフロー管理。LLM/TTS メモリ排他制御、音声合成、声候補バッチ生成・採用、作品別の並行続きダウンロード管理。 |
| `src/direction/presets.ts` | 話者非依存の構造化演出マスタ（基本感情10種×強度3段階＋状態22種・最大2個）と Irodori 向けコンパイル処理。 |
| `src/direction/resolver.ts` | 合成時の実効声ファイル・テキスト・演出指示の動的解決、および差分検知用ハッシュ `synthesizedSig` の算出。 |
| `src/tts/irodori.ts` | `IrodoriClient`。`irodori-cpu worker` の常駐管理（JSON Lines over stdio）、`.voice.gguf` 生成・一括ロード、WAV 出力、直列キュー。 |
| `src/tts/irodori_tags.ts` | Irodori-TTS v5 公式タグ仕様に基づくサニタイザ（Scoped 7種と英語 free-form タグのみ許可し、非対応タグの発話事故を防止）。 |
| `src/tts/voice_builder.ts` | 声質ビルダー（性別・年齢・音域・響き・質感）のプリセット定義。 |
| `src/llm/client.ts` | `LocalLlmClient`。Ollama `/api/chat`・OpenAI互換 `/chat/completions` のストリーミング JSON 呼び出し、idle タイムアウト、`keep_alive: 0` アンロード。 |
| `src/jobs/manager.ts` | `JobManager`。LLM・TTS 等の重いジョブをシステム全体で1つに制限する単一排他制御とキャンセル管理。 |
| `src/audio/export.ts` | セグメント WAV の PCM 結合（`pauseAfterMs` 無音挿入）と GStreamer (`gst-launch-1.0`) による形式変換。 |
| `src/web/server.ts` | Hono ベースの REST API、静的メディア配信 (`/media/*`)、SSE (`/api/events`)。 |
| `src/mcp/server.ts` | MCP ツール（24種）およびワークフロープロンプト (`prepare_novel_reading`) の定義。 |
| `public/index.html` | ビルド不要の単一 HTML/CSS/JS 製ブラウザプレイヤー＆管理 UI。 |

---

## 3. データ保存先とファイル形式

すべての永続データは環境変数 `NOVEL_DATA_DIR`（既定: リポジトリ直下の `./data`）配下に、プレーンな **JSON ファイル** と **音声・声モデルファイル** として保存されます。データベースは使用していません。

### ディレクトリツリー

```text
data/
├── web-player.pid                        # ./novel-tts-web 起動時の PID
├── web-player.log                        # ./novel-tts-web の稼働ログ
├── _dictionaries/
│   ├── global.json                       # 全作品共通カスタム読み辞書
│   └── authors.json                      # 作者別カスタム読み辞書
└── <workKey>/                            # 例: aozora_1567_14913 / kakuyomu_16818... / narou_n5966bh / local_<sha1>
    ├── work.json                         # 作品メタデータ・作品ルビ辞書・全エピソード原文
    ├── characters.json                   # 話者台帳（声質・エイリアス・バリアント）
    ├── reading_dict.json                 # 作品専用カスタム読み辞書
    ├── reading_suggestions.json          # 未承認の読み辞書候補（MeCab抽出等）
    ├── voices/
    │   ├── <speakerId>_sample.wav        # 基本話者の試聴用サンプル音声 (48kHz 16bit mono)
    │   ├── <speakerId>.voice.gguf        # 基本話者の声モデル
    │   ├── <speakerId>__<varId>_sample.wav  # evolution バリアント専用サンプル音声
    │   ├── <speakerId>__<varId>.voice.gguf  # evolution バリアント専用声モデル
    │   └── _candidates/
    │       └── <batchId>/                # 声質ビルダー複数シード聴き比べ候補
    │           ├── batch.json            # 候補メタデータ・シード値一覧
    │           └── cand_01.wav ...       # 各シードで生成した試聴WAV
    └── episodes/
        └── <episodeId>/                  # ep_001, ep_002, ...
            ├── episode_cast.json         # シーン（エピソード）単位のバリアント・既定演出設定
            ├── script.json               # 台本セグメント配列・音声URL・合成署名
            ├── seg_0001.wav ...          # セグメント別合成音声 (48kHz 16bit mono)
            └── exports/
                ├── ep_001.wav            # 無音間隔付きで連結した結合WAV
                └── ep_001.{mp3|opus|ogg|flac}  # GStreamerで変換したエクスポート音声
```

> **破損防止（アトミック書き込み）**: すべての JSON（`WorkStore.writeJsonAtomic`）および WAV（`IrodoriClient.writeFileAtomic`）は、同一ディレクトリに `.<pid>.<timestamp>.tmp` として書き出してから `fs.rename` で差し替えるため、処理中断やクラッシュ時にも既存ファイルが壊れません。

---

### 各 JSON ファイルの形式

#### 1. `data/<workKey>/work.json`（`NormalizedWork`）
作品取得プラグインが正規化した原文とメタデータを保持します。
```json
{
  "workKey": "narou_n5966bh",
  "sourceId": "narou",
  "sourceUrl": "https://ncode.syosetu.com/n5966bh/",
  "title": "詰みかけ転生領主の改革（旧：詰みかけ転生領主の奮闘記）",
  "author": "氷純",
  "fetchedAt": "2026-12-21T12:00:00.000Z",
  "totalRemoteEpisodes": 243,
  "rubyDict": [
    { "surface": "漢字", "reading": "かんじ" }
  ],
  "episodes": [
    {
      "episodeId": "ep_001",
      "title": "第一話　　腐ってやがる。",
      "rawHtml": "<p>...</p>",
      "plainText": "インラインルビ付き本文...",
      "sourceEpisodeId": "1",
      "sourceUrl": "https://ncode.syosetu.com/n5966bh/1/"
    }
  ]
}
```
- `workKey` の命名規則: `aozora_<id>`, `kakuyomu_<workId>`（単話時は `kakuyomu_<workId>_<epId>`）, `narou_<ncode>`（単話時は `narou_<ncode>_<epNum>`）, `narou_pdf_<ncode>`（Nコードなし時は `narou_pdf_<sha1_10>`）, `local_<sha1_10>`。
- `episodeId` は既存音声・台本との紐付けを壊さないよう不変の連番（`ep_001`, `ep_002`, ...）で採番され、続きの追加ダウンロード時は末尾へ追記されます。

#### 2. `data/<workKey>/characters.json`（`SpeakerProfile[]`）
作品に登場する全話者の声モデル・呼称別名・バリアント定義の台帳です。
```json
[
  {
    "id": "heroine",
    "name": "大和葵",
    "aliases": ["彼女", "大和さん"],
    "aliasOf": null,
    "attributes": "高校一年生の女子生徒。身長190cm超...",
    "voiceCaption": "10代後半の柔らかく繊細な若い女性の声...",
    "defaultInstructions": "少し自信なさげで控えめな、優しく丁寧な話し方。",
    "voiceFile": "/abs/path/to/data/.../voices/heroine.voice.gguf",
    "sampleAudioUrl": "/media/.../voices/heroine_sample.wav",
    "variants": [
      {
        "id": "confident",
        "label": "文芸部での真剣モード",
        "kind": "persona",
        "attributes": "小説の話になると凛として落ち着く",
        "defaultDirection": { "emotion": "neutral", "intensity": "medium", "states": ["confident"] },
        "updatedAt": "2026-12-21T01:00:00.000Z"
      }
    ],
    "updatedAt": "2026-12-21T02:27:51.126Z"
  }
]
```
- **`aliases`**: 同じ人物に対する別呼称（プロローグの「彼女」→ 第1話の「大和葵」など）を保持し、キャスト設計時の重複登録を防ぎます。
- **`aliasOf`**: 誤って別々に作られた話者同士を非破壊リンクする場合に参照先 `speakerId` を指定します。音声合成時はリンク先（`canonicalSpeaker`）の `.voice.gguf` を使用します。
- **`variants`**:
  - `kind: "persona"`: 基本形の `.voice.gguf` を共有し、場面に応じた既定の喋り方（`defaultDirection`）のみ切り替えます。
  - `kind: "evolution"`: 成長・変身・二重人格などで声自体が変わる形態用。専用の `.voice.gguf` を持ちます。

#### 3. `data/<workKey>/episodes/<episodeId>/script.json`（`ScriptSegment[]`）
読み上げ台本の実体です。原文（表示用）と読み上げ用テキスト、話者、演出、生成済み音声URLを保持します。
```json
[
  {
    "id": 1,
    "type": "dialogue",
    "speakerId": "heroine",
    "variantId": "confident",
    "displayText": "「私の身長は188cmです」",
    "ttsText": "私の身長は188センチです",
    "direction": {
      "emotion": "tension",
      "intensity": "weak",
      "states": ["polite"]
    },
    "customInstructions": null,
    "pauseAfterMs": 500,
    "audioUrl": "/media/kakuyomu_.../episodes/ep_001/seg_0001.wav",
    "synthesizedSig": "a1b2c3d4e5f60789"
  }
]
```
- **`displayText`**: 原文そのまま（ブラウザ表示用）。決定論的分割のため欠落・言い換えが起きません。
- **`ttsText`**: カギ括弧除去＋単位正規化＋辞書＋MeCab+UniDic で変換された TTS 入力テキスト。
- **`synthesizedSig`**: 合成時の `SHA-1(voiceFile + "\0" + compiledText + "\0" + instructions)` の先頭16桁。台本更新や話者声質変更時にこのハッシュを比較し、変更がないセグメントの既存 WAV を再利用します。

#### 4. `data/<workKey>/episodes/<episodeId>/episode_cast.json`（`EpisodeCastConfig`）
1エピソード（＝1シーン）単位で、各話者の使用バリアントやシーン既定演出を上書き設定するファイルです。
```json
{
  "episodeId": "ep_005",
  "speakers": [
    {
      "speakerId": "heroine",
      "variantId": "confident",
      "defaultDirection": { "emotion": "joy", "intensity": "weak" },
      "note": "部室で打ち解けているシーン"
    }
  ],
  "updatedAt": "2026-12-21T03:00:00.000Z"
}
```

#### 5. カスタム読み辞書と読み候補
- `data/_dictionaries/global.json`: `ReadingDictEntry[]`（全作品共通）
- `data/_dictionaries/authors.json`: `Record<string, ReadingDictEntry[]>`（作者名をキーにしたマップ）
- `data/<workKey>/reading_dict.json`: `ReadingDictEntry[]`（作品専用）
- `data/<workKey>/reading_suggestions.json`: `ReadingDictSuggestion[]`（MeCab が検出した未登録の人名固有名詞や多読要注意語の承認待ちリスト）

```json
[
  {
    "surface": "石工",
    "reading": "イシク",
    "note": "TTS誤読防止のためカタカナ指定",
    "updatedAt": "2026-12-20T01:50:57.162Z"
  }
]
```

---

## 4. コア処理の仕組み

### 4.1 台本化の2段階分離（決定論的 G2P ＋ LLM 演出注釈）

従来の「LLMに全文の読み替えと分割をすべて書かせる」方式から、役割を2つに分離しています。

```mermaid
flowchart TD
    Plain["エピソード原文 (plainText)"] --> Split["1. 決定論的分割\n(splitter.ts)"]
    Split --> G2P["2. 決定論的よみがな変換\n(reading_converter.ts / 数十ms)\n・単位/数値正規化 (188cm→188センチ)\n・カスタム辞書 (work > author > global)\n・インラインルビ / 作品ルビ\n・MeCab+UniDic 選択的カタカナ化\n・人名/多読語の候補抽出"]
    G2P --> LLM["3. LLM による文脈分析\n(script_annotator.ts / MCP apply_script_annotations)\n・会話文の発話者特定 (speakerId)\n・expressive時のみ要所の構造化演出"]
    LLM --> Merge["4. スパースパッチ統合\n(mergeAnnotationsIntoConvertedSegments)"]
    Merge --> Script[("script.json")]
```

1. **選択的よみがな変換（全文カナ化しない理由）**:
   Irodori-TTS は漢字かな交じり文から語境界やアクセントを推定するため、平易な常用漢字はそのまま残します。一方で、`TextDecoder("euc-jp")` で構築した **JIS第1水準漢字（2,965字）に含まれない表外漢字**（`北叟笑ん`→`ホクソエん`, `磔刑`→`タッケイ`, `目眩`→`メマイ` 等）と **難読熟字訓セット**（`太腿`→`フトモモ`, `地団駄`→`ジダンダ` 等）だけを MeCab + UniDic の書字形読み (`kana`) で送り仮名を保ったままカタカナ化します。
2. **スパースな注釈出力**:
   `speaker_only`（既定）では会話文の `speakerId` 特定のみ、`expressive` でも演出変化のある要所のみを出力するため、ローカルLLM・MCPクライアント双方でトークン数と推論時間を大幅に削減しています。

### 4.2 音声合成時の動的演出解決 (`src/direction/resolver.ts`)

音声合成直前に `resolveEffectiveSpeechForSynthesis` が以下の優先順位で実効パラメータを解決します。

1. セグメント個別の自由記述上書き (`segment.customInstructions`)
2. セグメント個別の構造化演出 (`segment.direction`)
3. エピソード別キャスト設定 (`episode_cast.json` の `defaultDirection`)
4. アクティブなバリアントの既定演出 (`variant.defaultDirection`)
5. **いずれも未指定**: `--instructions` を渡さず、基本形の `.voice.gguf` の声質とテキストに委任

構造化演出（`SpeechDirection`）は `compileSpeechForIrodori` によって Irodori-TTS 向けの英語タグ・Scoped タグ（`<whisper>...</whisper>` 等）および日本語演出文へ変換され、`sanitizeIrodoriText` で非対応タグの発話事故を防ぎます。

### 4.3 リソース排他制御（CPU / RAM 保護と並行ダウンロード）

ローカル環境（特に CPU 推論環境）で LLM と TTS が同時にメモリ・CPU を奪い合わないよう、2系統の制御を行っています。

- **重い推論処理の単一排他（`JobManager` ＋ メモリ解放）**:
  - キャスト設計・台本注釈・音声合成・話者声モデル再生成は `JobManager` によりシステム全体で同時に1ジョブのみ実行。
  - **LLM フェーズ開始前**: `tts.dispose()` で常駐 `irodori-cpu worker` を終了して RAM を解放。
  - **TTS フェーズ開始前**: `llm.unloadModel()`（Ollama `/api/generate` へ `keep_alive: 0` を送信）でローカルLLMを RAM から即時アンロード。
- **続きエピソードの並行ダウンロード（`activeEpisodeFetches`）**:
  - 連載作品（カクヨム・小説家になろう）の追加ダウンロードはネットワーク I/O のみで CPU/RAM 負荷がほぼ無いため、`JobManager` とは独立した作品単位ロックで管理し、他エピソードの LLM 注釈や音声合成の稼働中でもブロックせず並行実行できます。

### 4.4 `irodori-cpu` との連携 (`src/tts/irodori.ts`)

- 既定の `IRODORI_MODE=worker` では `irodori-cpu worker <model> --add-voice <name>=<path> ...` を常駐プロセスとして起動し、標準入出力の **JSON Lines** で音声合成リクエストと base64 PCM チャンクをやり取りします。
- 連続合成開始前に `prepareVoices` で対象話者の `.voice.gguf` を一括登録することで worker 再起動を最小化し、ファイルの更新は `size:mtimeMs` の署名で自動検知します。

### 4.5 リアルタイム UI 同期 (SSE)

`WorkStore` 内のイベントリスナーを `/api/events`（Server-Sent Events）へそのまま流しています。

| イベント `type` | 発火タイミング |
| --- | --- |
| `work_updated` | 作品の初回取得・続きエピソード追加保存時 |
| `speaker_updated` / `speakers_updated` | 話者の登録・更新・別名リンク・統合・削除時 |
| `episode_cast_updated` | エピソード別キャスト既定演出の保存時 |
| `script_updated` | 台本 (`script.json`) の保存・セグメント編集時 |
| `reading_dict_updated` / `reading_suggestions_updated` | 読み辞書・読み候補の変更時 |
| `job_updated` | `JobManager` ジョブの開始・進捗・完了・エラー・キャンセル時 |
| `episode_fetch_updated` | 連載作品の続きダウンロードの進捗・完了・中止時 |
| `segment_ready` | 1セグメントの WAV 合成完了時（プレイヤーが再生待ちなら即自動再生） |

---

## 5. インターフェース概要

### 主要 Web API (`src/web/server.ts`)

- **作品・エピソード**: `GET /api/works`, `POST /api/works/fetch`, `POST /api/works/upload-pdf`（一時領域で解析し完了/エラー後即削除）, `POST /api/works/:workKey/fetch-more`, `POST /api/works/:workKey/fetch-more/cancel`, `GET /api/works/:workKey/episodes/:epId`
- **前処理・合成・編集**: `POST .../preprocess`, `POST .../synthesize`, `PATCH .../segments/:segId`, `GET .../export`
- **キャスト・声質ビルダー**: `POST/PATCH/DELETE /api/works/:workKey/speakers...`, `POST .../variants`, `POST .../merge`, `POST .../regenerate`, `POST/GET /api/works/:workKey/voice-candidates...`
- **読み辞書・候補**: `GET/POST/DELETE /api/works/:workKey/reading-dict`, `GET/POST /api/works/:workKey/reading-suggestions...`
- **システム・設定・リアルタイム**: `GET /api/llm/config`, `GET /api/llm/models`, `GET /api/direction-presets`, `GET /api/voice-builder-presets`, `GET /api/jobs/current`, `POST /api/jobs/cancel`, `GET /api/events`, `GET /media/*`

### MCP ツール一覧 (`src/mcp/server.ts`)

- **作品取得**: `list_sources`, `list_works`, `fetch_work`, `fetch_more_episodes`
- **台本化（省トークン推奨／互換）**: `prepare_script_draft`, `apply_script_annotations`, `get_episode_text`, `save_script_segments`
- **話者・シーン設定**: `list_speakers`, `register_speaker`, `update_speaker_profile`, `merge_speakers`, `link_speaker_alias`, `delete_speaker`, `set_episode_cast_defaults`
- **読み辞書**: `get_reading_dict`, `upsert_reading_dict`, `delete_reading_dict_entries`, `list_reading_suggestions`, `resolve_reading_suggestions`
- **合成・自動化・出力**: `synthesize_segments`, `preprocess_episode_local`, `export_episode_audio`, `get_player_url`
