import type { NormalizedText, TextRange } from "./types";

const COMBINING_MARK_RE = /^\p{M}$/u;

function isHalfwidthVoiceMark(ch: string): boolean {
  return ch === "\uFF9E" || ch === "\uFF9F";
}

function readCodePointAt(text: string, index: number): string {
  const cp = text.codePointAt(index);
  if (cp === undefined) {
    return "";
  }
  return String.fromCodePoint(cp);
}

/**
 * 文字列を NFKC 正規化＋小文字化し、正規化後の UTF-16 インデックスごとに
 * 原文上の [start, end) 範囲を対応付けたマッピングを生成する。
 *
 * 例: 半角ｶﾞ(長さ2) -> ガ(長さ1) や NFD濁点結合、合字(㍻ -> 平成) でも
 * ハイライト座標が原文とズレないことを保証する。
 */
export function normalizeText(raw: string): NormalizedText {
  if (raw.length === 0) {
    return { normalized: "", normToRawRanges: [] };
  }

  let normalized = "";
  const normToRawRanges: TextRange[] = [];

  let i = 0;
  while (i < raw.length) {
    const chunkStart = i;
    const first = readCodePointAt(raw, i);
    let chunk = first;
    i += first.length;

    // 後続の Unicode 結合文字、および実際に直前文字と1文字結合する半角濁点/半濁点を同一チャンクに束ねる
    while (i < raw.length) {
      const next = readCodePointAt(raw, i);
      if (COMBINING_MARK_RE.test(next)) {
        chunk += next;
        i += next.length;
        continue;
      }
      if (
        isHalfwidthVoiceMark(next) &&
        (chunk + next).normalize("NFKC").length === chunk.normalize("NFKC").length
      ) {
        chunk += next;
        i += next.length;
        continue;
      }
      break;
    }

    const chunkEnd = i;
    const normChunk = chunk.normalize("NFKC").toLowerCase();
    normalized += normChunk;

    const range: TextRange = { start: chunkStart, end: chunkEnd };
    for (let k = 0; k < normChunk.length; k++) {
      normToRawRanges.push(range);
    }
  }

  return { normalized, normToRawRanges };
}
