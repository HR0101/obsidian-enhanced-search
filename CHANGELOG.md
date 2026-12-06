# Changelog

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
