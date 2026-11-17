import type { TextRange } from "./types";

export interface MathSpan {
  /** $ または $$ を含む開始インデックス */
  start: number;
  /** 閉じ $ または $$ の直後のインデックス */
  end: number;
  /** $ や $$ を除いた LaTeX ソース */
  source: string;
  /** $$...$$ なら true、$...$ なら false */
  display: boolean;
}

export type SnippetSegment =
  | {
      kind: "text";
      text: string;
      highlightRanges: TextRange[];
    }
  | {
      kind: "math";
      source: string;
      display: boolean;
      hasHighlight: boolean;
    };

/**
 * テキスト中から有効な LaTeX 数式範囲 ($...$ および $$...$$) を抽出する。
 * エスケープされた \$ や通貨表記 ($100 など空白を挟むケース) は誤検出しにくいようガードする。
 */
export function findMathSpans(text: string): MathSpan[] {
  const spans: MathSpan[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === "\\" && text[i + 1] === "$") {
      i += 2;
      continue;
    }

    // ディスプレイ数式 $$...$$
    if (text[i] === "$" && text[i + 1] === "$") {
      let j = i + 2;
      let closeIdx = -1;
      while (j < text.length - 1) {
        if (text[j] === "\\" && text[j + 1] !== "\n") {
          j += 2;
          continue;
        }
        if (text[j] === "$" && text[j + 1] === "$") {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx !== -1) {
        const source = text.slice(i + 2, closeIdx).trim();
        if (source.length > 0) {
          spans.push({
            start: i,
            end: closeIdx + 2,
            source,
            display: true,
          });
        }
        i = closeIdx + 2;
        continue;
      }
    }

    // インライン数式 $...$
    if (text[i] === "$") {
      let j = i + 1;
      let closeIdx = -1;
      while (j < text.length && text[j] !== "\n") {
        if (text[j] === "\\" && j + 1 < text.length && text[j + 1] !== "\n") {
          j += 2;
          continue;
        }
        if (text[j] === "$") {
          const prevCh = text[j - 1] ?? "";
          const nextCh = text[j + 1] ?? "";
          const followedByDigit = /[0-9]/.test(nextCh);
          const looksLikeNextOpener =
            /[、。，．\s]/.test(prevCh) && nextCh.length > 0 && !/\s/.test(nextCh);
          if (/\s/.test(prevCh) || followedByDigit || looksLikeNextOpener) {
            break;
          }
          closeIdx = j;
          break;
        }
        j++;
      }
      if (
        closeIdx > i + 1 &&
        !/\s/.test(text[i + 1] ?? "") &&
        !/\s/.test(text[closeIdx - 1] ?? "")
      ) {
        spans.push({
          start: i,
          end: closeIdx + 1,
          source: text.slice(i + 1, closeIdx),
          display: false,
        });
        i = closeIdx + 1;
        continue;
      }
    }

    i++;
  }

  return spans;
}

function rangesOverlap(a: TextRange, start: number, end: number): boolean {
  return a.start < end && a.end > start;
}

function sliceHighlightsForTextSegment(
  highlightRanges: readonly TextRange[],
  segStart: number,
  segEnd: number
): TextRange[] {
  const local: TextRange[] = [];
  for (const r of highlightRanges) {
    const start = Math.max(r.start, segStart);
    const end = Math.min(r.end, segEnd);
    if (start < end) {
      local.push({ start: start - segStart, end: end - segStart });
    }
  }
  return local;
}

/**
 * スニペット文字列とハイライト範囲を、通常テキストセグメントと数式セグメントに分割する。
 */
export function splitSnippetWithMath(
  snippet: string,
  highlightRanges: readonly TextRange[]
): SnippetSegment[] {
  const mathSpans = findMathSpans(snippet);
  if (mathSpans.length === 0) {
    return [
      {
        kind: "text",
        text: snippet,
        highlightRanges: highlightRanges.map((r) => ({ ...r })),
      },
    ];
  }

  const segments: SnippetSegment[] = [];
  let cursor = 0;

  for (const span of mathSpans) {
    if (span.start > cursor) {
      segments.push({
        kind: "text",
        text: snippet.slice(cursor, span.start),
        highlightRanges: sliceHighlightsForTextSegment(
          highlightRanges,
          cursor,
          span.start
        ),
      });
    }

    const hasHighlight = highlightRanges.some((r) =>
      rangesOverlap(r, span.start, span.end)
    );
    segments.push({
      kind: "math",
      source: span.source,
      display: span.display,
      hasHighlight,
    });
    cursor = span.end;
  }

  if (cursor < snippet.length) {
    segments.push({
      kind: "text",
      text: snippet.slice(cursor),
      highlightRanges: sliceHighlightsForTextSegment(
        highlightRanges,
        cursor,
        snippet.length
      ),
    });
  }

  return segments;
}
