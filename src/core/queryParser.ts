import { normalizeText } from "./normalizer";
import type { ParsedQuery, QueryToken } from "./types";

function isQueryWhitespace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\u3000"
  );
}

/**
 * 検索クエリを解析し、語順不問AND・除外(-単語)・フレーズ("...")・除外フレーズ(-"...") のトークンへ分解する。
 * 不正な入力（未閉じクォート、単独ハイフン等）でも例外を投げず寛容に処理する。
 */
export function parseQuery(rawQuery: string): ParsedQuery {
  const tokens: QueryToken[] = [];
  const includeSet = new Set<string>();
  const excludeSet = new Set<string>();
  const includes: string[] = [];
  const excludes: string[] = [];

  let i = 0;
  const len = rawQuery.length;

  while (i < len) {
    while (i < len && isQueryWhitespace(rawQuery[i] ?? "")) {
      i++;
    }
    if (i >= len) {
      break;
    }

    const ch = rawQuery[i];

    // -"フレーズ" (除外フレーズ)
    if (ch === "-" && rawQuery[i + 1] === '"') {
      i += 2;
      const start = i;
      while (i < len && rawQuery[i] !== '"') {
        i++;
      }
      const raw = rawQuery.slice(start, i);
      if (i < len && rawQuery[i] === '"') {
        i++;
      }
      const norm = normalizeText(raw).normalized.trim();
      if (norm.length > 0) {
        tokens.push({ type: "excludePhrase", raw, normalized: norm });
        if (!excludeSet.has(norm)) {
          excludeSet.add(norm);
          excludes.push(norm);
        }
      }
      continue;
    }

    // "フレーズ" (肯定フレーズ)
    if (ch === '"') {
      i += 1;
      const start = i;
      while (i < len && rawQuery[i] !== '"') {
        i++;
      }
      const raw = rawQuery.slice(start, i);
      if (i < len && rawQuery[i] === '"') {
        i++;
      }
      const norm = normalizeText(raw).normalized.trim();
      if (norm.length > 0) {
        tokens.push({ type: "includePhrase", raw, normalized: norm });
        if (!includeSet.has(norm)) {
          includeSet.add(norm);
          includes.push(norm);
        }
      }
      continue;
    }

    // 通常単語 または -除外単語
    const start = i;
    while (i < len && !isQueryWhitespace(rawQuery[i] ?? "")) {
      i++;
    }
    const word = rawQuery.slice(start, i);
    if (word.startsWith("-")) {
      const raw = word.slice(1);
      const norm = normalizeText(raw).normalized;
      if (norm.length > 0) {
        tokens.push({ type: "exclude", raw, normalized: norm });
        if (!excludeSet.has(norm)) {
          excludeSet.add(norm);
          excludes.push(norm);
        }
      }
    } else {
      const norm = normalizeText(word).normalized;
      if (norm.length > 0) {
        tokens.push({ type: "include", raw: word, normalized: norm });
        if (!includeSet.has(norm)) {
          includeSet.add(norm);
          includes.push(norm);
        }
      }
    }
  }

  let status: ParsedQuery["status"] = "valid";
  if (includes.length === 0 && excludes.length === 0) {
    status = "empty";
  } else if (includes.length === 0 && excludes.length > 0) {
    status = "excludeOnly";
  }

  return { status, includes, excludes, tokens };
}
