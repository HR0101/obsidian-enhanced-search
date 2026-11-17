import { describe, expect, it } from "vitest";
import { findMathSpans, splitSnippetWithMath } from "../src/core/mathSegments";

describe("mathSegments", () => {
  it("インライン数式 ($...$) とディスプレイ数式 ($$...$$) を正確に抽出する", () => {
    const text = "値 $N_0=10^{-12}$ と式 $$E_b = \\int s_1^2 dt$$ の関係";
    const spans = findMathSpans(text);
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({
      source: "N_0=10^{-12}",
      display: false,
    });
    expect(text.slice(spans[0]!.start, spans[0]!.end)).toBe("$N_0=10^{-12}$");
    expect(spans[1]).toMatchObject({
      source: "E_b = \\int s_1^2 dt",
      display: true,
    });
  });

  it("エスケープされた \\$ や通貨表記の空白挟みは数式として誤検出しない", () => {
    const text = "価格は \\$100 と $100 から $200 までの範囲で、$x+y$ は数式";
    const spans = findMathSpans(text);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.source).toBe("x+y");
  });

  it("通常テキストと数式を分割し、数式内・テキスト内のハイライト位置をそれぞれ計算する", () => {
    const snippet = "図3.11 の $P_B=Q(\\sqrt{12})$ を求める";
    // "図3.11" -> [0, 5), "P_B" -> [9, 12), "求める" -> [28, 31)
    const segments = splitSnippetWithMath(snippet, [
      { start: 0, end: 5 },
      { start: 9, end: 12 },
      { start: 28, end: 31 },
    ]);

    expect(segments).toEqual([
      {
        kind: "text",
        text: "図3.11 の ",
        highlightRanges: [{ start: 0, end: 5 }],
      },
      {
        kind: "math",
        source: "P_B=Q(\\sqrt{12})",
        display: false,
        hasHighlight: true,
      },
      {
        kind: "text",
        text: " を求める",
        highlightRanges: [{ start: 2, end: 5 }],
      },
    ]);
  });
});
