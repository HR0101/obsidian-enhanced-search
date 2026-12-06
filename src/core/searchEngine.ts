import { formatMarkdownForDisplay } from "./markdownFormatter";
import { findMathSpans } from "./mathSegments";
import { normalizeText } from "./normalizer";
import { searchSimilarDocuments } from "./similaritySearch";
import type {
  FileSearchGroup,
  IndexedDocument,
  NormalizedText,
  ParagraphMatch,
  ParsedParagraph,
  ParsedQuery,
  PathFilterOptions,
  SearchOptions,
  SearchResponse,
  TextRange,
} from "./types";

const DEFAULT_MAX_RESULTS = 200;
const DEFAULT_MAX_SNIPPET_LENGTH = 240;
const MATH_SNAP_EXTENSION_LIMIT = 45;

export function mergeRanges(ranges: TextRange[]): TextRange[] {
  if (ranges.length <= 1) {
    return ranges;
  }
  const sorted = [...ranges].sort((a, b) =>
    a.start !== b.start ? a.start - b.start : a.end - b.end
  );
  const merged: TextRange[] = [];
  for (const current of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev || current.start > prev.end) {
      merged.push({ start: current.start, end: current.end });
    } else if (current.end > prev.end) {
      prev.end = current.end;
    }
  }
  return merged;
}

export function collectHighlightRanges(
  target: NormalizedText,
  includes: readonly string[]
): { highlightRanges: TextRange[]; requiredRanges: TextRange[] } {
  const { normalized, normToRawRanges } = target;
  const rawRanges: TextRange[] = [];
  const requiredRanges: TextRange[] = [];

  for (const term of includes) {
    if (term.length === 0) {
      continue;
    }
    let fromIndex = 0;
    while (fromIndex <= normalized.length - term.length) {
      const hitIndex = normalized.indexOf(term, fromIndex);
      if (hitIndex === -1) {
        break;
      }
      const firstMap = normToRawRanges[hitIndex];
      const lastMap = normToRawRanges[hitIndex + term.length - 1];
      if (firstMap && lastMap) {
        const range = { start: firstMap.start, end: lastMap.end };
        rawRanges.push(range);
        // 各検索語を少なくとも1箇所は抜粋内に残す。
        if (fromIndex === 0) {
          requiredRanges.push(range);
        }
      }
      fromIndex = hitIndex + term.length;
    }
  }

  return {
    highlightRanges: mergeRanges(rawRanges),
    requiredRanges: mergeRanges(requiredRanges),
  };
}

function adjustSnippetBoundaries(
  text: string,
  winStart: number,
  winEnd: number
): { winStart: number; winEnd: number } {
  let start = winStart;
  let end = winEnd;
  // UTF-16 下位サロゲート(0xDC00-0xDFFF)の途中で切らない
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start++;
    }
  }
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end);
    if (code >= 0xdc00 && code <= 0xdfff) {
      end--;
    }
  }
  if (end < start) {
    end = start;
  }
  return { winStart: start, winEnd: end };
}

function snapBoundariesToMathSpans(
  text: string,
  winStart: number,
  winEnd: number,
  highlightRanges: readonly TextRange[]
): { winStart: number; winEnd: number } {
  const mathSpans = findMathSpans(text);
  if (mathSpans.length === 0) {
    return { winStart, winEnd };
  }

  let start = winStart;
  let end = winEnd;
  const firstHighlight = highlightRanges[0];

  for (const span of mathSpans) {
    if (span.start < start && start < span.end) {
      const highlightInOrBefore =
        firstHighlight !== undefined && firstHighlight.start < span.end;
      start = highlightInOrBefore ? span.start : span.end;
    }
    if (span.start < end && end < span.end) {
      const hasHighlightInSpan = highlightRanges.some(
        (r) => r.start < span.end && r.end > span.start
      );
      if (hasHighlightInSpan || span.end - end <= MATH_SNAP_EXTENSION_LIMIT) {
        end = span.end;
      } else {
        end = span.start;
      }
    }
  }

  if (end < start) {
    end = start;
  }
  return { winStart: start, winEnd: end };
}

