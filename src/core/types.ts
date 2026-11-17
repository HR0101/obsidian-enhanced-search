/**
 * テキスト内の半開区間 [start, end) を表す文字インデックス範囲。
 */
export interface TextRange {
  start: number;
  end: number;
}

/**
 * NFKC正規化および小文字化の結果と、原文インデックスへの対応情報。
 */
export interface NormalizedText {
  normalized: string;
  /** normalized の各文字位置 i が原文で占める [start, end) 範囲 */
  normToRawRanges: TextRange[];
}

export type QueryTokenType =
  | "include"
  | "includePhrase"
  | "exclude"
  | "excludePhrase";

export interface QueryToken {
  type: QueryTokenType;
  raw: string;
  normalized: string;
}

export type QueryStatus = "empty" | "excludeOnly" | "valid";

export interface ParsedQuery {
  status: QueryStatus;
  includes: string[];
  excludes: string[];
  tokens: QueryToken[];
}

/**
 * Markdownファイルから抽出された1つの段落。
 */
export interface ParsedParagraph {
  /** 0始まりの元ファイル上の開始行番号 */
  startLine: number;
  /** 0始まりの元ファイル上の終了行番号 */
  endLine: number;
  /** 元のテキスト（行を \n で連結） */
  rawText: string;
  /** 検索・スニペット用の1行化テキスト（改行を半角スペース1つに置換） */
  searchableText: string;
  /** searchableText に対する正規化結果 */
  normalized: NormalizedText;
  /** Markdown記号を除去した表示用の整形テキスト */
  displayText: string;
  /** displayText (改行を半角スペース1つに置換) に対する正規化結果 */
  displayNormalized: NormalizedText;
  /** この段落の前に出現した直近の見出し（整形済み）。見出し自体の段落には親見出しを付与 */
  heading?: string;
}

export interface IndexedDocument {
  filePath: string;
  fileName: string;
  mtime: number;
  paragraphs: ParsedParagraph[];
}

export interface ParagraphMatch {
  filePath: string;
  startLine: number;
  endLine: number;
  snippet: string;
  highlightRanges: TextRange[];
  heading?: string;
}

export interface FileSearchGroup {
  filePath: string;
  fileName: string;
  mtime: number;
  totalMatchesInFile: number;
  matches: ParagraphMatch[];
}

export interface SearchResponse {
  queryStatus: QueryStatus;
  totalMatchingFiles: number;
  totalMatchingParagraphs: number;
  displayedParagraphs: number;
  isTruncated: boolean;
  groups: FileSearchGroup[];
}

export type SearchSortMode = "relevance" | "mtime";
export type SearchScope = "vault" | "folder" | "file";

export interface PathFilterOptions {
  mode: SearchScope;
  activeFilePath?: string;
  activeFolderPath?: string;
}

export interface SearchOptions {
  maxResults?: number;
  maxSnippetLength?: number;
  sortBy?: SearchSortMode;
  pathFilter?: PathFilterOptions;
}
