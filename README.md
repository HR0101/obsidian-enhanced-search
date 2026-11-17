# Enhanced Paragraph Search

Search Obsidian paragraphs using multiple words in any order, with exclusion, phrase matching, and NFKC normalization.

同じ段落に含まれる複数の単語を、語順や全角・半角の違いを気にせず検索するObsidianプラグインです。

**現在は初期開発版（0.1.0）です。** 大規模Vaultでのメモリ消費や編集中のキャッシュ更新などに[既知の課題](KNOWN_ISSUES.md)があります。

## 機能

- 空行で区切られた段落単位のAND検索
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

抜粋は約240文字を目安に各検索語を少なくとも1箇所表示します。長いフレーズや数式は途中で切らずに表示します。リンク先URLなど、整形で消える文字列に一致した場合は元のMarkdownも抜粋に使用します。

## データの扱い

検索はVault内で完結し、このプラグインから外部へのネットワーク送信は行いません。ノート本文を書き換える機能はありません。

段落インデックスはメモリ内に保持します。最近の検索語は最大6件、プラグインの `data.json` に保存します。初期画面の「最近の検索」の「消去」から削除できます。Vaultの同期やバックアップを使用する場合、この設定ファイルも対象になることがあります。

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