function createSnippet(
  text: string,
  highlightRanges: readonly TextRange[],
  requiredRanges: readonly TextRange[],
  maxSnippetLength: number
): { snippet: string; highlightRanges: TextRange[] } {
  if (text.length <= maxSnippetLength) {
    return {
      snippet: text,
      highlightRanges: highlightRanges.map((r) => ({ ...r })),
    };
  }

  const anchors = requiredRanges.length > 0
    ? requiredRanges
    : [{ start: 0, end: 0 }];
  const first = anchors[0]!;
  const last = anchors[anchors.length - 1]!;
  const coveringRange = { start: first.start, end: last.end };
  // 近い検索語は1つの抜粋にまとめ、離れている場合は各語の周辺をつなぐ。
  const excerptRanges = coveringRange.end - coveringRange.start <= maxSnippetLength
    ? [coveringRange]
    : anchors;
  const excerptBudget = Math.max(1, Math.floor(maxSnippetLength / excerptRanges.length));
  const windows = mergeRanges(excerptRanges.map((range) => {
    // 長いフレーズ自体は表示予算を超えても切らない。
    const length = Math.max(excerptBudget, range.end - range.start);
    const contextBefore = Math.floor((length - (range.end - range.start)) * 0.3);
    const start = Math.max(0, Math.min(range.start - contextBefore, text.length - length));
    const end = Math.min(text.length, start + length);
    const adjusted = adjustSnippetBoundaries(text, start, end);
    const localRequired = requiredRanges.filter((r) => r.start < end && r.end > start);
    const snapped = snapBoundariesToMathSpans(
      text, adjusted.winStart, adjusted.winEnd, localRequired
    );
    return { start: snapped.winStart, end: snapped.winEnd };
  }));

  let snippet = "";
  let cursor = 0;
  const adjustedRanges: TextRange[] = [];
  for (const window of windows) {
    if (window.start > cursor) {
      snippet += "...";
    }
    const offset = snippet.length - window.start;
    snippet += text.slice(window.start, window.end);
    for (const range of highlightRanges) {
      const start = Math.max(range.start, window.start);
      const end = Math.min(range.end, window.end);
      if (start < end) {
        adjustedRanges.push({ start: start + offset, end: end + offset });
      }
    }
    cursor = window.end;
  }
  if (cursor < text.length) {
    snippet += "...";
  }

  return { snippet, highlightRanges: adjustedRanges };
}

export function createParagraphSnippet(
  paragraph: ParsedParagraph,
  includes: readonly string[],
  maxSnippetLength: number
): { snippet: string; highlightRanges: TextRange[] } {
  const displaySource = {
    text: paragraph.displayText,
    normalized: paragraph.displayNormalized,
    includes,
  };
  const rawSource = {
    text: paragraph.rawText,
    normalized: paragraph.normalized,
    includes,
  };
  const missingFromDisplay = includes.filter(
    (term) => !paragraph.displayNormalized.normalized.includes(term)
  );
  // URLやWikiリンク先など、整形で消える検索語は元のMarkdownで表示する。
  const sources = missingFromDisplay.length === 0
    ? [displaySource]
    : includes.every((term) => paragraph.normalized.normalized.includes(term))
      ? [rawSource]
      : [
          {
            ...displaySource,
            includes: includes.filter((term) => paragraph.displayNormalized.normalized.includes(term)),
          },
          { ...rawSource, includes: missingFromDisplay },
        ];

  let snippet = "";
  const highlightRanges: TextRange[] = [];
  for (const source of sources) {
    const highlights = collectHighlightRanges(source.normalized, source.includes);
    const budget = Math.max(1, Math.floor(
      maxSnippetLength * source.includes.length / Math.max(1, includes.length)
    ));
    const excerpt = createSnippet(
      source.text, highlights.highlightRanges, highlights.requiredRanges, budget
    );
    if (snippet.length > 0) {
      snippet += "\n...\n";
    }
    const offset = snippet.length;
    snippet += excerpt.snippet;
    highlightRanges.push(...excerpt.highlightRanges.map((range) => ({
      start: range.start + offset,
      end: range.end + offset,
    })));
  }
  return { snippet, highlightRanges };
}

export function findBestMatchLine(
  paragraph: ParsedParagraph,
  includes: readonly string[]
): number {
  if (paragraph.startLine === paragraph.endLine || includes.length === 0) {
    return paragraph.startLine;
  }

  const lines = paragraph.rawText.split("\n");
  if (lines.length <= 1) {
    return paragraph.startLine;
  }

  let bestOffset = 0;
  let bestScore = -1;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const formattedLine = formatMarkdownForDisplay(rawLine);
    const normLine = normalizeText(`${rawLine} ${formattedLine}`).normalized;

    let score = 0;
    for (const term of includes) {
      if (normLine.includes(term)) {
        score++;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestOffset = i;
      if (bestScore === includes.length) {
        break;
      }
    }
  }

  return paragraph.startLine + bestOffset;
}

function matchParagraph(
  paragraph: ParsedParagraph,
  query: ParsedQuery
): boolean {
  const rawTarget = paragraph.normalized.normalized;
  const displayTarget = paragraph.displayNormalized.normalized;
  for (const exclude of query.excludes) {
    if (rawTarget.includes(exclude) || displayTarget.includes(exclude)) {
      return false;
    }
  }
  for (const include of query.includes) {
    if (!rawTarget.includes(include) && !displayTarget.includes(include)) {
      return false;
    }
  }
  return true;
}

