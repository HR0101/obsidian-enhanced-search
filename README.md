# Enhanced Paragraph Search

Search Obsidian paragraphs using multiple words in any order, with exclusion, phrase matching, and NFKC normalization.

同じ段落に含まれる複数の単語を、語順や全角・半角の違いを気にせず検索するObsidianプラグインです。

**現在は開発版（0.5.1）です。** 大規模Vaultでのメモリ消費や編集中のキャッシュ更新などに[既知の課題](KNOWN_ISSUES.md)があります。

## 機能

- 空行で区切られた段落単位のAND検索・類似度ランキング検索
- 検索欄でのスペースキー長押し（Push-to-Talk）またはマイクボタンによる音声検索
- 音声テキストからの自動単語抽出（日本語・英語対応、Vault語彙優先、抽出チップの手動調整）
- 音声認識プロバイダ切替（OpenAI / Groq / ローカル Whisper CLI / ローカルWhisperサーバー / Google Gemini API）
- API キーなしの AI バックエンド切替（Claude Code CLI / Codex CLI / Gemini CLI）および Gemini API 対応
- Obsidian 内蔵ターミナル（macOS / Linux PTY + `@xterm/xterm`、`claude` / `codex` ワンクリック起動）
- `-単語` による除外、`"フレーズ"` による連続一致検索
- 大文字・小文字、全角・半角英数、半角カナの表記ゆれを吸収
- ノート別の結果表示、折りたたみ、一致箇所のハイライト
- 離れた検索語も、それぞれの周辺を省略記号でつないで表示
- Vault全体・現在のフォルダ・現在のノートの検索範囲切り替え
- 一致件数順・更新日時順の並べ替え
- 検索結果から該当行へ移動、修飾キー／中クリックで新しいタブを開く
- 数式を含む抜粋の表示と、最近の検索履歴

YAMLフロントマターとフェンス形式のコードブロックは検索対象から除外します。PDF・画像・Canvasなど、Markdown以外のファイルは対象外です。

## インストール

Obsidianのコミュニティプラグイン一覧への登録はまだ行っていません。GitHub Releaseから手動で導入してください。

