import { describe, expect, it } from "vitest";
import { extractKeywordsFromSpeech } from "../src/core/keywordExtractor";
import { parseParagraphs } from "../src/core/paragraphParser";
import type { IndexedDocument } from "../src/core/types";

function makeDoc(filePath: string, content: string): IndexedDocument {
  const parts = filePath.split("/");
  return {
    filePath,
    fileName: parts[parts.length - 1] ?? filePath,
    mtime: 1000,
    paragraphs: parseParagraphs(content),
  };
}

describe("extractKeywordsFromSpeech", () => {
  it("自然な日本語発話から助詞・動詞語幹・フィラーを除き重要単語を抽出する", () => {
    const result = extractKeywordsFromSpeech(
      "この前書いたObsidianのプラグインで数式をハイライトする設計について知りたい"
    );

    const texts = result.keywords.map((k) => k.text);
    expect(texts).toContain("Obsidian");
    expect(texts).toContain("プラグイン");
    expect(texts).toContain("数式");
    expect(texts).toContain("ハイライト");
    expect(texts).toContain("設計");
    // 1文字漢字の動詞語幹や会話フィラーが混入しない
    expect(texts).not.toContain("書");
    expect(texts).not.toContain("知");
    expect(texts).not.toContain("この前");
    expect(texts).not.toContain("について");
    expect(result.queryString).toBe("Obsidian プラグイン 数式 ハイライト 設計");
  });

  it("カタカナ複合語・漢字接尾辞・技術識別子を適切に保持する", () => {
    const res1 = extractKeywordsFromSpeech(
      "ReactのuseEffectでクリーンアップ関数を書くときの注意点"
    );
    expect(res1.keywords.map((k) => k.text)).toEqual([
      "React",
      "useEffect",
      "クリーンアップ",
      "関数",
      "注意点",
    ]);

    const res2 = extractKeywordsFromSpeech(
      "Node.jsとUTF-8とC++のエラー404について"
    );
    const texts2 = res2.keywords.map((k) => k.text);
    expect(texts2).toContain("Node.js");
    expect(texts2).toContain("UTF-8");
    expect(texts2).toContain("C++");
    expect(texts2).toContain("エラー");
    expect(texts2).toContain("404");
  });

  it("1文字漢字の独立名詞は維持し、1文字漢字の動詞語幹は除外する", () => {
    const res = extractKeywordsFromSpeech("森の木が倒れた話について探したい");
    const texts = res.keywords.map((k) => k.text);
    expect(texts).toContain("森");
    expect(texts).toContain("木");
    expect(texts).not.toContain("探");
  });

  it("英語の発話からストップワードを除いたキーワードを抽出する", () => {
    const res = extractKeywordsFromSpeech(
      "How do I configure authentication tokens for AWS Cognito in my React app?"
    );
    const norms = res.keywords.map((k) => k.normalized);
    expect(norms).toContain("configure");
    expect(norms).toContain("authentication");
    expect(norms).toContain("tokens");
    expect(norms).toContain("aws");
    expect(norms).toContain("cognito");
    expect(norms).toContain("react");
    expect(norms).not.toContain("how");
    expect(norms).not.toContain("for");
    expect(norms).not.toContain("the");
  });

  it("Vault内のドキュメントを参照して存在する語や構成要素を優先する", () => {
    const docs = [
      makeDoc(
        "dev/db.md",
        [
          "## データベース移行",
          "",
          "PostgreSQLのマイグレーション前にバックアップを取り、スペースの空き容量に注意する。",
        ].join("\n")
      ),
    ];

    const res = extractKeywordsFromSpeech(
      "先週の会議で話したPostgreSQLのデータベース移行とスペースキーの注意点どこだっけ",
      { documents: docs, maxKeywords: 6 }
    );

    const texts = res.keywords.map((k) => k.text);
    expect(texts).toContain("PostgreSQL");
    expect(texts).toContain("データベース");
    expect(texts).toContain("移行");
    // Vault には「スペースキー」「注意点」ではなく「スペース」「注意」が存在するため構成要素へフォールバック
    expect(texts).toContain("スペース");
    expect(texts).toContain("注意");
    expect(res.keywords.some((k) => k.inVault)).toBe(true);
  });

  it("抽出語に先頭ハイフンや引用符を残さず安全なクエリ文字列を生成する", () => {
    const res = extractKeywordsFromSpeech('"-除外" みたいな "Obsidian" のテスト');
    expect(res.queryString.includes('"')).toBe(false);
    for (const kw of res.keywords) {
      expect(kw.text.startsWith("-")).toBe(false);
    }
  });

  it("空文字・空白のみ・maxKeywords 上限を安全に処理する", () => {
    expect(extractKeywordsFromSpeech("   ")).toEqual({
      rawTranscript: "",
      keywords: [],
      queryString: "",
    });

    const limited = extractKeywordsFromSpeech(
      "Obsidian TypeScript Vitest MathJax Markdown Highlight Parser Indexer",
      { maxKeywords: 3 }
    );
    expect(limited.keywords).toHaveLength(3);
  });
});
