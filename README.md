# novel-tts-mcp

**irodori-cpu** を使い、小説の取得・話者モデル生成・台本化・読み上げ再生までを **MCPサーバ ＋ ローカルWebプレイヤー** として統合した TypeScript 製技術実証（PoC）パッケージです。

- **デフォルト小説ソース**: 青空文庫（XHTML版）
- **プラグイン拡張**: `NovelSourcePlugin` インターフェースを実装してカクヨム・小説家になろう・なろう縦書きPDF等に対応。ローカルの **Markdown 小説（`.md` / `.markdown`）** およびテキスト（`.txt`）の読み込み・WebUI からのファイルアップロード／ドラッグ＆ドロップも同梱（形式仕様: [docs/MARKDOWN_NOVEL_FORMAT.md](docs/MARKDOWN_NOVEL_FORMAT.md)、テンプレート: [templates/novel_template.md](templates/novel_template.md)）
- **司令塔（MCPクライアント）**: Antigravity などの MCP 対応エージェントが本文を読み込み、地の文／会話文の分離・登場人物の声質設計・発話者特定・感情タグ付与を担当
- **ローカルWebプレイヤー**: ブラウザ上でキャスト試聴、リアルタイム進捗反映（SSE）、読み上げ箇所の同期ハイライト再生が可能

---

## 前提条件

1. **Node.js 20 以上**
2. **irodori-cpu** がインストールされていること
3. 推奨モデル **`irodori-tts-v5-pdd4`**（4ステップ高速推論＋`voice-caption`対応）を事前取得しておくこと
4. （推奨）**MeCab + UniDic**（`mecab` / `unidic-mecab`）：形態素解析と辞書引きによる高速よみがな変換・固有名詞候補抽出に使用（未導入時はルビ・カスタム辞書のみへ自動フォールバック）
5. （任意）**Poppler**（`poppler-utils` の `pdftohtml`）：小説家になろうの縦書きPDFダウンロードファイルの読み込みに使用

```bash
sudo apt install mecab unidic-mecab poppler-utils
irodori-cpu pull irodori-tts-v5-pdd4
```

---

## セットアップ

```bash
npm install
npm run build
```

---

## Antigravity（MCPクライアント）への登録

`mcp_config.example.json` を参考に、MCPサーバ設定へ登録してください。

```json
{
  "mcpServers": {
    "novel-tts": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/novel-tts-mcp/dist/index.js"],
      "env": {
        "PLAYER_PORT": "3456",
        "IRODORI_BIN": "/home/youruser/.local/bin/irodori-cpu",
        "IRODORI_MODEL": "irodori-tts-v5-pdd4",
        "IRODORI_CODEC_DECODER": "w768-48k"
      }
    }
  }
}
```

### 環境変数オプション

