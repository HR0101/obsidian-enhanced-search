import { describe, expect, it } from "vitest";
import { formatMarkdownForDisplay } from "../src/core/markdownFormatter";

describe("formatMarkdownForDisplay", () => {
  it("見出し・引用・箇条書き・タスクリストのMarkdown記号を見やすい文章へ変換する", () => {
    const md = [
      "## 今日のタスク",
      "> 重要なメモです",
      "- 買い物をする",
      "- [ ] 資料を作成する",
      "- [x] メールを返信する",
    ].join("\n");

    expect(formatMarkdownForDisplay(md)).toBe(
      [
        "今日のタスク",
        "重要なメモです",
        "• 買い物をする",
        "☐ 資料を作成する",
        "☑ メールを返信する",
      ].join("\n")
    );
  });

  it("太字・斜体・取り消し線・蛍光ペン・インラインコードの装飾記号を除去する", () => {
    const md =
      "**太字**と__太字2__と*斜体*と_斜体2_と~~取消~~と==強調==と`code`";
    expect(formatMarkdownForDisplay(md)).toBe(
      "太字と太字2と斜体と斜体2と取消と強調とcode"
    );
  });

  it("snake_case のような英数字内のアンダースコアは削除しない", () => {
    const md = "変数名 my_var_name と _強調テキスト_ を確認";
    expect(formatMarkdownForDisplay(md)).toBe(
      "変数名 my_var_name と 強調テキスト を確認"
    );
  });

  it("WikiリンクとMarkdownリンクを表示テキストだけに変換する", () => {
    const md =
      "詳細は[[設計メモ|こちら]]と[[手順書#導入]]と[公式サイト](https://obsidian.md/help)を参照";
    expect(formatMarkdownForDisplay(md)).toBe(
      "詳細はこちらと手順書 > 導入と公式サイトを参照"
    );
  });

  it("リンクURL内の括弧ネストや検索対象以外のコメント・画像記法を整形する", () => {
    const md =
      "記事[Wiki](https://en.wikipedia.org/wiki/Markdown_(markup))と![図](a.png)![[photo.png|300]]%%非表示メモ%%のまとめ";
    expect(formatMarkdownForDisplay(md)).toBe(
      "記事Wikiと図[photo.png]のまとめ"
    );
  });

  it("文中のハッシュタグ(#タグ)は消さずに保持する", () => {
    const md = "# 見出しタイトル\n本文中の #obsidian タグを保持";
    expect(formatMarkdownForDisplay(md)).toBe(
      "見出しタイトル\n本文中の #obsidian タグを保持"
    );
  });

  it("コールアウト記法やMarkdownテーブル区切りを見やすく整える", () => {
    const md = [
      "> [!note] 補足情報",
      "> 内容テキスト",
    ].join("\n");
    expect(formatMarkdownForDisplay(md)).toBe("補足情報\n内容テキスト");

    const table = [
      "| 項目 | 状態 |",
      "| --- | --- |",
      "| 検索 | 完了 |",
    ].join("\n");
    expect(formatMarkdownForDisplay(table)).toBe("項目 | 状態\n検索 | 完了");
  });

  it("LaTeX数式 ($...$ / $$...$$) 内の _ や * や \\ を誤って消さない", () => {
    const md =
      "- **読み取れること**: $\\sqrt{2E_i/T}$ と $s_1 * s_2$ と $_x + _y$ を確認。";
    expect(formatMarkdownForDisplay(md)).toBe(
      "• 読み取れること: $\\sqrt{2E_i/T}$ と $s_1 * s_2$ と $_x + _y$ を確認。"
    );
  });

  it("インラインコード内のリンク・数式・コメント・太字記号を誤変換しない", () => {
    const md =
      "例: `[[ページ]]` や `[a](b)` や `**bold**` や `$100` や `%%keep%%` と **通常太字**";
    expect(formatMarkdownForDisplay(md)).toBe(
      "例: [[ページ]] や [a](b) や **bold** や $100 や %%keep%% と 通常太字"
    );
  });

  it("折りたたみコールアウト(+/-)・自動リンク・<br>・画像埋め込みを適切に整形する", () => {
    const md = [
      "> [!warning]+ 注意事項",
      "> 詳細は <https://example.com> を参照<br>改行後の文",
      "![[図3.11.png]]",
    ].join("\n");

    expect(formatMarkdownForDisplay(md)).toBe(
      [
        "注意事項",
        "詳細は https://example.com を参照",
        "改行後の文",
        "[図3.11.png]",
      ].join("\n")
    );
  });
});
