import { normalizeText } from "./normalizer";
import {
  collectHighlightRanges,
  createParagraphSnippet,
  findBestMatchLine,
  matchesPathFilter,
} from "./searchEngine";
import type {
  FileSearchGroup,
  IndexedDocument,
  NormalizedText,
  ParagraphMatch,
  ParsedParagraph,
  ParsedQuery,
  SearchOptions,
  SearchResponse,
} from "./types";

const DEFAULT_MAX_RESULTS = 200;
const DEFAULT_MAX_SNIPPET_LENGTH = 240;
const BM25_K1 = 1.2;
const BM25_B = 0.45;
const ASCII_WORD_RE = /^[a-z0-9._+\-/]+$/;

interface QueryTermInfo {
  term: string;
  weight: number;
  bigrams: string[];
  isAscii: boolean;
}

interface ScoredParagraph {
  paragraph: ParsedParagraph;
  rawScore: number;
  similarityScore: number;
  matchedKeywords: string[];
  bodyHighlightTerms: string[];
  headingHighlightTerms: string[];
  matchedInHeading: boolean;
}

interface ScoredGroup {
  doc: IndexedDocument;
  bestScore: number;
  topScoreSum: number;
  matches: ScoredParagraph[];
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0 || haystack.length < needle.length) {
    return 0;
  }
  let count = 0;
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) {
      break;
    }
    count++;
    fromIndex = idx + needle.length;
  }
  return count;
}

function extractUniqueBigrams(term: string): string[] {
  if (term.length < 2) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < term.length - 1; i++) {
    const bg = term.slice(i, i + 2);
    if (!seen.has(bg)) {
      seen.add(bg);
      out.push(bg);
    }
  }
  return out;
}

/**
 * 完全一致しない検索語について、文字バイグラム一致による部分類似度と
 * ハイライト用の連続一致部分文字列を算出する。
 * 例: 「移行手順」↔「移行の手順」（一致バイグラム: 移行, 手順 -> ratio=2/3）
 */
function evaluateFuzzyTermMatch(
  termInfo: QueryTermInfo,
  displayTarget: string,
  rawTarget: string
): { ratio: number; highlightSubstrings: string[] } | null {
  const { term, bigrams, isAscii } = termInfo;
  if (bigrams.length === 0) {
    return null;
  }
  if (isAscii && term.length < 4) {
    return null;
  }
  if (!isAscii && term.length < 3) {
    return null;
  }

  // 元の語の位置ごとにどのバイグラムが本文中に存在するか調べる
  const posMatched = new Array<boolean>(term.length - 1).fill(false);
  const matchedUnique = new Set<string>();

  for (let i = 0; i < term.length - 1; i++) {
    const bg = term.slice(i, i + 2);
    if (displayTarget.includes(bg) || rawTarget.includes(bg)) {
      posMatched[i] = true;
      matchedUnique.add(bg);
    }
  }

  if (matchedUnique.size === 0) {
    return null;
  }

  const ratio = matchedUnique.size / bigrams.length;

  // 連続して一致したバイグラムを最大一致部分列（例: 「データベース」「移行」「手順」）へ統合する
  const spans: string[] = [];
  let maxSpanLen = 0;
  let i = 0;
  while (i < posMatched.length) {
    if (!posMatched[i]) {
      i++;
      continue;
    }
    const start = i;
    while (i < posMatched.length && posMatched[i]) {
      i++;
    }
    const candidate = term.slice(start, i + 1);
    if (displayTarget.includes(candidate) || rawTarget.includes(candidate)) {
      spans.push(candidate);
      if (candidate.length > maxSpanLen) {
        maxSpanLen = candidate.length;
      }
    } else {
      // 連結すると本文に存在しない場合は、実際に本文に存在する2文字チャンクを採用
      for (let k = start; k < i; k++) {
        const bg = term.slice(k, k + 2);
        if (!spans.includes(bg)) {
          spans.push(bg);
          if (2 > maxSpanLen) {
            maxSpanLen = 2;
          }
        }
      }
    }
  }

  if (isAscii) {
    // 英単語はノイズ防止のため厳しめの閾値
    if (matchedUnique.size < 3 || ratio < 0.55) {
      return null;
    }
  } else {
    // 日本語複合語は 2バイグラム以上かつ 45%以上、または3文字以上の連続一致で部分一致採用
    const passed =
      (matchedUnique.size >= 2 && ratio >= 0.45) ||
      (term.length >= 4 && maxSpanLen >= 3);
    if (!passed) {
      return null;
    }
  }

  const filteredSpans = spans.filter((s) => (isAscii ? s.length >= 3 : s.length >= 2));
  return {
    ratio: Math.min(1, ratio),
    highlightSubstrings: filteredSpans,
  };
}

