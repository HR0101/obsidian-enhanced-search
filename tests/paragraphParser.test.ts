import { describe, expect, it } from "vitest";
import { parseParagraphs } from "../src/core/paragraphParser";

describe("parseParagraphs", () => {
  it("空行で区切られた段落を抽出し、0始まりの正確な行番号を保持する", () => {
    const md = [
      "段落1の1行目",
      "段落1の2行目",
      "",
      "   ",
      "段落2のテキスト",
    ].join("\n");

    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(2);

    expect(paragraphs[0]?.startLine).toBe(0);
    expect(paragraphs[0]?.endLine).toBe(1);
    expect(paragraphs[0]?.rawText).toBe("段落1の1行目\n段落1の2行目");
    expect(paragraphs[0]?.searchableText).toBe("段落1の1行目 段落1の2行目");

    expect(paragraphs[1]?.startLine).toBe(4);
    expect(paragraphs[1]?.endLine).toBe(4);
    expect(paragraphs[1]?.rawText).toBe("段落2のテキスト");
  });

  it("先頭のYAMLフロントマターを除外しつつ、後続段落の行番号を維持する", () => {
    const md = [
      "---",
      "title: テストノート",
      "tags: [obsidian, search]",
      "---",
      "",
      "本文の最初の段落",
    ].join("\n");

    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.startLine).toBe(5);
    expect(paragraphs[0]?.rawText).toBe("本文の最初の段落");
  });

  it("閉じ記号のない先頭 --- はフロントマターとして誤除外せず本文扱いする", () => {
    const md = [
      "---",
      "これは普通の水平線の下の本文",
    ].join("\n");

    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.startLine).toBe(0);
  });

  it("バッククォートやチルダのフェンスドコードブロックを除外し、行番号を正確に保つ", () => {
    const md = [
      "導入テキスト",
      "",
      "```ts",
      "const secret = 'exclude me';",
      "",
      "const secondLine = 1;",
      "```",
      "",
      "~~~python",
      "print('hello')",
      "~~~",
      "コード直後の段落",
    ].join("\n");

    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.rawText).toBe("導入テキスト");
    expect(paragraphs[0]?.startLine).toBe(0);
    expect(paragraphs[1]?.rawText).toBe("コード直後の段落");
    expect(paragraphs[1]?.startLine).toBe(11);
  });

  it("1行内のインラインコード(```code```)はコードブロック開始と誤認しない", () => {
    const md = "文中に ```inline``` がある段落";
    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.rawText).toBe(md);
  });

  it("CRLF改行でも文字ズレなく段落パースする", () => {
    const md = "---\r\na: 1\r\n---\r\n段落A\r\n2行目";
    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.startLine).toBe(3);
    expect(paragraphs[0]?.searchableText).toBe("段落A 2行目");
  });

  it("... で閉じるYAMLフロントマターも正しく除外する", () => {
    const md = ["---", "title: test", "...", "本文行"].join("\n");
    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.startLine).toBe(3);
    expect(paragraphs[0]?.rawText).toBe("本文行");
  });

  it("直前のMarkdown見出しを段落に紐付け、コードブロック内の # コメントは誤認しない", () => {
    const md = [
      "# 大見出し",
      "",
      "最初の段落",
      "",
      "```python",
      "# Python comment should not be heading",
      "```",
      "",
      "## **設計**のポイント",
      "",
      "設計に関する本文",
    ].join("\n");

    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(4);
    expect(paragraphs[0]?.heading).toBeUndefined();
    expect(paragraphs[1]?.heading).toBe("大見出し");
    expect(paragraphs[2]?.rawText).toBe("## **設計**のポイント");
    expect(paragraphs[2]?.heading).toBe("大見出し");
    expect(paragraphs[3]?.heading).toBe("設計のポイント");
  });

  it("コメントだけ・水平線だけなど表示文字が空になる段落は除外する", () => {
    const md = [
      "---",
      "",
      "%% 非表示コメント %%",
      "",
      "有効な本文",
    ].join("\n");

    const paragraphs = parseParagraphs(md);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.startLine).toBe(4);
    expect(paragraphs[0]?.rawText).toBe("有効な本文");
  });
});