1. [0.1.0のRelease](https://github.com/HR0101/obsidian-enhanced-search/releases/tag/0.1.0)から `main.js`、`manifest.json`、`styles.css` をダウンロードします。
2. Vault内に `.obsidian/plugins/obsidian-enhanced-search/` を作成し、3ファイルを配置します。
3. Obsidianを再読み込みし、設定の「コミュニティプラグイン」で **Enhanced Paragraph Search** を有効にします。

manifestで指定している最小Obsidianバージョンは1.5.0です。モバイルの実機動作や、対応バージョン全体での互換性確認は未完了です。

## 使い方

リボンの検索アイコン、またはコマンドパレットの **Open Enhanced Paragraph Search** から開きます。エディタで選択したテキストがある場合は、その内容を検索欄へ取り込みます。

| 入力 | 動作 |
| --- | --- |
| `obsidian プラグイン` | 同じ段落に両方の語を含む |
| `検索 -モバイル` | 「検索」を含み「モバイル」を含まない |
| `"完全 一致"` | 空白を含む連続したフレーズに一致 |
| `検索 -"旧 仕様"` | 特定のフレーズを含む段落を除外 |

肯定語を1つ以上入力してください。検索結果は最大200段落まで表示します。`↓` / `↑` で結果を選択し、`Enter` で開けます。`Esc` で検索をクリアします。

### 音声検索・AI 関連検索・追加質問

1. Obsidian のプラグイン設定 **Enhanced Paragraph Search** で AI バックエンドを選択します。
   - **API キーなしで使いたい場合**: AI バックエンドに契約中の CLI（`Claude Code CLI` / `Codex CLI` / `Gemini CLI`）を選び、「接続テスト」で動作確認できます（デスクトップ版専用。事前に各 CLI でログインしておきます）。音声入力も API キー不要にする場合は、**ローカル Whisper CLI** を選ぶか検索欄で OS 音声入力（macOS: `Fn` 2回 / Windows: `Win+H`）を使用してください。
   - **API キーで使いたい場合**: 音声認識プロバイダ（既定: `Google Gemini API` / `gemini-3.5-transcribe`）と AI バックエンド（`Google Gemini API` / `gemini-4-hydrogen`）、API キーを設定します。
2. 検索欄にフォーカスした状態で **スペースキーを長押し**（既定 350ms）して話し、スペースキーを離すと文字起こし後、検索バーのすぐ下に「入力された文」「この文を直接 AI に聞くボタン」「この内容に対して聞く検索欄」、その下に関連文（AI バックエンドまたはローカル類似度検索で探索・ランキング）が表示されます（短押しは通常のスペース入力、日本語IME変換中は妨害しません）。
3. 「この文を直接 AI に聞く」ボタン、または「この内容に対して聞く」入力欄から質問すると、見つかった関連文を引用番号 `[1]` 付きで参照しながら選択中の AI が直接回答します（`[1]` をクリックすると該当ノート・行へ移動）。
4. テキストで文章や質問を入力して検索欄右側の **AI ボタン（キラキラアイコン）** または **`Shift + Enter`** を押すことでも、同様に AI 関連検索・回答を実行できます。

### 内蔵ターミナル（Claude Code / シェル）

- リボン左側のターミナルアイコン、検索バー右端のターミナルアイコン、またはコマンドパレットの **Open Terminal** / **Open Claude Code in Terminal** から、Obsidian の右サイドバー内に対話ターミナル（Vault ルート基準）を開けます。
- 上部ツールバーの **Claude** / **Codex** ボタンからそれぞれの対話 CLI を起動できます（デスクトップ版 macOS / Linux 対応・PTY に `python3` を使用）。`claude` 内で音声入力を使う場合、長押し（Hold）で止まる環境では `/voice tap` に切り替えると安定します。

抜粋は約240文字を目安に各検索語を少なくとも1箇所表示します。長いフレーズや数式は途中で切らずに表示します。リンク先URLなど、整形で消える文字列に一致した場合は元のMarkdownも抜粋に使用します。

## データの扱い

通常のテキスト検索・キーワード抽出・類似度ランキングはすべてVault内（ローカル）で完結します。音声検索や AI 関連検索・質問を実行した場合のみ、選択したプロバイダまたはローカル CLI（OpenAI / Groq / Gemini API / ローカルWhisper CLI・サーバー / Claude CLI / Codex CLI / Gemini CLI）へ入力テキストや音声を処理させます。ノート本文を書き換える機能はありません。

段落インデックスはメモリ内に保持します。最近の検索語（最大6件）と音声検索の設定はプラグインの `data.json` に保存します。初期画面の「最近の検索」の「消去」から履歴を削除できます。APIキーを含む設定をVault同期・バックアップ対象に含めるかどうかは、ご利用環境の方針に合わせて管理してください。

## 開発

Node.js 22とnpmを使用します。

```sh
git clone https://github.com/HR0101/obsidian-enhanced-search.git
cd obsidian-enhanced-search
npm ci
npm test
npm run build
```

- `npm run dev`: 変更を監視してビルド
- `npm run typecheck`: TypeScriptの型チェック
- `npm test`: 単体テスト
- `npm run build`: 型チェックと本番用 `main.js` の生成

`main.js` は生成物のためGit管理から除外し、Releaseへ添付します。仕様は [SPEC.md](SPEC.md)、初期の実装計画は [PLAN.md](PLAN.md) を参照してください。未実装・未解決の内容は [KNOWN_ISSUES.md](KNOWN_ISSUES.md) に記載しています。

不具合報告には、Obsidianのバージョン・OS・検索語・問題を再現できる最小限のMarkdown例を添えてください。個人情報や非公開ノート本文を含めないようにしてください。Pull Requestも歓迎します。

## ライセンス

[MIT License](LICENSE) — Copyright (c) 2026 HR0101
