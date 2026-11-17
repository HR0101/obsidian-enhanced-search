# 実装計画書: Obsidian Enhanced Search (`PLAN.md`)

## 1. 開発方針・アーキテクチャ原則 (型#51, #52, #54, #81, #85)
- **仕様駆動 & TDD**: [SPEC.md](SPEC.md) の仕様を正とし、検索のコアロジックは **Obsidian API に依存しない純粋な TypeScript モジュール (`src/core/`)** として切り出す。
- **テストファースト**: コアモジュール（正規化・クエリ解析・段落分割・マッチング）は実装前に Vitest による単体テストを書き、境界値・エッジケース・日本語表記ゆれを網羅する。
- **厳格な品質ゲート (DoD)**:
  1. `npx tsc --noEmit`（TypeScript strict 型チェック）がエラー 0 件で通過すること
  2. `npm test`（Vitest 単体テスト全件）がすべてパスすること
  3. `npm run build`（`esbuild` による `main.js` 生成）がエラーなく完了すること

---

## 2. 推奨ディレクトリ構成 (型#53 作業分割)

```text
obsidian-enhanced-search/
├── manifest.json                 # Obsidianプラグイン定義
├── package.json                  # 依存関係・スクリプト (build, dev, test, typecheck)
├── tsconfig.json                 # TypeScript設定 (strict: true)
├── esbuild.config.mjs            # Obsidian公式テンプレート準拠のバンドル設定
├── vitest.config.ts              # 単体テスト設定
├── styles.css                    # サイドパネル・ハイライト・状態表示用スタイル
├── SPEC.md                       # 仕様書
├── PLAN.md                       # 本実装計画書
├── src/
│   ├── main.ts                   # プラグインエントリーポイント (View登録, Command, Ribbon)
│   ├── core/                     # 【Obsidian非依存】純粋TypeScriptコア層
│   │   ├── types.ts              # 共通型定義 (ParsedQuery, ParagraphEntry, SearchHit 等)
│   │   ├── normalizer.ts         # NFKC正規化 & 原文インデックスマッピング
│   │   ├── queryParser.ts        # クエリ解析 (AND / -除外 / "フレーズ" / バリデーション)
│   │   ├── paragraphParser.ts    # Markdown解析 (YAML/コードブロック除外・空行区切り段落)
│   │   └── searchEngine.ts       # マッチング・ハイライト範囲計算・スニペット生成・ソート
│   ├── vault/                    # Obsidian Vault連携層
│   │   └── paragraphIndex.ts     # インメモリキャッシュ構築・バッチ読込・イベント差分更新
│   └── ui/                       # Obsidian UI層
│       └── searchView.ts         # ItemView サイドパネル・デバウンス・DOM構築・行ジャンプ
└── tests/                        # 単体テスト群 (Vitest)
    ├── normalizer.test.ts
    ├── queryParser.test.ts
    ├── paragraphParser.test.ts
    └── searchEngine.test.ts
```

---

## 3. 段階的マイルストーンと依存関係 (型#55, #70, #71)

### Phase 1: プロジェクト基盤・ツールチェーン構築
**ゴール**: ビルド・型チェック・テストが空のテストケースで正常に動く状態を作る。
- [ ] `package.json` 作成（`obsidian`, `typescript`, `esbuild`, `vitest`, `@types/node` 等）
- [ ] `tsconfig.json` (`strict: true`, `noImplicitAny: true`, `strictNullChecks: true`) 作成
- [ ] `esbuild.config.mjs`（本番ビルドとウォッチモード、Obsidian外部依存の `external` 指定）作成
- [ ] `manifest.json`（`id: "obsidian-enhanced-search"`, `isDesktopOnly: false` または対象方針に従う設定）作成
- [ ] `vitest.config.ts` 作成、ダミーテストと `tsc --noEmit` の疎通確認

### Phase 2: コア検索ロジックの TDD 実装 (`src/core/`)
**ゴール**: Obsidianを起動せずとも検索アルゴリズムの正当性が100%テストで証明される状態。
1. **`normalizer.ts` + `normalizer.test.ts`**
   - NFKC正規化 + 小文字化
   - 1文字（サロゲートペア含むコードポイント）単位の正規化と原文オフセット配列生成（半角カナ濁点結合 `ｶﾞ`→`が` 等の長さ変化でもハイライト位置がズレないことをテスト）
