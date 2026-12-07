# Changelog

## 0.5.1 — Open embedded terminal in right sidebar

- 内蔵ターミナルの標準表示位置をエディタ下部スプリットから **右サイドバー**（`workspace.getRightLeaf(false)`）に変更し、サイドバー幅に合わせてツールバーが折り返し・短縮表示されるように調整。

## 0.5.0 — Embedded interactive PTY terminal in Obsidian

- Obsidian 内に統合ターミナルペイン（`@xterm/xterm` + macOS/Linux Unix PTY バックエンド）を追加。リボンアイコン・検索バー右上のターミナルボタン・コマンドパレット（`Open Terminal` / `Open New Terminal Tab` / `Open Claude Code in Terminal`）から開けます。
- ツールバーのワンクリックボタンで Vault ルートから **Claude Code (`claude`)** や **Codex (`codex`)** を即座に起動可能。
- `Shift+Enter` 改行や日本語 IME、テーマ連動配色、URL クリック、Kitty Keyboard Protocol の問い合わせ・フラグ管理・イベント通知に対応。

## 0.4.0 — API-key-free AI CLI & local Whisper CLI backends

- 契約済みの AI CLI（**Claude Code CLI** `claude` / **Codex CLI** `codex` / **Gemini CLI** `gemini`）をプラグイン内から非対話モードで起動し、API キーなしで AI 関連文章検索・直接質問・追加質問を実行できる機能を追加（デスクトップ版 Obsidian 対応）。
- 音声文字起こしプロバイダに **ローカル Whisper CLI**（`whisper-cli` / `mlx_whisper` / `whisper` / `faster-whisper`）を追加し、OS 音声入力（`Fn` 2回 / `Win+H`）との組み合わせを含め完全 API キー不要での運用に対応。
- 設定画面にインストール済み CLI の自動検出ステータス、モデル／実行パス設定、および接続テストボタンを追加。
- 検索画面のラベルをバックエンド中立の「この文を直接 AI に聞く」「AI 回答」に更新し、中止・閉じる操作時の子プロセス強制中断（`AbortSignal`）を実装。

## 0.3.2 — Automatic retry & fallback for Gemini 503 high demand

- `gemini-4-hydrogen` / `gemini-3.5-transcribe` で HTTP 503（一時混雑）や 429 が返った際、自動リトライ後に代替モデル（`gemini-3.8-flash` → `gemini-3.5-flash-lite` → `gemini-2.5-flash`）へ自動切替する仕組みを追加。
- 代替モデルで応答した場合に AI バッジへ `モデル名 (混雑時代替)` を表示するように改善。

## 0.3.1 — Voice input layout & direct Gemini button

- 音声入力時の画面構成を「検索バー → 入力された文 → この文を直接 Gemini に聞くボタン＋その内容に対して聞く検索欄 → 関連文」の順に整理。
- 音声入力直後は `gemini-4-hydrogen` が関連文探索のみを高速に行い、直接 Gemini に聞きたい場合や内容へ追加質問したい場合にのみ回答を生成・表示するように変更。

## 0.3.0 — Gemini 3.5 Transcribe + Gemini 4 Hydrogen AI search & Q&A

- Gemini Interactions API (`/v1beta/interactions`) に対応し、`gemini-3.5-transcribe` による高精度文字起こしを既定モデルに追加。
- `gemini-4-hydrogen` による同義語展開・意味的段落ランキング・関連理由表示・引用番号付き回答生成を追加。
- 検索欄の AI ボタン／`Shift+Enter` からの文章検索・質問、および結果パネル内でのマルチターン追加質問（クリック可能な引用ジャンプ `[1]` 付き）を追加。
- 設定画面の Gemini モデル選択をプリセット選択＋カスタム自由入力 UI へ改善。

## 0.2.0 — Voice search & similarity ranking

- 検索欄でのスペースキー長押し（Push-to-Talk）およびマイクボタンによる音声検索を追加。
- 音声認識プロバイダ設定タブを追加（OpenAI / Groq / ローカルWhisperサーバー / Google Gemini API）。
- 日本語・英語対応のキーワード自動抽出と、抽出単語チップによる手動調整を追加。
- 完全AND一致しなくても近い内容の段落を関連度順で探せるローカル類似度検索（BM25・見出し一致・バイグラム類似度）と `完全AND` / `類似` 切替を追加。

## 0.1.0 — Initial preview

- 段落単位の語順不問AND検索、除外検索、フレーズ検索。
- 全半角・大文字小文字・半角カナの表記ゆれへの対応。
- ノート別の検索結果、ハイライト、該当行への移動。
- 検索範囲・並び順の切り替え、最近の検索履歴、数式の表示。
- 離れた検索語をすべて表示する抜粋と、整形で消える一致語の原文表示。
- MITライセンスによる初回OSS公開。

初期開発版です。[既知の課題](https://github.com/HR0101/obsidian-enhanced-search/blob/main/KNOWN_ISSUES.md)を確認してください。

### インストール

Releaseに添付された `main.js`、`manifest.json`、`styles.css` を、Vaultの `.obsidian/plugins/obsidian-enhanced-search/` に配置して有効化してください。
