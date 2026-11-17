import { findMathSpans } from "./mathSegments";

const ATTACHMENT_EXT_RE =
  /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|mp3|wav|m4a|ogg|flac|mp4|mov|webm|mkv|pdf)$/i;

interface ProtectedText {
  masked: string;
  restore: (input: string) => string;
}

function protectWithPlaceholder(
  text: string,
  tagPrefix: string,
  ranges: ReadonlyArray<{ start: number; end: number; value: string }>
): ProtectedText {
  if (ranges.length === 0) {
    return { masked: text, restore: (input: string) => input };
  }

  const saved: string[] = [];
  let out = "";
  let cursor = 0;

  for (const r of ranges) {
    if (r.start > cursor) {
      out += text.slice(cursor, r.start);
    }
    const token = `\uE000${tagPrefix}${saved.length}\uE001`;
    saved.push(r.value);
    out += token;
    cursor = r.end;
  }

  if (cursor < text.length) {
    out += text.slice(cursor);
  }

  const restoreRe = new RegExp(`\uE000${tagPrefix}(\\d+)\uE001`, "g");
  return {
    masked: out,
    restore: (input: string) =>
      input.replace(restoreRe, (_, idxStr: string) => {
        const idx = Number(idxStr);
        return saved[idx] ?? "";
      }),
  };
}

/**
 * インラインコード (`code`, ``code``) を抽出し、内部のMarkdown記号が誤変換されないよう保護する。
 * 復元時はバッククォートを外した純粋なコード文字列に戻す。
 */
function protectInlineCode(text: string): ProtectedText {
  const ranges: Array<{ start: number; end: number; value: string }> = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === "\\" && text[i + 1] === "`") {
      i += 2;
      continue;
    }

    if (text[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") {
        tickLen++;
      }

      let j = i + tickLen;
      let closeIdx = -1;
      while (j < text.length && text[j] !== "\n") {
        if (text[j] === "`") {
          let closeLen = 0;
          while (j + closeLen < text.length && text[j + closeLen] === "`") {
            closeLen++;
          }
          if (closeLen === tickLen) {
            closeIdx = j;
            break;
          }
          j += closeLen;
          continue;
        }
        j++;
      }

      if (closeIdx !== -1) {
        let code = text.slice(i + tickLen, closeIdx);
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim().length > 0
        ) {
          code = code.slice(1, -1);
        }
        ranges.push({ start: i, end: closeIdx + tickLen, value: code });
        i = closeIdx + tickLen;
        continue;
      }

      i += tickLen;
      continue;
    }

    i++;
  }

  return protectWithPlaceholder(text, "OESCODE", ranges);
}

function protectMathExpressions(text: string): ProtectedText {
  const spans = findMathSpans(text);
  const ranges = spans.map((span) => ({
    start: span.start,
    end: span.end,
    value: text.slice(span.start, span.end),
  }));
  return protectWithPlaceholder(text, "OESMATH", ranges);
}

function formatWikiInner(inner: string, isEmbed: boolean): string {
  const pipeIdx = inner.indexOf("|");
  const targetPart = (pipeIdx !== -1 ? inner.slice(0, pipeIdx) : inner).trim();
  const baseTarget = targetPart.split("#")[0]?.trim() ?? targetPart;

  if (isEmbed && ATTACHMENT_EXT_RE.test(baseTarget)) {
    const fileName = baseTarget.split("/").pop() ?? baseTarget;
    return `[${fileName}]`;
  }

  if (pipeIdx !== -1) {
    const alias = inner.slice(pipeIdx + 1).trim();
    if (alias.length > 0) {
      return alias;
    }
  }

  const hashIdx = targetPart.indexOf("#");
  if (hashIdx === -1) {
    return targetPart;
  }
  const page = targetPart.slice(0, hashIdx).trim();
  let heading = targetPart.slice(hashIdx + 1).trim();
  if (heading.startsWith("^")) {
    return page;
  }
  heading = heading.replace(/^#+/, "").trim();
  if (page.length === 0) {
    return heading;
  }
  if (heading.length === 0) {
    return page;
  }
  return `${page} > ${heading}`;
}

function replaceWikiLinks(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const isEmbed =
      text[i] === "!" && text[i + 1] === "[" && text[i + 2] === "[";
    const isWiki = text[i] === "[" && text[i + 1] === "[";

    if (isEmbed || isWiki) {
      const start = i + (isEmbed ? 3 : 2);
      const closeIdx = text.indexOf("]]", start);
      if (closeIdx !== -1 && !text.slice(start, closeIdx).includes("\n")) {
        const inner = text.slice(start, closeIdx);
        out += formatWikiInner(inner, isEmbed);
        i = closeIdx + 2;
        continue;
      }
    }

    out += text[i];
    i++;
  }
  return out;
}

function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      return -1;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      return -1;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function replaceMarkdownLinks(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const isImage = text[i] === "!" && text[i + 1] === "[";
    const isLink = text[i] === "[";

    if (isImage || isLink) {
      const labelOpen = isImage ? i + 1 : i;
      const labelClose = findMatchingBracket(text, labelOpen);
      if (labelClose !== -1 && text[labelClose + 1] === "(") {
        const parenClose = findMatchingParen(text, labelClose + 1);
        if (parenClose !== -1) {
          const label = text.slice(labelOpen + 1, labelClose).trim();
          if (isImage && label.length === 0) {
            const urlPart = text.slice(labelClose + 2, parenClose).trim();
            const cleanPath = urlPart.split(/\s+/)[0] ?? urlPart;
            const fileName = cleanPath.split("/").pop() ?? "画像";
            out += `[${fileName}]`;
          } else {
            out += label;
          }
          i = parenClose + 1;
          continue;
        }
      }
    }

    out += text[i];
    i++;
  }
  return out;
}