/**
 * 段落内で複数の検索語が近接して出現している場合に穏やかなボーナス倍率を返す。
 */
function computeProximityMultiplier(
  text: string,
  terms: readonly string[]
): number {
  if (terms.length < 2) {
    return 1.0;
  }
  const positions: number[] = [];
  for (const t of terms) {
    const idx = text.indexOf(t);
    if (idx !== -1) {
      positions.push(idx);
    }
  }
  if (positions.length < 2) {
    return 1.0;
  }
  positions.sort((a, b) => a - b);
  let minGap = Infinity;
  for (let i = 1; i < positions.length; i++) {
    const gap = positions[i]! - positions[i - 1]!;
    if (gap < minGap) {
      minGap = gap;
    }
  }
  if (minGap <= 30) {
    return 1.12;
  }
  if (minGap <= 80) {
    return 1.06;
  }
  return 1.0;
}

/**
 * 抽出した複数単語（および任意の見出し・文字バイグラム類似度）を使い、
 * 完全AND一致しなくても内容が近い段落をBM25 + カバレッジ + 部分一致でランキング検索する。
 */
export function searchSimilarDocuments(
  documents: readonly IndexedDocument[],
  query: ParsedQuery,
  options?: SearchOptions
): SearchResponse {
  if (query.status !== "valid") {
    return {
      queryStatus: query.status,
      mode: "similar",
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

  const eligibleDocs: IndexedDocument[] = [];
  const headingNormCache = new Map<string, NormalizedText>();
  const fileNameNormCache = new Map<string, string>();
  let totalParagraphs = 0;
  let totalBodyLen = 0;

  for (const doc of documents) {
    if (!matchesPathFilter(doc.filePath, options?.pathFilter)) {
      continue;
    }
    eligibleDocs.push(doc);
    fileNameNormCache.set(doc.filePath, normalizeText(doc.fileName).normalized);
    for (const paragraph of doc.paragraphs) {
      totalParagraphs++;
      totalBodyLen += Math.max(1, paragraph.displayNormalized.normalized.length);
      if (paragraph.heading && !headingNormCache.has(paragraph.heading)) {
        headingNormCache.set(paragraph.heading, normalizeText(paragraph.heading));
      }
    }
  }

  if (totalParagraphs === 0) {
    return {
      queryStatus: "valid",
      mode: "similar",
      totalMatchingFiles: 0,
      totalMatchingParagraphs: 0,
      displayedParagraphs: 0,
      isTruncated: false,
      groups: [],
    };
  }

  const avgBodyLen = Math.max(1, totalBodyLen / totalParagraphs);

  // 各検索語の DF / IDF 重みを算出
  const termInfos: QueryTermInfo[] = query.includes.map((term) => {
    let df = 0;
    for (const doc of eligibleDocs) {
      for (const p of doc.paragraphs) {
        const headingNorm = p.heading
          ? headingNormCache.get(p.heading)?.normalized ?? ""
          : "";
        if (
          p.displayNormalized.normalized.includes(term) ||
          p.normalized.normalized.includes(term) ||
          (headingNorm.length > 0 && headingNorm.includes(term))
        ) {
          df++;
        }
      }
    }
    const idf = Math.log(1 + (totalParagraphs - df + 0.5) / (df + 0.5)) + 0.5;
    const lenBoost = 1 + Math.min(term.length, 8) * 0.06;
    return {
      term,
      weight: idf * lenBoost,
      bigrams: extractUniqueBigrams(term),
      isAscii: ASCII_WORD_RE.test(term),
    };
  });

  const totalQueryWeight = termInfos.reduce((sum, info) => sum + info.weight, 0);
  if (totalQueryWeight <= 0) {
    return {
      queryStatus: "valid",
      mode: "similar",
      totalMatchingFiles: 0,
      totalMatchingParagraphs: 0,
      displayedParagraphs: 0,
      isTruncated: false,
      groups: [],
    };
  }

  const scoredGroups: ScoredGroup[] = [];
  let totalMatchingParagraphs = 0;

  for (const doc of eligibleDocs) {
    const fileNameNorm = fileNameNormCache.get(doc.filePath) ?? "";
    const matchedInDoc: ScoredParagraph[] = [];

    for (const paragraph of doc.paragraphs) {
      const rawTarget = paragraph.normalized.normalized;
      const displayTarget = paragraph.displayNormalized.normalized;
      const headingNormObj = paragraph.heading
        ? headingNormCache.get(paragraph.heading)
        : undefined;
      const headingNorm = headingNormObj?.normalized ?? "";

      // 除外語チェック（厳密除外を維持）
      let excluded = false;
      for (const ex of query.excludes) {
        if (
          rawTarget.includes(ex) ||
          displayTarget.includes(ex) ||
          (headingNorm.length > 0 && headingNorm.includes(ex))
        ) {
          excluded = true;
          break;
        }
      }
      if (excluded) {
        continue;
      }

      const bodyLen = Math.max(1, displayTarget.length);
      const lengthNorm = 1 - BM25_B + BM25_B * (bodyLen / avgBodyLen);

      let termScoreSum = 0;
      let matchedWeight = 0;
      let bodyExactHits = 0;
      let headingOnlyHits = 0;
      let fuzzyHits = 0;
      let matchedInHeading = false;

      const matchedKeywords: string[] = [];
      const bodyHighlightTerms: string[] = [];
      const headingHighlightTerms: string[] = [];
      const exactBodyTerms: string[] = [];

      for (const info of termInfos) {
        const displayCount = countOccurrences(displayTarget, info.term);
        const tf =
          displayCount > 0 ? displayCount : countOccurrences(rawTarget, info.term);
        const headingHit = headingNorm.length > 0 && headingNorm.includes(info.term);

        if (tf > 0) {
          const bm25Tf = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm);
          termScoreSum += info.weight * bm25Tf;
          matchedWeight += info.weight;
          bodyExactHits++;
          matchedKeywords.push(info.term);
          bodyHighlightTerms.push(info.term);
          exactBodyTerms.push(info.term);

          if (headingHit) {
            termScoreSum += info.weight * 0.2;
            matchedInHeading = true;
            headingHighlightTerms.push(info.term);
          }
          continue;
        }

        if (headingHit) {
          termScoreSum += info.weight * 0.65;
          matchedWeight += info.weight * 0.75;
          headingOnlyHits++;
          matchedInHeading = true;
          matchedKeywords.push(info.term);
          headingHighlightTerms.push(info.term);
          continue;
        }

        const fuzzy = evaluateFuzzyTermMatch(info, displayTarget, rawTarget);
        if (fuzzy) {
          const partialCredit = 0.5 * fuzzy.ratio;
          termScoreSum += info.weight * partialCredit;
          matchedWeight += info.weight * partialCredit;
          fuzzyHits++;
          matchedKeywords.push(info.term);
          for (const sub of fuzzy.highlightSubstrings) {
            if (!bodyHighlightTerms.includes(sub)) {
              bodyHighlightTerms.push(sub);
            }
          }
        }
      }

      // 本文・見出しのいずれにも根拠がなければ対象外（ファイル名だけでの過剰ヒットを防ぐ）
      if (bodyExactHits === 0 && headingOnlyHits === 0 && fuzzyHits === 0) {
        continue;
      }

      // 既に本文/見出しで関連性がある場合のみ、ファイル名一致を穏やかに加点
      for (const info of termInfos) {
        if (
          !matchedKeywords.includes(info.term) &&
          fileNameNorm.includes(info.term)
        ) {
          termScoreSum += info.weight * 0.18;
          matchedWeight += info.weight * 0.15;
        }
      }

      // 本文一致ゼロで見出し一致のみの段落は、本文一致段落より控えめに評価
      if (bodyExactHits === 0 && fuzzyHits === 0 && headingOnlyHits > 0) {
        termScoreSum *= 0.6;
      }

      const proximityMult = computeProximityMultiplier(displayTarget, exactBodyTerms);
      const coverage = Math.min(1, matchedWeight / totalQueryWeight);
      const rawScore = termScoreSum * proximityMult * (0.55 + 0.45 * coverage);

      // 表示用の関連度スコア(1〜100): クエリ重みに対するカバー率を軸に、TF/近接ボーナスを加味して直感的な数値にする
      const termStrength = Math.min(1.15, (termScoreSum * proximityMult) / totalQueryWeight);
      const blended = coverage * 0.68 + termStrength * 0.32;
      const allExactInBody =
        bodyExactHits === termInfos.length && termInfos.length > 0;
      const scaled = Math.round(blended * 95);
      const similarityScore = allExactInBody
        ? Math.max(88, Math.min(100, scaled))
        : Math.max(1, Math.min(95, scaled));

      matchedInDoc.push({
        paragraph,
        rawScore,
        similarityScore,
        matchedKeywords,
        bodyHighlightTerms,
        headingHighlightTerms,
        matchedInHeading,
      });
    }

    if (matchedInDoc.length > 0) {
      // 同一ノート内は類似度スコア降順 -> 行番号昇順
      matchedInDoc.sort((a, b) => {
        if (Math.abs(b.rawScore - a.rawScore) > 1e-6) {
          return b.rawScore - a.rawScore;
        }
        return a.paragraph.startLine - b.paragraph.startLine;
      });

      totalMatchingParagraphs += matchedInDoc.length;
      const bestScore = matchedInDoc[0]!.rawScore;
      const topScoreSum = matchedInDoc
        .slice(0, 3)
        .reduce((acc, item) => acc + item.rawScore, 0);

      scoredGroups.push({
        doc,
        bestScore,
        topScoreSum,
        matches: matchedInDoc,
      });
    }
  }

  scoredGroups.sort((a, b) => {
    if (sortBy === "mtime") {
      if (b.doc.mtime !== a.doc.mtime) {
        return b.doc.mtime - a.doc.mtime;
      }
      if (Math.abs(b.bestScore - a.bestScore) > 1e-6) {
        return b.bestScore - a.bestScore;
      }
    } else {
      if (Math.abs(b.bestScore - a.bestScore) > 1e-6) {
        return b.bestScore - a.bestScore;
      }
      if (Math.abs(b.topScoreSum - a.topScoreSum) > 1e-6) {
        return b.topScoreSum - a.topScoreSum;
      }
      if (b.doc.mtime !== a.doc.mtime) {
        return b.doc.mtime - a.doc.mtime;
      }
    }
    return a.doc.filePath.localeCompare(b.doc.filePath);
  });

  const groups: FileSearchGroup[] = [];
  let displayedParagraphs = 0;

  for (const scoredGroup of scoredGroups) {
    if (displayedParagraphs >= maxResults) {
      break;
    }
    const remaining = maxResults - displayedParagraphs;
    const slice = scoredGroup.matches.slice(0, remaining);

    const matches: ParagraphMatch[] = slice.map((item) => {
      const { snippet, highlightRanges } = createParagraphSnippet(
        item.paragraph,
        item.bodyHighlightTerms,
        maxSnippetLength
      );
      const bestLine = findBestMatchLine(
        item.paragraph,
        item.bodyHighlightTerms.length > 0
          ? item.bodyHighlightTerms
          : item.matchedKeywords
      );

      let headingHighlightRanges = undefined;
      if (item.paragraph.heading && item.headingHighlightTerms.length > 0) {
        const headingNorm = headingNormCache.get(item.paragraph.heading);
        if (headingNorm) {
          headingHighlightRanges = collectHighlightRanges(
            headingNorm,
            item.headingHighlightTerms
          ).highlightRanges;
        }
      }

      return {
        filePath: scoredGroup.doc.filePath,
        startLine: bestLine,
        endLine: item.paragraph.endLine,
        snippet,
        highlightRanges,
        heading: item.paragraph.heading,
        headingHighlightRanges,
        similarityScore: item.similarityScore,
        matchedKeywords: item.matchedKeywords,
        matchedInHeading: item.matchedInHeading,
      };
    });

    displayedParagraphs += matches.length;
    groups.push({
      filePath: scoredGroup.doc.filePath,
      fileName: scoredGroup.doc.fileName,
      mtime: scoredGroup.doc.mtime,
      totalMatchesInFile: scoredGroup.matches.length,
      matches,
    });
  }

  return {
    queryStatus: "valid",
    mode: "similar",
    totalMatchingFiles: scoredGroups.length,
    totalMatchingParagraphs,
    displayedParagraphs,
    isTruncated: totalMatchingParagraphs > displayedParagraphs,
    groups,
  };
}
