import { formatMarkdownForDisplay } from "./markdownFormatter";
import { normalizeText } from "./normalizer";
import type { ParsedParagraph } from "./types";

const FRONTMATTER_OPEN_RE = /^---\s*$/;
const FRONTMATTER_CLOSE_RE = /^(---|\.\.\.)\s*$/;
const BLANK_LINE_RE = /^\s*$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_LINE_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/;

interface FenceInfo {
  char: "`" | "~";
  length: number;
}

function matchFenceOpen(line: string): FenceInfo | null {
  const match = line.match(FENCE_OPEN_RE);
  if (!match || !match[1]) {
    return null;
  }
  const fence = match[1];
  const char = fence[0] as "`" | "~";
  const info = match[2] ?? "";
  // CommonMark: バッククォートフェンスの info 文字列にバッククォートは含めない（インラインコード除外）
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: fence.length };
}

function isFenceClose(line: string, open: FenceInfo): boolean {
  const trimmed = line.replace(/^\s{0,3}/, "");
  let count = 0;
  while (count < trimmed.length && trimmed[count] === open.char) {
    count++;
  }
  if (count < open.length) {
    return false;
  }
  return BLANK_LINE_RE.test(trimmed.slice(count));
}

function findFrontmatterEndLine(lines: readonly string[]): number {
  if (lines.length < 2 || !FRONTMATTER_OPEN_RE.test(lines[0] ?? "")) {
    return -1;
  }
  for (let i = 1; i < lines.length; i++) {
    if (FRONTMATTER_CLOSE_RE.test(lines[i] ?? "")) {
      return i;
    }
  }
  return -1;
}

/**
 * Markdown文書から YAMLフロントマターおよびフェンスドコードブロックを除外し、
 * 空行区切りの段落一覧を 0-indexed の正確な元行番号付きで抽出する。
 */
export function parseParagraphs(content: string): ParsedParagraph[] {
  if (content.length === 0) {
    return [];
  }

  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const paragraphs: ParsedParagraph[] = [];

  let lineIndex = 0;
  const fmEnd = findFrontmatterEndLine(lines);
  if (fmEnd !== -1) {
    lineIndex = fmEnd + 1;
  }

  let activeFence: FenceInfo | null = null;
  let buffer: string[] = [];
  let blockStartLine = -1;
  let currentHeading: string | undefined;
  let blockHeading: string | undefined;

  const flushParagraph = (endLine: number): void => {
    if (buffer.length === 0 || blockStartLine === -1) {
      return;
    }
    const rawText = buffer.join("\n");
    const displayText = formatMarkdownForDisplay(rawText);
    if (displayText.trim().length === 0) {
      buffer = [];
      blockStartLine = -1;
      blockHeading = undefined;
      return;
    }
    const searchableText = buffer.join(" ");
    const displaySearchable = displayText.replace(/\n/g, " ");
    paragraphs.push({
      startLine: blockStartLine,
      endLine,
      rawText,
      searchableText,
      normalized: normalizeText(searchableText),
      displayText,
      displayNormalized: normalizeText(displaySearchable),
      heading: blockHeading,
    });
    buffer = [];
    blockStartLine = -1;
    blockHeading = undefined;
  };

  for (let i = lineIndex; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (activeFence !== null) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen !== null) {
      flushParagraph(i - 1);
      activeFence = fenceOpen;
      continue;
    }

    if (BLANK_LINE_RE.test(line)) {
      flushParagraph(i - 1);
      continue;
    }

    if (blockStartLine === -1) {
      blockStartLine = i;
      blockHeading = currentHeading;
    }

    const headingMatch = line.match(HEADING_LINE_RE);
    if (headingMatch && headingMatch[1]) {
      const formatted = formatMarkdownForDisplay(headingMatch[1]).trim();
      if (formatted.length > 0) {
        currentHeading = formatted;
      }
    }

    buffer.push(line);
  }

  flushParagraph(lines.length - 1);
  return paragraphs;
}