function stripInlineFormatting(line: string): string {
  let result = line;
  // 自動リンク <https://...>
  result = result.replace(/<(https?:\/\/[^\s<>]+)>/gi, "$1");
  // 取り消し線・ハイライト
  result = result.replace(/~~([^~\n]+?)~~/g, "$1");
  result = result.replace(/==([^=\n]+?)==/g, "$1");
  // アスタリスク系太字・斜体
  result = result.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "$1");
  result = result.replace(/\*\*([^*\n]+?)\*\*/g, "$1");
  result = result.replace(/\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*/g, "$1");
  // アンダースコア系（snake_case 等の英数字間 _ は保護）
  result = result.replace(
    /(^|[^a-zA-Z0-9_])___([^_\n]+?)___(?=$|[^a-zA-Z0-9_])/g,
    "$1$2"
  );
  result = result.replace(
    /(^|[^a-zA-Z0-9_])__([^_\n]+?)__(?=$|[^a-zA-Z0-9_])/g,
    "$1$2"
  );
  result = result.replace(
    /(^|[^a-zA-Z0-9_])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?=$|[^a-zA-Z0-9_])/g,
    "$1$2"
  );
  // バックスラッシュエスケープ
  result = result.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
  return result;
}

const HORIZONTAL_RULE_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEPARATOR_RE =
  /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?::?-{2,}:?\s*\|?)?\s*$/;
const BLOCKQUOTE_PREFIX_RE = /^(?:\s*>\s*)+/;
const CALLOUT_HEADER_RE = /^\[!([^\]]+)\][+-]?\s*(.*)$/;
const HEADING_PREFIX_RE = /^\s{0,3}#{1,6}\s+(.*)$/;
const TASK_LIST_RE = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/;
const BULLET_LIST_RE = /^\s*[-*+]\s+(.*)$/;
const ORDERED_LIST_RE = /^\s*(\d+)[.)]\s+(.*)$/;
const BR_TAG_RE = /<br\s*\/?>/gi;

function formatLine(rawLine: string): string | null {
  if (HORIZONTAL_RULE_RE.test(rawLine) || TABLE_SEPARATOR_RE.test(rawLine)) {
    return null;
  }

  let line = rawLine;

  // 引用記号の除去とコールアウト整形（+ / - 折りたたみ記法対応）
  if (BLOCKQUOTE_PREFIX_RE.test(line)) {
    line = line.replace(BLOCKQUOTE_PREFIX_RE, "");
    const callout = line.match(CALLOUT_HEADER_RE);
    if (callout) {
      const title = (callout[2] ?? "").trim();
      line = title.length > 0 ? title : (callout[1] ?? "").trim();
    }
  }

  // テーブル行の整形（先頭/末尾パイプ除去・セル内 <br> は空白へ）
  const trimmed = line.trim();
  const isTableRow =
    trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 2;
  if (isTableRow) {
    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.replace(BR_TAG_RE, " ").trim())
      .filter((cell) => cell.length > 0);
    line = cells.join(" | ");
  } else {
    line = line.replace(BR_TAG_RE, "\n");
  }

  // 見出し・リスト・タスクリストの整形
  const headingMatch = line.match(HEADING_PREFIX_RE);
  if (headingMatch) {
    line = (headingMatch[1] ?? "").replace(/\s+#+\s*$/, "");
  } else {
    const taskMatch = line.match(TASK_LIST_RE);
    if (taskMatch) {
      const checked = (taskMatch[1] ?? "").toLowerCase() === "x";
      line = `${checked ? "☑" : "☐"} ${taskMatch[2] ?? ""}`;
    } else {
      const bulletMatch = line.match(BULLET_LIST_RE);
      if (bulletMatch) {
        line = `• ${bulletMatch[1] ?? ""}`;
      } else {
        const orderedMatch = line.match(ORDERED_LIST_RE);
        if (orderedMatch) {
          line = `${orderedMatch[1]}. ${orderedMatch[2] ?? ""}`;
        }
      }
    }
  }

  line = stripInlineFormatting(line);
  line = line
    .split("\n")
    .map((sub) => sub.replace(/[ \t]{2,}/g, " ").trim())
    .filter((sub) => sub.length > 0)
    .join("\n");

  return line.length > 0 ? line : null;
}

/**
 * Markdown記法（見出し、太字、リンク、リスト、引用、コメント等）を取り除き、
 * 検索結果スニペットとして読みやすい普通の文章形式へ変換する。
 */
export function formatMarkdownForDisplay(rawText: string): string {
  if (rawText.length === 0) {
    return "";
  }

  // 1. インラインコードを最優先で保護（内部のリンク・数式・コメント記号を壊さない）
  const codeProtection = protectInlineCode(rawText);
  // 2. Obsidian コメント (%%...%%) を除去
  const withoutComments = codeProtection.masked.replace(/%%[\s\S]*?%%/g, "");
  // 3. LaTeX 数式を保護
  const mathProtection = protectMathExpressions(withoutComments);
  // 4. リンク・埋め込み整形
  let cleaned = replaceWikiLinks(mathProtection.masked);
  cleaned = replaceMarkdownLinks(cleaned);

  const rawLines = cleaned.replace(/\r\n?/g, "\n").split("\n");
  const formattedLines: string[] = [];

  for (const rawLine of rawLines) {
    const formatted = formatLine(rawLine);
    if (formatted !== null) {
      const restored = codeProtection.restore(mathProtection.restore(formatted));
      formattedLines.push(restored);
    }
  }

  return formattedLines.join("\n");
}