2. **`queryParser.ts` + `queryParser.test.ts`**
   - スペース（半角/全角）区切り、`"-除外"`、`'"フレーズ"'`、`'-"除外フレーズ"'` の解析
   - エッジケーステスト：空文字、空白のみ、未閉じクォート、単独の `-`、除外語のみ（バリデーションフラグ返却）
3. **`paragraphParser.ts` + `paragraphParser.test.ts`**
   - YAMLフロントマター除外と、その後ろの正確な `startLine`（0-indexed）維持テスト
   - バッククォート／チルダのフェンスドコードブロック除外（未閉じ含む）と行番号維持テスト
   - 空行（スペースのみ行含む）での段落分割、見出し・改行入り段落の結合仕様テスト
4. **`searchEngine.ts` + `searchEngine.test.ts`**
   - 語順不問AND判定、除外判定、フレーズ連続判定（すべて正規表現を使わず `indexOf` ベース）
   - ハイライト用レンジ配列の算出＆マージ（重複範囲の統合）
   - 長文段落のスニペットトリミング（最初の一致箇所周辺を残す）
   - 200件上限、ノート単位グループ化＆ソート順（ヒット件数降順 → mtime降順）テスト

### Phase 3: Obsidian Vault キャッシュ層の実装 (`src/vault/paragraphIndex.ts`)
**ゴール**: Vault内のファイルを高速・安全にインデックス化し、ノート編集に自動追従する。
- [ ] バッチ読込（例: 30ファイルずつチャンク分割して `app.vault.cachedRead` 実行）によるUIスレッド非占有インデックス構築
- [ ] `modify` / `delete` / `rename` / `create` イベントに応じた単一ファイル単位のキャッシュ無効化・再パース
- [ ] 読み込み失敗時のスキップ＆エラー隔離処理

### Phase 4: サイドパネル UI & エディタジャンプ実装 (`src/ui/searchView.ts`, `src/main.ts`, `styles.css`)
**ゴール**: Obsidian上で実際に検索・ハイライト・行ジャンプが完結する状態。
- [ ] `ItemView` サブクラスの実装（ビュー登録、アイコン・タイトル設定）
- [ ] 入力欄 + クリアボタン + `300ms` デバウンス + `searchId` によるレースコンディション防止
- [ ] 初期状態 / 検索中 / 0件（空状態） / バリデーション警告 / 200件上限通知 の描画
- [ ] 安全なDOM API (`createEl`, `createSpan`) のみを用いたグループ表示・折りたたみ・`<mark>` ハイライト描画（`innerHTML` 禁止）
- [ ] クリック（現在ペイン）および `Cmd/Ctrl + クリック` / 中クリック（新規タブ）でのノートオープン＋ `editor.setCursor` / `editor.scrollIntoView` / 一時行ハイライト
- [ ] `styles.css` によるObsidian標準テーマ（ライト/ダーク両対応）準拠のスタイリング

### Phase 5: 統合チェック・受け入れ検収 (型#02, #96)
- [ ] `npx tsc --noEmit` 通過
- [ ] `npm test` 全テスト通過
- [ ] `npm run build` 通過（`main.js`, `manifest.json`, `styles.css` の出力確認）
- [ ] Obsidianのテスト用Vaultの `.obsidian/plugins/obsidian-enhanced-search/` へビルド成果物を配置し、`SPEC.md` 第6章の受け入れ条件 AC1〜AC7 を手動テスト

---

## 4. 完成の定義 (DoD: 型#02)
- [ ] [SPEC.md](SPEC.md) のすべての機能要件・非機能要件・セキュリティ要件を満たしていること
- [ ] 型チェック (`tsc --noEmit`)・単体テスト (`vitest`)・ビルド (`esbuild`) がすべてエラーなく通ること
- [ ] `innerHTML` 等の安全でないDOM操作や ReDoS リスクのある正規表現がコードベースに含まれていないこと
- [ ] プラグインのアンロード時にすべてのイベントリスナー・タイマーが確実に破棄されること
