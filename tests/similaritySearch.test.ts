import { describe, expect, it } from "vitest";
import { extractKeywordsFromSpeech } from "../src/core/keywordExtractor";
import { parseParagraphs } from "../src/core/paragraphParser";
import { parseQuery } from "../src/core/queryParser";
import { searchDocuments } from "../src/core/searchEngine";
import type { IndexedDocument } from "../src/core/types";

function makeDoc(filePath: string, mtime: number, content: string): IndexedDocument {
  const parts = filePath.split("/");
  return {
    filePath,
    fileName: parts[parts.length - 1] ?? filePath,
    mtime,
    paragraphs: parseParagraphs(content),
  };
}

describe("searchDocuments (mode: similar)", () => {
  it("完全ANDで0件になる複数キーワードでも一致数の多い近い段落を上位表示する", () => {
    const docs = [
      makeDoc(
        "notes/migration.md",
        200,
        [
          "## データベース移行",
          "",
          "PostgreSQLのバックアップを取得してからスキーマ移行の手順を実施する。",
          "",
          "関係ない買い物のメモ：牛乳とパンを買う。",
        ].join("\n")
      ),
      makeDoc(
        "notes/meeting.md",
        300,
        [
          "定例会議で次回のリリース予定を共有した。",
        ].join("\n")
      ),
    ];

    const query = parseQuery("会議 データベース 移行 手順");
    // 通常ANDモードでは 4語すべてを含む段落がないため 0件
    expect(searchDocuments(docs, query, { mode: "exact" }).totalMatchingParagraphs).toBe(0);

    // 類似検索モードではデータベース・移行・手順に一致する段落が1位になる
    const res = searchDocuments(docs, query, { mode: "similar" });
    expect(res.mode).toBe("similar");
    expect(res.totalMatchingParagraphs).toBeGreaterThanOrEqual(2);
    expect(res.groups[0]?.filePath).toBe("notes/migration.md");

    const topMatch = res.groups[0]?.matches[0];
    expect(topMatch?.snippet).toContain("PostgreSQL");
    expect(topMatch?.matchedKeywords).toContain("データベース");
    expect(topMatch?.matchedKeywords).toContain("移行");
    expect(topMatch?.matchedKeywords).toContain("手順");
    expect(topMatch?.matchedInHeading).toBe(true);
    expect((topMatch?.headingHighlightRanges?.length ?? 0)).toBeGreaterThan(0);
    expect(topMatch?.similarityScore).toBeGreaterThan(50);

    // 無関係な段落はヒットしない
    const allSnippets = res.groups.flatMap((g) => g.matches.map((m) => m.snippet));
    expect(allSnippets.some((s) => s.includes("牛乳"))).toBe(false);
  });

  it("複合語の表記ゆれ（移行手順 ↔ 移行の手順）をバイグラム類似度で拾いハイライトする", () => {
    const docs = [
      makeDoc(
        "notes/ops.md",
        100,
        "本番環境での移行の手順を事前にリハーサルしておく。"
      ),
    ];

    const res = searchDocuments(docs, parseQuery("移行手順"), { mode: "similar" });
    expect(res.totalMatchingParagraphs).toBe(1);
    const match = res.groups[0]?.matches[0];
    expect(match?.matchedKeywords).toEqual(["移行手順"]);
    const highlighted = match?.highlightRanges.map((r) =>
      match.snippet.slice(r.start, r.end)
    );
    expect(highlighted).toContain("移行");
    expect(highlighted).toContain("手順");
  });

  it("希少語（高IDF）の一致を高頻度語のみの一致より上位に評価する", () => {
    const docs = [
      makeDoc(
        "notes/generic1.md",
        100,
        "設定を確認する。設定を変更する。設定を保存する。"
      ),
      makeDoc(
        "notes/generic2.md",
        100,
        "初期設定のメモ。"
      ),
      makeDoc(
        "notes/generic3.md",
        100,
        "環境設定の一覧。"
      ),
      makeDoc(
        "notes/math.md",
        100,
        "MathJaxのレンダリング設定と数式ハイライトの実装メモ。"
      ),
    ];

    const res = searchDocuments(docs, parseQuery("MathJax 設定"), { mode: "similar" });
    expect(res.groups[0]?.filePath).toBe("notes/math.md");
    expect(res.groups[0]?.matches[0]?.similarityScore).toBeGreaterThan(
      res.groups[1]?.matches[0]?.similarityScore ?? 0
    );
  });

  it("類似検索でも -除外語 と pathFilter を厳密に尊重する", () => {
    const docs = [
      makeDoc("work/a.md", 100, "Obsidianのプラグイン設計（モバイル版）"),
      makeDoc("work/b.md", 100, "Obsidianのプラグイン設計（デスクトップ版）"),
      makeDoc("personal/c.md", 100, "Obsidianのプラグイン設計アイデア"),
    ];

    const res = searchDocuments(docs, parseQuery("Obsidian プラグイン -モバイル"), {
      mode: "similar",
      pathFilter: { mode: "folder", activeFolderPath: "work" },
    });

    expect(res.totalMatchingFiles).toBe(1);
    expect(res.groups[0]?.filePath).toBe("work/b.md");
  });

  it("音声テキスト抽出から類似検索までの一連パイプラインで最も近い段落を発見できる", () => {
    const docs = [
      makeDoc(
        "dev/search-design.md",
        500,
        [
          "## 数式ハイライト設計",
          "",
          "ObsidianプラグインでLaTeX数式と通常テキストを分割し、MathJax描画後もハイライトを維持する。",
          "",
          "## ビルド手順",
          "",
          "esbuildを使ってmain.jsへバンドルする。",
        ].join("\n")
      ),
      makeDoc(
        "dev/diary.md",
        600,
        "今日はプラグインのアイコン色を微調整した。"
      ),
    ];

    const extracted = extractKeywordsFromSpeech(
      "この前書いたObsidianのプラグインで数式をハイライトする設計について知りたい",
      { documents: docs }
    );
    const parsed = parseQuery(extracted.queryString);
    const res = searchDocuments(docs, parsed, { mode: "similar" });

    expect(res.groups[0]?.filePath).toBe("dev/search-design.md");
    expect(res.groups[0]?.matches[0]?.snippet).toContain("MathJax");
  });
});
