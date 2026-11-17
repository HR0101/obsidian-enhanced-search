import { describe, expect, it } from "vitest";
import { parseQuery } from "../src/core/queryParser";

describe("parseQuery", () => {
  it("空文字や空白のみの入力を empty として扱う", () => {
    expect(parseQuery("")).toMatchObject({ status: "empty", includes: [], excludes: [] });
    expect(parseQuery("   \u3000  ")).toMatchObject({ status: "empty", includes: [], excludes: [] });
  });

  it("半角スペースと全角スペースで複数単語をANDトークンに分割する", () => {
    const res = parseQuery("Obsidian\u3000ﾌﾟﾗｸﾞｲﾝ 検索");
    expect(res.status).toBe("valid");
    expect(res.includes).toEqual(["obsidian", "プラグイン", "検索"]);
    expect(res.excludes).toEqual([]);
  });

  it("除外検索 (-単語) とフレーズ検索 (\"...\") および除外フレーズ (-\"...\") を解析する", () => {
    const res = parseQuery('検索 -モバイル "完全 一致" -"旧 仕様"');
    expect(res.status).toBe("valid");
    expect(res.includes).toEqual(["検索", "完全 一致"]);
    expect(res.excludes).toEqual(["モバイル", "旧 仕様"]);
  });

  it("除外語のみのクエリは excludeOnly ステータスを返す", () => {
    const res = parseQuery('-モバイル -"旧 仕様"');
    expect(res.status).toBe("excludeOnly");
    expect(res.includes).toEqual([]);
    expect(res.excludes).toEqual(["モバイル", "旧 仕様"]);
  });

  it("未閉じのダブルクォートや単独ハイフン・空クォートでも例外を投げず寛容にパースする", () => {
    const res1 = parseQuery('Obsidian "未閉じ フレーズ');
    expect(res1.status).toBe("valid");
    expect(res1.includes).toEqual(["obsidian", "未閉じ フレーズ"]);

    const res2 = parseQuery('- "" -"" 単語');
    expect(res2.status).toBe("valid");
    expect(res2.includes).toEqual(["単語"]);
    expect(res2.excludes).toEqual([]);
  });

  it("1文字キーワードを許可し、重複トークンは重複排除する", () => {
    const res = parseQuery("木 木 Ａ a");
    expect(res.status).toBe("valid");
    expect(res.includes).toEqual(["木", "a"]);
  });
});
