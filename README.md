# novel-tts-mcp

**irodori-cpu** を使い、小説の取得・話者モデル生成・台本化・読み上げ再生までを **MCPサーバ ＋ ローカルWebプレイヤー** として統合した TypeScript 製技術実証（PoC）パッケージです。

- **デフォルト小説ソース**: 青空文庫（XHTML版）
- **プラグイン拡張**: `NovelSourcePlugin` インターフェースを実装してカクヨム等を追加可能（ローカル `.txt` / `.md` 読み込みプラグイン同梱）
- **司令塔（MCPクライアント）**: Antigravity などの MCP 対応エージェントが本文を読み込み、地の文／会話文の分離・登場人物の声質設計・発話者特定・感情タグ付与を担当
- **ローカルWebプレイヤー**: ブラウザ上でキャスト試聴、リアルタイム進捗反映（SSE）、読み上げ箇所の同期ハイライト再生が可能

---

## 前提条件

1. **Node.js 20 以上**
2. **irodori-cpu** がインストールされていること
3. 推奨モデル **`irodori-tts-v5-pdd4`**（4ステップ高速推論＋`voice-caption`対応）を事前取得しておくこと

```bash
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
| `PLAYER_HOST` | `127.0.0.1` | バインド先ホスト |
| `NOVEL_DATA_DIR` | `./data` | 作品データ・`.voice.gguf`・WAVの保存先 |
| `IRODORI_BIN` | `irodori-cpu` | `irodori-cpu` バイナリのパス |
| `IRODORI_MODEL` | `irodori-tts-v5-pdd4` | 使用モデル名 |
| `IRODORI_CODEC_DECODER` | `w768-48k` | デコーダ指定（高速化用） |
| `IRODORI_PRECISION` | （未指定＝既定int8） | `int8` / `bf16` / `f32` |
| `IRODORI_THREADS` | （未指定＝自動） | CPUスレッド数 |

---

## 使い方（PoC 疎通フロー）

1. Antigravity に MCP プロンプト `prepare_novel_reading` または自然文で以下のように指示します。
   - 例: 「青空文庫の『走れメロス』（`https://www.aozora.gr.jp/cards/000035/files/1567_14913.html`）を取得して、キャスト設計と冒頭5セグメントの読み上げ準備をして」
2. Antigravity が以下の MCP ツールを順に実行します。
   - `fetch_work` → 青空文庫XHTMLの取得・ルビ辞書抽出・仮想エピソード分割
   - `get_episode_text` → 本文・ルビ辞書・カスタム読み辞書（作品/作者/共通）の読み込み
   - `upsert_reading_dict` / `get_reading_dict` / `delete_reading_dict_entries` → 作者特有の表記ゆれ（例：太宰治の「間近か」→「マヂカ」）やTTS誤読語（例：「石工」→「イシク」）を作品・作者・共通辞書へ登録・管理
   - `register_speaker` → 作中属性から `voice-caption` でサンプル音声＆`.voice.gguf` を生成
   - `save_script_segments` → 地の文/会話文分離・話者特定・感情タグ・難読漢字のカタカナ補正済み台本を保存（保存時にカスタム読み辞書を自動適用）
   - `synthesize_segments` → `irodori-cpu` でチャンク別WAVを生成（完了ごとにSSEでUI通知）
3. 返却されたURL（`http://127.0.0.1:3456/?work=...`）をブラウザで開きます。
   - 左パネルで各話者の声を試聴し、イメージと違えば Antigravity に声の再調整を指示できます。
   - 再生ボタンを押すと、現在読み上げ中の文章をハイライト＆自動スクロールしながら連続再生します。

### Webプレイヤー単体で起動確認したい場合

```bash
npm run dev:web
```

---

## プラグイン追加方法（カクヨム等）

`src/plugins/base.ts` の `NovelSourcePlugin` を実装し、`src/index.ts` で `plugins.register(new YourPlugin())` を追加してください。雛形として `src/plugins/kakuyomu.example.ts` を同梱しています。

---

## 注意事項

- 本人の同意なく実在人物の声を模倣したり、人をだます目的の音声を生成したりしないでください。
- 外部サイトから本文を取得するプラグインを追加する場合は、対象サイトの利用規約を遵守し、過度な連続リクエストを避けてください。