export function matchesPathFilter(
  filePath: string,
  filter?: PathFilterOptions
): boolean {
  if (!filter || filter.mode === "vault") {
    return true;
  }
  if (filter.mode === "file") {
    return Boolean(filter.activeFilePath && filePath === filter.activeFilePath);
  }
  if (filter.mode === "folder") {
    if (filter.activeFolderPath === undefined) {
      return false;
    }
    if (filter.activeFolderPath === "") {
      return true;
    }
    return filePath.startsWith(`${filter.activeFolderPath}/`);
  }
  return true;
}

/**
 * インデックス済みドキュメント群に対して段落単位の検索を実行し、
 * グループ化・ソート・スニペット生成・件数上限適用済みの結果を返す。
 */
export function searchDocuments(
  documents: readonly IndexedDocument[],
  query: ParsedQuery,
  options?: SearchOptions
): SearchResponse {
  if (options?.mode === "similar") {
    return searchSimilarDocuments(documents, query, options);
  }

  if (query.status !== "valid") {
    return {
      queryStatus: query.status,
      mode: "exact",
      totalMatchingFiles: 0,
      totalMatchingParagraphs: 0,
      displayedParagraphs: 0,
      isTruncated: false,
      groups: [],
    };
  }

  const maxResults = options?.maxResults ?? DEFAULT_MAX_RESULTS;
  const maxSnippetLength =
    options?.maxSnippetLength ?? DEFAULT_MAX_SNIPPET_LENGTH;
  const sortBy = options?.sortBy ?? "relevance";

  interface RawGroup {
    doc: IndexedDocument;
    matchedParagraphs: ParsedParagraph[];
  }

  const rawGroups: RawGroup[] = [];
  let totalMatchingParagraphs = 0;

  for (const doc of documents) {
    if (!matchesPathFilter(doc.filePath, options?.pathFilter)) {
      continue;
    }
    const matchedParagraphs: ParsedParagraph[] = [];
    for (const paragraph of doc.paragraphs) {
      if (matchParagraph(paragraph, query)) {
        matchedParagraphs.push(paragraph);
      }
    }
    if (matchedParagraphs.length > 0) {
      totalMatchingParagraphs += matchedParagraphs.length;
      rawGroups.push({ doc, matchedParagraphs });
    }
  }

  rawGroups.sort((a, b) => {
    if (sortBy === "mtime") {
      if (b.doc.mtime !== a.doc.mtime) {
        return b.doc.mtime - a.doc.mtime;
      }
      if (b.matchedParagraphs.length !== a.matchedParagraphs.length) {
        return b.matchedParagraphs.length - a.matchedParagraphs.length;
      }
    } else {
      if (b.matchedParagraphs.length !== a.matchedParagraphs.length) {
        return b.matchedParagraphs.length - a.matchedParagraphs.length;
      }
      if (b.doc.mtime !== a.doc.mtime) {
        return b.doc.mtime - a.doc.mtime;
      }
    }
    return a.doc.filePath.localeCompare(b.doc.filePath);
  });

  const groups: FileSearchGroup[] = [];
  let displayedParagraphs = 0;

  for (const rawGroup of rawGroups) {
    if (displayedParagraphs >= maxResults) {
      break;
    }
    const remaining = maxResults - displayedParagraphs;
    const slice = rawGroup.matchedParagraphs.slice(0, remaining);

    const matches: ParagraphMatch[] = slice.map((paragraph) => {
      const { snippet, highlightRanges } = createParagraphSnippet(
        paragraph,
        query.includes,
        maxSnippetLength
      );
      const bestLine = findBestMatchLine(paragraph, query.includes);
      return {
        filePath: rawGroup.doc.filePath,
        startLine: bestLine,
        endLine: paragraph.endLine,
        snippet,
        highlightRanges,
        heading: paragraph.heading,
      };
    });

    displayedParagraphs += matches.length;
    groups.push({
      filePath: rawGroup.doc.filePath,
      fileName: rawGroup.doc.fileName,
      mtime: rawGroup.doc.mtime,
      totalMatchesInFile: rawGroup.matchedParagraphs.length,
      matches,
    });
  }

  return {
    queryStatus: "valid",
    mode: "exact",
    totalMatchingFiles: rawGroups.length,
    totalMatchingParagraphs,
    displayedParagraphs,
    isTruncated: totalMatchingParagraphs > displayedParagraphs,
    groups,
  };
}