| 環境変数 | 既定値 | 説明 |
| --- | --- | --- |
| `PLAYER_PORT` | `3456` | ローカルWebプレイヤーのポート番号 |
| `PLAYER_HOST` | `127.0.0.1` | バインド先ホスト（LAN公開時は `0.0.0.0`） |
| `PLAYER_AUTH_TOKEN` | （未指定＝認証なし） | WebUI・API・音声配信のトークン認証。`auto` で起動ごとに一時ランダムトークンを自動生成、任意文字列で固定トークン |
| `NOVEL_DATA_DIR` | `./data` | 作品データ・`.voice.gguf`・WAVの保存先 |
| `IRODORI_BIN` | `irodori-cpu` | `irodori-cpu` バイナリのパス |
| `IRODORI_MODEL` | `irodori-tts-v5-pdd4` | 使用モデル名 |
| `IRODORI_CODEC_DECODER` | `w768-48k` | デコーダ指定（高速化用） |
| `IRODORI_PRECISION` | （未指定＝既定int8） | `int8` / `bf16` / `f32` |
| `IRODORI_THREADS` | （未指定＝自動） | CPUスレッド数 |
| `IRODORI_MODE` | `worker` | `worker`（常駐高速化） / `say`（都度起動） |
| `MECAB_BIN` | `mecab` | `mecab` バイナリのパス |
| `MECAB_DICDIR` | （`/var/lib/mecab/dic/unidic` を自動検出） | MeCab 辞書ディレクトリの明示上書き |
| `LOCAL_LLM_BACKEND` | `auto` | `ollama` / `openai` / `auto`（`:11434` を Ollama 自動判定） |
| `LOCAL_LLM_BASE_URL` | `http://127.0.0.1:11434/v1` | ローカルLLM接続先（Ollama / `llama-server` 等） |
| `LOCAL_LLM_MODEL` | `qwen3:8b` | ローカルLLM前処理の共通既定モデル |
| `LOCAL_LLM_MODEL_CAST` | （未指定＝既定モデル） | キャスト設計専用モデルの上書き |
| `LOCAL_LLM_MODEL_SCRIPT` | （未指定＝既定モデル） | 台本注釈専用モデルの上書き |
| `LOCAL_LLM_ANNOTATION_MODE` | `speaker_only` | 台本注釈の既定モード: `speaker_only`（話者推定＋MeCab辞書よみがなのみ・演出はIrodori任せ） / `expressive`（要所のみ感情パターン演出を付与） |
| `LOCAL_LLM_THINK` | `false` | Ollama 利用時の thinking 有効化（CPU環境は `false` 推奨） |
| `LOCAL_LLM_NUM_GPU` | （未指定＝自動） | Ollama の GPU オフロード層数（`0` で純 CPU 推論を強制。旧 GPU＋NVK で遅い場合に有効） |
| `LOCAL_LLM_NUM_THREAD` | （未指定＝自動） | Ollama の推論スレッド数上書き |

---

## 使い方（PoC 疎通フロー）

1. Antigravity に MCP プロンプト `prepare_novel_reading` または自然文で以下のように指示します。
   - 例: 「青空文庫の『走れメロス』（`https://www.aozora.gr.jp/cards/000035/files/1567_14913.html`）を取得して、キャスト設計と冒頭5セグメントの読み上げ準備をして」
2. Antigravity が以下の MCP ツールを順に実行します。
   - `fetch_work` → 青空文庫XHTML・カクヨム・小説家になろう・小説家になろう縦書きPDF (`.pdf`)・ローカルテキストの取得・ルビ辞書抽出・エピソード分割
   - `fetch_more_episodes` → カクヨム・小説家になろう等の連載作品で未取得の続きエピソードや新着更新分を追加ダウンロード（WebUI左パネルからも話数指定で並行取得可能）
   - `prepare_script_draft` → 本文を決定論的にセグメント分割し、単位正規化・カスタム読み辞書・作品ルビ・`MeCab + UniDic` でよみがな変換済みの省トークン台本ドラフトと読み候補（`readingSuggestions`）を取得（生の全文取得用に `get_episode_text` も利用可）
   - `upsert_reading_dict` / `resolve_reading_suggestions` / `get_reading_dict` / `delete_reading_dict_entries` → 抽出された固有名詞や作者特有の表記ゆれ・TTS誤読語（例：「石工」→「イシク」）を作品・作者・共通辞書へ登録・管理
   - `register_speaker` / `update_speaker_profile` / `merge_speakers` → 作中属性から `voice-caption` でサンプル音声＆`.voice.gguf` を生成。呼称変化（別名エイリアス）、声共有の多面性(`persona`)・別声の発展形(`evolution`)バリアント管理、重複話者の一括統合に対応
   - `set_episode_cast_defaults` → 1エピソード＝1シーン単位で各話者の使用バリアントやシーン既定演出を設定
   - `apply_script_annotations` → 本文の再出力を行わず、会話の発話者特定と必要な要所のみの構造化演出（基本感情×3段階＋状態最大2個）で台本を保存（通常セリフや `speaker_only` モードでは話者のみ指定し、演出は Irodori-TTS の声モデルへ委任。未対応タグ `[笑い]` 等は自動除去）
   - `synthesize_segments` → `irodori-cpu` でチャンク別WAVを生成（完了ごとにSSEでUI通知）
