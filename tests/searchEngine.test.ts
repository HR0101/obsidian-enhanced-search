import { describe, expect, it } from "vitest";
import { parseParagraphs } from "../src/core/paragraphParser";
import { parseQuery } from "../src/core/queryParser";
import { searchDocuments } from "../src/core/searchEngine";
import type { IndexedDocument } from "../src/core/types";

function makeDoc(filePath: string, mtime: number, content: string): IndexedDocument {
  const parts = filePath.split("/");
  const fileName = parts[parts.length - 1] ?? filePath;
  return {
    filePath,
    fileName,
    mtime,
    paragraphs: parseParagraphs(content),
  };
}

describe("searchDocuments", () => {
  it("同じ段落内の語順不問AND検索にヒットし、別段落にある場合はヒットしない", () => {
    const docs = [
      makeDoc(
        "notes/a.md",
        100,
        [
          "Obsidianの標準検索でﾌﾟﾗｸﾞｲﾝを簡単に探したい。",
          "",
          "Obsidianだけの段落。",
          "",
          "プラグインだけの段落。",
        ].join("\n")
      ),
    ];

    const res = searchDocuments(docs, parseQuery("プラグイン obsidian"));
    expect(res.queryStatus).toBe("valid");
    expect(res.totalMatchingFiles).toBe(1);
    expect(res.totalMatchingParagraphs).toBe(1);

    const match = res.groups[0]?.matches[0];
    expect(match?.startLine).toBe(0);
    // 'Obsidian' と 'ﾌﾟﾗｸﾞｲﾝ' の両方がハイライト範囲に含まれる
    const highlightedTexts = match?.highlightRanges.map((r) =>
      match.snippet.slice(r.start, r.end)
    );
    expect(highlightedTexts).toEqual(["Obsidian", "ﾌﾟﾗｸﾞｲﾝ"]);
  });

  it("除外検索 (-単語) とフレーズ検索 (\"...\") を正しく評価する", () => {
    const docs = [
      makeDoc(
        "notes/b.md",
        200,
        [
          "Obsidianの検索機能を改善する。モバイル対応は不要。",
          "",
          "Obsidianの検索機能を改善する。デスクトップ版向け。",
        ].join("\n")
      ),
    ];

    const res1 = searchDocuments(docs, parseQuery("obsidian -モバイル"));
    expect(res1.totalMatchingParagraphs).toBe(1);
    expect(res1.groups[0]?.matches[0]?.startLine).toBe(2);

    const res2 = searchDocuments(docs, parseQuery('"検索機能を改善"'));
    expect(res2.totalMatchingParagraphs).toBe(2);

    const res3 = searchDocuments(docs, parseQuery('"obsidian 改善"'));
    expect(res3.totalMatchingParagraphs).toBe(0);
  });

  it("YAMLフロントマターやコードブロック内にはヒットしない", () => {
    const docs = [
      makeDoc(
        "notes/code.md",
        100,
        [
          "---",
          "keywords: obsidian プラグイン",
          "---",
          "",
          "```ts",
          "// obsidian プラグイン",
          "```",
          "",
          "本文の obsidian と プラグイン",
        ].join("\n")
      ),
    ];

    const res = searchDocuments(docs, parseQuery("obsidian プラグイン"));
    expect(res.totalMatchingParagraphs).toBe(1);
    expect(res.groups[0]?.matches[0]?.startLine).toBe(8);
  });

  it("重なり合うハイライト範囲を統合し、ソート順（件数降順 -> mtime降順）を守る", () => {
    const docs = [
      makeDoc("a.md", 500, "検索機能を確認"),
      makeDoc("b.md", 100, "検索する\n\n検索する"),
      makeDoc("c.md", 300, "検索する\n\n検索する"),
    ];

    const res = searchDocuments(docs, parseQuery("検索 検索機能"));
    expect(res.totalMatchingParagraphs).toBe(1);
    expect(res.groups[0]?.matches[0]?.highlightRanges).toEqual([{ start: 0, end: 4 }]);

    const resOrder = searchDocuments(docs, parseQuery("検索"));
    expect(resOrder.groups.map((g) => g.filePath)).toEqual(["c.md", "b.md", "a.md"]);
  });

  it("maxResults 上限で表示件数を切り詰め、isTruncated と全ヒット数を維持する", () => {
    const content = Array.from({ length: 10 }, (_, i) => `検索対象${i}`).join("\n\n");
    const docs = [makeDoc("many.md", 100, content)];

    const res = searchDocuments(docs, parseQuery("検索"), { maxResults: 3 });
    expect(res.totalMatchingParagraphs).toBe(10);
    expect(res.displayedParagraphs).toBe(3);
    expect(res.isTruncated).toBe(true);
    expect(res.groups[0]?.totalMatchesInFile).toBe(10);
    expect(res.groups[0]?.matches).toHaveLength(3);
  });

  it("長い段落は最初のハイライト位置周辺を切り出して前後省略し、ハイライト座標も補正する", () => {
    const prefix = "あ".repeat(120);
    const suffix = "い".repeat(120);
    const docs = [makeDoc("long.md", 100, `${prefix}ターゲット語${suffix}`)];

    const res = searchDocuments(docs, parseQuery("ターゲット語"), { maxSnippetLength: 100 });
    const match = res.groups[0]?.matches[0];
    expect(match).toBeDefined();
    expect(match!.snippet.startsWith("...")).toBe(true);
    expect(match!.snippet.endsWith("...")).toBe(true);
    expect(match!.highlightRanges).toHaveLength(1);
    const r = match!.highlightRanges[0]!;
    expect(match!.snippet.slice(r.start, r.end)).toBe("ターゲット語");
  });

  it("長い段落で離れている全検索語の周辺を省略付きで表示する", () => {
    const docs = [makeDoc("distant.md", 100,
      `先頭語${"あ".repeat(500)}中間語${"い".repeat(500)}末尾語`)];
    const res = searchDocuments(docs, parseQuery("末尾語 先頭語 中間語"), {
      maxSnippetLength: 120,
    });
    const match = res.groups[0]!.matches[0]!;
    expect(match.snippet).toContain("...");
    expect(match.snippet.length).toBeLessThanOrEqual(132);
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual(["先頭語", "中間語", "末尾語"]);
  });

  it("近い検索語は後方の語も含む1つの連続した抜粋にする", () => {
    const docs = [makeDoc("nearby.md", 100,
      `${"あ".repeat(150)}先頭語${"い".repeat(75)}末尾語${"う".repeat(150)}`)];
    const res = searchDocuments(docs, parseQuery("先頭語 末尾語"), {
      maxSnippetLength: 100,
    });
    const match = res.groups[0]!.matches[0]!;
    expect(match.snippet).toContain(`先頭語${"い".repeat(75)}末尾語`);
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual(["先頭語", "末尾語"]);
  });

  it("表示予算より長い検索フレーズも途中で切らない", () => {
    const phrase = "長い検索フレーズ".repeat(10);
    const docs = [makeDoc("phrase.md", 100, `前置き${phrase}後書き`)];
    const res = searchDocuments(docs, parseQuery(`"${phrase}"`), {
      maxSnippetLength: 20,
    });
    const match = res.groups[0]!.matches[0]!;
    expect(match.snippet).toContain(phrase);
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual([phrase]);
  });

  it("離れた検索語の抜粋でもNFKCの原文位置と絵文字を維持する", () => {
    const docs = [makeDoc("normalized.md", 100,
      `ＯＢＳＩＤＩＡＮ${"🔍".repeat(150)}ﾌﾟﾗｸﾞｲﾝ${"🔍".repeat(150)}㍻`)];
    const res = searchDocuments(docs, parseQuery("obsidian プラグイン 平成"), {
      maxSnippetLength: 61,
    });
    const match = res.groups[0]!.matches[0]!;
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual(["ＯＢＳＩＤＩＡＮ", "ﾌﾟﾗｸﾞｲﾝ", "㍻"]);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
      .test(match.snippet)).toBe(false);
  });

  it("離れた数式内の検索語を表示し数式を途中で切断しない", () => {
    const math = "$Q(\\sqrt{E_d/2N_0})=Q(\\sqrt{3})$";
    const docs = [makeDoc("distant-math.md", 100,
      `図3.11${"あ".repeat(500)}${math}${"い".repeat(100)}`)];
    const res = searchDocuments(docs, parseQuery("図3.11 E_d"), {
      maxSnippetLength: 40,
    });
    const match = res.groups[0]!.matches[0]!;
    expect(match.snippet).toContain(math);
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual(["図3.11", "E_d"]);
  });

  it("URLやWikiリンク先で一致した語が整形で消える場合は原文を表示する", () => {
    const docs = [makeDoc("links.md", 100,
      "説明 [公式資料](https://example.com) と [[設計書|こちら]]")];
    const res = searchDocuments(docs, parseQuery("説明 example.com 設計書"));
    const match = res.groups[0]!.matches[0]!;
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual(["説明", "example.com", "設計書"]);
  });

  it("整形後だけ一致する語と原文だけ一致する語も両方表示する", () => {
    const docs = [makeDoc("mixed.md", 100,
      `**Ob**sidian${"あ".repeat(500)}[公式資料](https://example.com)`)];
    const res = searchDocuments(docs, parseQuery("obsidian example.com"), {
      maxSnippetLength: 100,
    });
    const match = res.groups[0]!.matches[0]!;
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual(["Obsidian", "example.com"]);
  });

  it("重なる検索語の抜粋を重複させずすべての語を表示する", () => {
    const docs = [makeDoc("overlap.md", 100,
      `検索機能${"あ".repeat(500)}検索結果`)];
    const res = searchDocuments(docs, parseQuery("検索 検索機能 検索結果"), {
      maxSnippetLength: 60,
    });
    const match = res.groups[0]!.matches[0]!;
    expect(match.highlightRanges.map((r) => match.snippet.slice(r.start, r.end)))
      .toEqual(["検索機能", "検索結果"]);
    expect(match.snippet.split("検索機能")).toHaveLength(2);
  });

  it("正規表現メタ文字を含む入力でもReDoSや例外を起こさずリテラル一致する", () => {
    const docs = [makeDoc("regex.md", 100, "テスト ((a+)+)+ [foo] .*?")];
    const res = searchDocuments(docs, parseQuery("((a+)+)+ [foo]"));
    expect(res.totalMatchingParagraphs).toBe(1);
  });

  it("サロゲートペア絵文字を含む長文スニペット切り詰めでも不正なサロゲート片割れを生まない", () => {
    const emojis = "🔍".repeat(60);
    const docs = [makeDoc("emoji.md", 100, `${emojis}ターゲット${emojis}`)];
    const res = searchDocuments(docs, parseQuery("ターゲット"), { maxSnippetLength: 31 });
    const snippet = res.groups[0]?.matches[0]?.snippet ?? "";
    expect(snippet).toContain("ターゲット");
    const hasLoneSurrogate =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        snippet
      );
    expect(hasLoneSurrogate).toBe(false);
  });

  it("HTMLタグを含むテキストでも文字列のまま安全に検索・ハイライト座標算出する", () => {
    const docs = [makeDoc("xss.md", 100, "<script>alert(1)</script> 検索テスト")];
    const res = searchDocuments(docs, parseQuery("<script> テスト"));
    expect(res.totalMatchingParagraphs).toBe(1);
    const match = res.groups[0]?.matches[0];
    expect(match?.highlightRanges.map((r) => match.snippet.slice(r.start, r.end))).toEqual([
      "<script>",
      "テスト",
    ]);
  });

  it("Markdown装飾を除去した見やすい文章で表示しつつ正確にハイライトする", () => {
    const docs = [
      makeDoc(
        "md.md",
        100,
        [
          "## **Ob**sidian 改善メモ",
          "- [ ] [[設計書|新しい検索機能]] を [ドキュメント](https://example.com) にまとめる",
        ].join("\n")
      ),
    ];

    const res = searchDocuments(docs, parseQuery("obsidian 検索機能"));
    expect(res.totalMatchingParagraphs).toBe(1);
    const match = res.groups[0]?.matches[0];
    expect(match?.snippet).toBe(
      "Obsidian 改善メモ\n☐ 新しい検索機能 を ドキュメント にまとめる"
    );
    expect(
      match?.highlightRanges.map((r) => match.snippet.slice(r.start, r.end))
    ).toEqual(["Obsidian", "検索機能"]);
  });

  it("スコープフィルタ (vault / folder / file) とソート順 (relevance / mtime) を切り替えられる", () => {
    const docs = [
      makeDoc("work/sub/a.md", 300, "検索対象"),
      makeDoc("work/b.md", 100, "検索対象\n\n検索対象"),
      makeDoc("personal/c.md", 500, "検索対象\n\n検索対象\n\n検索対象"),
    ];

    // mtime降順
    const byMtime = searchDocuments(docs, parseQuery("検索対象"), {
      sortBy: "mtime",
    });
    expect(byMtime.groups.map((g) => g.filePath)).toEqual([
      "personal/c.md",
      "work/sub/a.md",
      "work/b.md",
    ]);

    // folderフィルタ (work配下)
    const byFolder = searchDocuments(docs, parseQuery("検索対象"), {
      pathFilter: { mode: "folder", activeFolderPath: "work" },
    });
    expect(byFolder.groups.map((g) => g.filePath)).toEqual([
      "work/b.md",
      "work/sub/a.md",
    ]);

    // fileフィルタ
    const byFile = searchDocuments(docs, parseQuery("検索対象"), {
      pathFilter: { mode: "file", activeFilePath: "work/sub/a.md" },
    });
    expect(byFile.groups.map((g) => g.filePath)).toEqual(["work/sub/a.md"]);
  });

  it("数式を含む実例ノートでもMarkdown整形後に全一致語のハイライト位置を正確に返す", () => {
    const docs = [
      makeDoc(
        "4.1-4.3.2.3.md",
        100,
        "- **読み取れること**: 二値（オンオフ変調）は $\\sqrt{2E/T}$ と 0。等確率なら平均エネルギーは $E/2$。信号点の距離は $\\sqrt E$ で、BPSK ($2\\sqrt E$) の半分。"
      ),
    ];

    const res = searchDocuments(docs, parseQuery("PSK 信号点の距離"));
    expect(res.totalMatchingParagraphs).toBe(1);
    const match = res.groups[0]?.matches[0];
    expect(match?.snippet).toBe(
      "• 読み取れること: 二値（オンオフ変調）は $\\sqrt{2E/T}$ と 0。等確率なら平均エネルギーは $E/2$。信号点の距離は $\\sqrt E$ で、BPSK ($2\\sqrt E$) の半分。"
    );
    expect(
      match?.highlightRanges.map((r) => match.snippet.slice(r.start, r.end))
    ).toEqual(["信号点の距離", "PSK"]);
  });

  it("長文スニペット切り詰め時に数式 ($...$) の途中で切断しない", () => {
    const prefix = "図3.11 についての補足説明。";
    const filler = "あ".repeat(60);
    const math = "$Q(\\sqrt{E_d/2N_0})=Q(\\sqrt{3})$";
    const tail = "い".repeat(60);
    const docs = [makeDoc("math-cut.md", 100, `${prefix}${filler}${math}${tail}`)];

    const res = searchDocuments(docs, parseQuery("図3.11"), {
      maxSnippetLength: 90,
    });
    const snippet = res.groups[0]?.matches[0]?.snippet ?? "";
    // 閉じ $ が欠けた中途半端な数式にならないこと
    const dollarCount = (snippet.match(/\$/g) ?? []).length;
    expect(dollarCount % 2).toBe(0);
  });

  it("長いテーブルや連続箇条書きでは段落先頭ではなく実際に一致した行番号を返す", () => {
    const table = [
      "| 番号 | 内容 |",
      "| --- | --- |",
      "| A1 | 最初の行 |",
      "| B2 | 二番目の行 |",
      "| C3 | ここで図3.11と信号点の距離が一致 |",
    ].join("\n");
    const docs = [makeDoc("table.md", 100, table)];

    const res = searchDocuments(docs, parseQuery("図3.11 信号点の距離"));
    expect(res.totalMatchingParagraphs).toBe(1);
    expect(res.groups[0]?.matches[0]?.startLine).toBe(4);
  });
});
