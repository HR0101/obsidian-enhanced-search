import { describe, expect, it } from "vitest";
import { normalizeText } from "../src/core/normalizer";

describe("normalizeText", () => {
  it("ASCIIの大文字小文字と全角英数をNFKC正規化＋小文字化する", () => {
    const res = normalizeText("Ｏｂｓｉｄｉａｎ １２３");
    expect(res.normalized).toBe("obsidian 123");
    expect(res.normToRawRanges).toHaveLength(res.normalized.length);
    expect(res.normToRawRanges[0]).toEqual({ start: 0, end: 1 });
    expect(res.normToRawRanges[9]).toEqual({ start: 9, end: 10 });
  });

  it("半角カタカナ（濁点・半濁点含む）を全角カタカナへ結合して原文範囲を正確にマップする", () => {
    const raw = "ﾃｽﾄﾌﾟﾗｸﾞｲﾝ";
    const res = normalizeText(raw);
    expect(res.normalized).toBe("テストプラグイン");
    // 'ﾃ'(0..1), 'ｽ'(1..2), 'ﾄ'(2..3), 'ﾌﾟ'(3..5), 'ﾗ'(5..6), 'ｸﾞ'(6..8), 'ｲ'(8..9), 'ﾝ'(9..10)
    expect(res.normToRawRanges).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
      { start: 3, end: 5 },
      { start: 5, end: 6 },
      { start: 6, end: 8 },
      { start: 8, end: 9 },
      { start: 9, end: 10 },
    ]);
  });

  it("NFDの結合濁点も合成し、原文範囲を正確にマップする", () => {
    const raw = "か\u3099き";
    const res = normalizeText(raw);
    expect(res.normalized).toBe("がき");
    expect(res.normToRawRanges).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 3 },
    ]);
  });

  it("1文字が複数文字に展開されるNFKC文字（例: ㍻ -> 平成）も元の文字範囲へマップする", () => {
    const raw = "令和と㍻";
    const res = normalizeText(raw);
    expect(res.normalized).toBe("令和と平成");
    expect(res.normToRawRanges).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
      { start: 3, end: 4 },
      { start: 3, end: 4 },
    ]);
  });

  it("全角スペースを半角スペースに正規化する", () => {
    const res = normalizeText("単語A\u3000単語B");
    expect(res.normalized).toBe("単語a 単語b");
  });

  it("サロゲートペア（絵文字等）でもオフセット計算が壊れない", () => {
    const raw = "🔍検索";
    const res = normalizeText(raw);
    expect(res.normalized).toBe("🔍検索");
    expect(res.normToRawRanges).toHaveLength(res.normalized.length);
    expect(res.normToRawRanges).toEqual([
      { start: 0, end: 2 },
      { start: 0, end: 2 },
      { start: 2, end: 3 },
      { start: 3, end: 4 },
    ]);
  });
});