3. 返却されたURL（`http://127.0.0.1:3456/?work=...`）をブラウザで開きます。
   - 左パネルで各話者の声を試聴し、イメージと違えば Antigravity に声の再調整を指示できます。
   - 再生ボタンを押すと、現在読み上げ中の文章をハイライト＆自動スクロールしながら連続再生します。

### ローカルLLMで前処理して動かす場合（Antigravityなしでも完結）

Ollama 等を起動し、推奨モデル（例: `qwen3:8b` や軽量な `qwen3:4b`）を取得しておきます。

```bash
ollama pull qwen3:8b
```

- **Webプレイヤー単体で操作する**: コントロールスクリプト `./novel-tts-web` を使うとバックグラウンド起動・終了・再起動が簡単に行えます（`.env` があれば自動読み込み）。
  ```bash
  ./novel-tts-web            # 起動（すでに起動中なら警告を出して終了）
  ./novel-tts-web --restart  # 再起動（--build 併用でビルド後に再起動）
  ./novel-tts-web --lan      # LAN公開 (0.0.0.0) ＋一時トークン自動生成で起動（スマホ接続用URL＋QRコードを表示）
  ./novel-tts-web --qr       # 稼働中のLAN URLをQRコードで再表示
  ./novel-tts-web --token    # 一時トークン認証を有効化して起動
  ./novel-tts-web --quit     # 終了
  ./novel-tts-web --status   # 稼働状態・URL・発行済みトークンURL確認
  ./novel-tts-web --logs     # ログ末尾表示
  ```
  フォアグラウンド起動したい場合は `npm run dev:web`（または `npm run start:web`）も利用できます。
- **CLIから実行する**:
  ```bash
  # 作品取得＋キャスト設計＋話者推定＆MeCab辞書よみがな（演出はIrodori任せ）＋冒頭5件合成
  npm run preprocess -- "https://www.aozora.gr.jp/cards/000035/files/1567_14913.html"
  # 要所演出モードやタスク別モデル指定・全件合成
  npm run preprocess -- --work aozora_1567_14913 --ep ep_001 --annotation-mode expressive --script-model qwen3:4b --all
  ```
- **MCPツールから呼ぶ**: Antigravity 経由で `preprocess_episode_local` / `list_reading_suggestions` / `resolve_reading_suggestions` も利用できます。

---

## 設計・実装ドキュメント

- システム全体のアーキテクチャ、各処理フェーズ（MeCab＋辞書によるよみがな変換、演出解決、LLM/TTSメモリ排他制御、SSE通知）、および `data/` 配下のファイル構成・JSONフォーマットの詳細は [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) を参照してください。
- ローカルの Markdown 小説ファイルの書き方（YAML Frontmatter、`##` 見出しでのエピソード分割、ルビ記法、HTML コメント除外など）は [docs/MARKDOWN_NOVEL_FORMAT.md](docs/MARKDOWN_NOVEL_FORMAT.md) を参照してください。そのままコピーして使えるひな形を [templates/novel_template.md](templates/novel_template.md) に用意しています。

---

## プラグイン追加方法（カクヨム等）

`src/plugins/base.ts` の `NovelSourcePlugin` を実装し、`src/index.ts` で `plugins.register(new YourPlugin())` を追加してください。雛形として `src/plugins/kakuyomu.example.ts` を同梱しています。

---

## 注意事項

- 本人の同意なく実在人物の声を模倣したり、人をだます目的の音声を生成したりしないでください。
- 外部サイトから本文を取得するプラグインを追加する場合は、対象サイトの利用規約を遵守し、過度な連続リクエストを避けてください。

---

## ライセンス

Copyright 2026 Masami Hiramatsu

本ソフトウェアは [Apache License 2.0](LICENSE) の下で公開されています。

外部連携するランタイム（`irodori-cpu` / `Ollama` / `MeCab` 等）や各 TTS・ローカル LLM モデル（Irodori-TTS、Qwen、Gemma、Swallow、LLM-jp 等）は本リポジトリには同梱していません。それぞれのライセンスおよびモデルカード記載の利用条件・倫理制限は利用者の責任で確認してください。

---

## 開発について

本プログラム（ソースコード・WebUI・ドキュメント等）は、大規模言語モデル（LLM）を用いて開発されました。
