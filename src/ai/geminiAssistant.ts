import {
  runCliText,
  validateCliBackendReady,
  type CliRunRequest,
  type CliRunResult,
} from "./cliRunner";
import { extractKeywordsFromSpeech } from "../core/keywordExtractor";
import { normalizeText } from "../core/normalizer";
import { parseQuery } from "../core/queryParser";
import {
  collectHighlightRanges,
  createParagraphSnippet,
  findBestMatchLine,
  matchesPathFilter,
} from "../core/searchEngine";
import { searchSimilarDocuments } from "../core/similaritySearch";
import type {
  FileSearchGroup,
  IndexedDocument,
  ParagraphMatch,
  ParsedParagraph,
  PathFilterOptions,
  SearchResponse,
  SearchSortMode,
} from "../core/types";
import { VoiceError } from "../voice/audioRecorder";
import {
  isTransientHttpStatus,
  waitMs,
  type HttpRequestFn,
  type HttpResponseLike,
} from "../voice/speechTranscriber";
import {
  getAiBackendBadgeLabel,
  type VoiceSearchSettings,
} from "../voice/voiceConfig";

const MAX_RECALL_CANDIDATES = 24;
const MAX_CANDIDATE_TEXT_LEN = 420;
const MAX_QA_HISTORY_TURNS = 6;
const DEFAULT_MAX_SNIPPET_LENGTH = 240;
const GEMINI_AI_FALLBACK_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
] as const;

export interface GeminiQueryExpansion {
  keywords: string[];
  relatedTerms: string[];
  isQuestion: boolean;
}

export interface AiContextPassage {
  /** 1始まりの引用番号 ([1], [2], ...) */
  citationIndex: number;
  filePath: string;
  fileName: string;
  startLine: number;
  endLine: number;
  heading?: string;
  text: string;
  snippet: string;
  similarityScore: number;
  aiReason?: string;
}

export interface AiQaTurn {
  question: string;
  answer: string;
}

export interface AiSearchOptions {
  pathFilter?: PathFilterOptions;
  sortBy?: SearchSortMode;
  maxSnippetLength?: number;
  /** false の場合は関連文の探索・ランキングのみ行い、要約回答生成を省略する（既定: true） */
  generateAnswer?: boolean;
  retryDelayMs?: number;
  signal?: AbortSignal;
  cliExecutor?: CliExecutorFn;
  onStageChange?: (stageLabel: string) => void;
}

export interface AiSearchOutcome {
  userText: string;
  keywords: string[];
  relatedTerms: string[];
  queryString: string;
  answer: string;
  usedModel: string;
  response: SearchResponse;
  contextPassages: AiContextPassage[];
}

export interface AiFollowUpOutcome {
  answer: string;
  usedModel: string;
  contextPassages: AiContextPassage[];
}

interface RecallCandidate {
  id: number;
  doc: IndexedDocument;
  paragraph: ParsedParagraph;
  baseScore: number;
  matchedKeywords: string[];
  highlightTerms: string[];
}

interface GeminiContentPart {
  text?: string;
  thought?: boolean;
}

interface GeminiContent {
  role: "user" | "model";
  parts: Array<{ text: string }>;
}

function supportsThinkingLevel(model: string): boolean {
  return /^gemini-(3|4)/i.test(model.trim()) && !/transcribe/i.test(model);
}

export type CliExecutorFn = (req: CliRunRequest) => Promise<CliRunResult>;

export function validateAiSettings(
  settings: VoiceSearchSettings
): VoiceError | null {
  if (settings.aiBackend === "gemini-api") {
    if (!settings.geminiApiKey.trim()) {
      return new VoiceError(
        "config-missing",
        "Gemini API キーが設定されていません。APIキーなしで使う場合は、設定から Claude CLI / Codex CLI / Gemini CLI に切り替えてください。",
        true
      );
    }
    return null;
  }
  return validateCliBackendReady(settings.aiBackend, settings);
}

/** 後方互換エイリアス */
export const validateGeminiAiSettings = validateAiSettings;

function extractApiErrorMessage(res: HttpResponseLike): string {
  try {
    const parsed =
      res.json !== undefined && res.json !== null
        ? res.json
        : JSON.parse(res.text);
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as { error?: { message?: string } | string };
      if (typeof obj.error === "string" && obj.error.trim()) {
        return obj.error.trim();
      }
      if (
        typeof obj.error === "object" &&
        obj.error !== null &&
        typeof obj.error.message === "string"
      ) {
        return obj.error.message.trim();
      }
    }
  } catch {
    // ignore
  }
  return res.text.trim().slice(0, 160);
}

async function callGeminiTextSingleModel(
  model: string,
  apiKey: string,
  requestFn: HttpRequestFn,
  params: {
    contents: GeminiContent[];
    systemInstruction?: string;
    jsonMode?: boolean;
    temperature?: number;
  }
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const generationConfig: Record<string, unknown> = {
    temperature: params.temperature ?? 0.1,
  };
  if (params.jsonMode) {
    generationConfig["responseMimeType"] = "application/json";
  }
  if (supportsThinkingLevel(model)) {
    generationConfig["thinkingConfig"] = { thinkingLevel: "low" };
  }

  const payload: Record<string, unknown> = {
    contents: params.contents,
    generationConfig,
  };
  if (params.systemInstruction) {
    payload["systemInstruction"] = {
      parts: [{ text: params.systemInstruction }],
    };
  }

  let res: HttpResponseLike;
  try {
    res = await requestFn({
      url,
      method: "POST",
      contentType: "application/json",
      headers: {
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
      throw: false,
    });
  } catch (err) {
    throw new VoiceError(
      "network-error",
      `Gemini AI (${model}) への接続に失敗しました: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  if (res.status < 200 || res.status >= 300) {
    if (res.status === 401 || res.status === 403) {
      throw new VoiceError(
        "api-error",
        "Gemini API キーが無効またはアクセス権限がありません。プラグイン設定を確認してください。",
        true,
        res.status
      );
    }
    if (res.status === 404) {
      throw new VoiceError(
        "api-error",
        `指定したモデル (${model}) が見つかりません（404）。プラグイン設定でモデル名を確認してください。`,
        true,
        res.status
      );
    }
    if (res.status === 429) {
      throw new VoiceError(
        "api-error",
        "Gemini API の利用制限（レート制限）に達しました。少し待ってから再度お試しください。",
        false,
        res.status
      );
    }
    if (res.status === 503) {
      throw new VoiceError(
        "api-error",
        "Gemini サーバーが一時的に混み合っています（HTTP 503）。少し待ってから再度お試しください。",
        false,
        res.status
      );
    }
    const detail = extractApiErrorMessage(res);
    throw new VoiceError(
      "api-error",
      `Gemini AI エラー (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      false,
      res.status
    );
  }

  try {
    const parsed = (
      res.json !== undefined && res.json !== null
        ? res.json
        : JSON.parse(res.text)
    ) as {
      candidates?: Array<{
        content?: {
          parts?: GeminiContentPart[];
        };
      }>;
    };

    const parts = parsed.candidates?.[0]?.content?.parts ?? [];
    return parts
      .filter((p) => p && p.thought !== true && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("")
      .trim();
  } catch {
    throw new VoiceError(
      "api-error",
      "Gemini AI の応答を解析できませんでした。"
    );
  }
}

async function callGeminiText(
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn,
  params: {
    contents: GeminiContent[];
    systemInstruction?: string;
    jsonMode?: boolean;
    temperature?: number;
    retryDelayMs?: number;
    signal?: AbortSignal;
    onFallbackModel?: (fallbackModel: string) => void;
  }
): Promise<{ text: string; model: string }> {
  if (params.signal?.aborted) {
    throw new VoiceError("cancelled", "AI リクエストがキャンセルされました。");
  }

  const validationErr = validateAiSettings(settings);
  if (validationErr) {
    throw validationErr;
  }

  const apiKey = settings.geminiApiKey.trim();
  const primaryModel = settings.geminiSearchModel.trim() || "gemini-4-hydrogen";
  const retryDelayMs = params.retryDelayMs ?? 450;

  const attempts: Array<{ model: string; isFallback: boolean }> = [
    { model: primaryModel, isFallback: false },
    { model: primaryModel, isFallback: false },
  ];
  for (const fb of GEMINI_AI_FALLBACK_MODELS) {
    if (fb !== primaryModel) {
      attempts.push({ model: fb, isFallback: true });
    }
  }

  let lastError: VoiceError | null = null;
  for (let idx = 0; idx < attempts.length; idx++) {
    if (params.signal?.aborted) {
      throw new VoiceError("cancelled", "AI リクエストがキャンセルされました。");
    }
    const attempt = attempts[idx]!;
    if (attempt.isFallback) {
      params.onFallbackModel?.(attempt.model);
    }
    try {
      const text = await callGeminiTextSingleModel(
        attempt.model,
        apiKey,
        requestFn,
        params
      );
      if (params.signal?.aborted) {
        throw new VoiceError("cancelled", "AI リクエストがキャンセルされました。");
      }
      return { text, model: attempt.model };
    } catch (err) {
      const voiceErr =
        err instanceof VoiceError
          ? err
          : new VoiceError("api-error", String(err));
      lastError = voiceErr;

      if (voiceErr.code === "cancelled") {
        throw voiceErr;
      }
      if (voiceErr.httpStatus === 401 || voiceErr.httpStatus === 403) {
        throw voiceErr;
      }
      if (!attempt.isFallback && voiceErr.httpStatus === 404) {
        throw voiceErr;
      }

      const canContinue =
        isTransientHttpStatus(voiceErr.httpStatus) ||
        voiceErr.code === "network-error" ||
        (attempt.isFallback && voiceErr.httpStatus === 404);

      if (!canContinue || idx === attempts.length - 1) {
        throw voiceErr;
      }

      if (idx === 0 && retryDelayMs > 0) {
        await waitMs(retryDelayMs);
      }
    }
  }

  throw (
    lastError ??
    new VoiceError("api-error", "Gemini AI へのリクエストに失敗しました。")
  );
}

function flattenContentsToPrompt(contents: readonly GeminiContent[]): string {
  if (contents.length === 0) {
    return "";
  }
  if (contents.length === 1) {
    return contents[0]!.parts.map((p) => p.text).join("");
  }
  return contents
    .map((content) => {
      const roleLabel = content.role === "model" ? "Assistant" : "User";
      const body = content.parts.map((p) => p.text).join("");
      return `[${roleLabel}]\n${body}`;
    })
    .join("\n\n");
}

async function callAiText(
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn,
  params: {
    contents: GeminiContent[];
    systemInstruction?: string;
    jsonMode?: boolean;
    temperature?: number;
    retryDelayMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    cliExecutor?: CliExecutorFn;
    onFallbackModel?: (fallbackModel: string) => void;
  }
): Promise<{ text: string; model: string }> {
  if (params.signal?.aborted) {
    throw new VoiceError("cancelled", "AI リクエストがキャンセルされました。");
  }

  if (settings.aiBackend === "gemini-api" || !params.cliExecutor) {
    const validationErr = validateAiSettings(settings);
    if (validationErr) {
      throw validationErr;
    }
  }

  if (settings.aiBackend === "gemini-api") {
    return callGeminiText(settings, requestFn, params);
  }

  const prompt = flattenContentsToPrompt(params.contents);
  const jsonRule =
    "余計な説明や前置き、Markdown の補足文は書かず、有効な JSON オブジェクトのみを出力してください。";
  const systemInstruction = params.jsonMode
    ? params.systemInstruction
      ? `${params.systemInstruction}\n\n${jsonRule}`
      : jsonRule
    : params.systemInstruction;

  const exec = params.cliExecutor ?? runCliText;
  const result = await exec({
    backend: settings.aiBackend,
    prompt,
    systemInstruction,
    settings,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });

  return {
    text: result.text,
    model: result.modelLabel,
  };
}

function parseJsonLoose<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const fenceStripped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(fenceStripped) as T;
  } catch {
    const firstBrace = fenceStripped.indexOf("{");
    const lastBrace = fenceStripped.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(fenceStripped.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function sanitizeTermList(raw: unknown, maxCount: number): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      continue;
    }
    const cleaned = item
      .replace(/["\r\n]/g, "")
      .replace(/^-+/, "")
      .trim();
    if (!cleaned) {
      continue;
    }
    const norm = normalizeText(cleaned).normalized;
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(cleaned);
    if (out.length >= maxCount) {
      break;
    }
  }
  return out;
}

/**
 * ユーザーの発話・入力文から、中核キーワードとノート検索用の同義語・関連語を AI で展開する。
 */
export async function expandQueryWithGemini(
  userText: string,
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn,
  options?: {
    retryDelayMs?: number;
    signal?: AbortSignal;
    cliExecutor?: CliExecutorFn;
  }
): Promise<GeminiQueryExpansion> {
  const maxKeywords = Math.max(3, Math.min(12, settings.maxExtractedKeywords));

  const prompt = [
    "ユーザーの発話または検索文から、Obsidian の Markdown ノート内を検索するためのキーワードを JSON で抽出してください。",
    `出力形式 (JSON のみ): {"keywords": string[], "relatedTerms": string[], "isQuestion": boolean}`,
    `- keywords: 入力文の中核となる重要単語（最大 ${maxKeywords} 語。助詞・フィラー・検索依頼語は除外）`,
    "- relatedTerms: ノート本文で使われそうな言い換え・同義語・日英対応語・関連概念（最大 8 語）",
    "- isQuestion: 入力が質問・確認・説明要求なら true、単なる検索語なら false",
    "",
    `入力文: ${userText}`,
  ].join("\n");

  const { text: raw } = await callAiText(settings, requestFn, {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    jsonMode: true,
    temperature: 0,
    retryDelayMs: options?.retryDelayMs,
    signal: options?.signal,
    cliExecutor: options?.cliExecutor,
  });

  const parsed = parseJsonLoose<{
    keywords?: unknown;
    relatedTerms?: unknown;
    isQuestion?: unknown;
  }>(raw);

  return {
    keywords: sanitizeTermList(parsed?.keywords, maxKeywords),
    relatedTerms: sanitizeTermList(parsed?.relatedTerms, 8),
    isQuestion: Boolean(parsed?.isQuestion),
  };
}

function truncateForPrompt(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxLen)}...`;
}

function buildParagraphKey(filePath: string, startLine: number): string {
  return `${filePath}::${startLine}`;
}

/**
 * Gemini が展開したキーワード＋関連語とローカル抽出語を組み合わせて、
 * Vault 全体から高速に候補段落（最大 24 件）を収集する。
 */
function recallCandidatesForAi(
  documents: readonly IndexedDocument[],
  userText: string,
  coreKeywords: readonly string[],
  relatedTerms: readonly string[],
  excludes: readonly string[],
  pathFilter?: PathFilterOptions
): RecallCandidate[] {
  const docByPath = new Map<string, IndexedDocument>();
  const paragraphLookup = new Map<string, { doc: IndexedDocument; paragraph: ParsedParagraph }>();

  for (const doc of documents) {
    if (!matchesPathFilter(doc.filePath, pathFilter)) {
      continue;
    }
    docByPath.set(doc.filePath, doc);
    for (const p of doc.paragraphs) {
      // findBestMatchLine で startLine が段落内の行になることがあるため全行範囲から引けるよう保持
      paragraphLookup.set(buildParagraphKey(doc.filePath, p.startLine), {
        doc,
        paragraph: p,
      });
    }
  }

  const findParagraphForMatch = (
    filePath: string,
    line: number
  ): { doc: IndexedDocument; paragraph: ParsedParagraph } | null => {
    const exact = paragraphLookup.get(buildParagraphKey(filePath, line));
    if (exact) {
      return exact;
    }
    const doc = docByPath.get(filePath);
    if (!doc) {
      return null;
    }
    const found = doc.paragraphs.find(
      (p) => line >= p.startLine && line <= p.endLine
    );
    return found ? { doc, paragraph: found } : null;
  };

  const candidateMap = new Map<string, RecallCandidate>();

  const runRecallPass = (terms: readonly string[], weightScale: number): void => {
    const rawTerms = [
      ...terms.map((t) => (/\s/.test(t) ? `"${t}"` : t)),
      ...excludes.map((ex) => (/\s/.test(ex) ? `-"${ex}"` : `-${ex}`)),
    ].join(" ");
    const parsed = parseQuery(rawTerms);
    if (parsed.status !== "valid") {
      return;
    }
    const res = searchSimilarDocuments(documents, parsed, {
      maxResults: MAX_RECALL_CANDIDATES * 2,
      pathFilter,
      sortBy: "relevance",
    });

    for (const group of res.groups) {
      for (const m of group.matches) {
        const resolved = findParagraphForMatch(m.filePath, m.startLine);
        if (!resolved) {
          continue;
        }
        const key = buildParagraphKey(
          resolved.doc.filePath,
          resolved.paragraph.startLine
        );
        const weightedScore = (m.similarityScore ?? 30) * weightScale;
        const existing = candidateMap.get(key);
        if (existing) {
          existing.baseScore = Math.max(existing.baseScore, weightedScore);
          for (const kw of m.matchedKeywords ?? []) {
            if (!existing.matchedKeywords.includes(kw)) {
              existing.matchedKeywords.push(kw);
            }
            if (!existing.highlightTerms.includes(kw)) {
              existing.highlightTerms.push(kw);
            }
          }
        } else {
          const matched = [...(m.matchedKeywords ?? [])];
          candidateMap.set(key, {
            id: 0,
            doc: resolved.doc,
            paragraph: resolved.paragraph,
            baseScore: weightedScore,
            matchedKeywords: matched,
            highlightTerms: [...matched],
          });
        }
      }
    }
  };

  // パス1: 中核キーワードでの類似検索（高優先）
  if (coreKeywords.length > 0) {
    runRecallPass(coreKeywords, 1.0);
  }
  // パス2: 関連語・同義語を含めた広域リコール
  if (relatedTerms.length > 0) {
    runRecallPass([...coreKeywords, ...relatedTerms], 0.85);
    runRecallPass(relatedTerms, 0.72);
  }
  // パス3: ローカル形態素抽出によるフォールバック
  if (candidateMap.size < 6) {
    const local = extractKeywordsFromSpeech(userText, {
      documents,
      maxKeywords: 8,
    });
    if (local.keywords.length > 0) {
      runRecallPass(
        local.keywords.map((k) => k.text),
        0.9
      );
    }
  }

  let list = Array.from(candidateMap.values());
  list.sort((a, b) => {
    if (Math.abs(b.baseScore - a.baseScore) > 1e-6) {
      return b.baseScore - a.baseScore;
    }
    return b.doc.mtime - a.doc.mtime;
  });

  // 候補0件でも対象スコープが小規模（<= 30段落）なら直接渡して意味検索に委ねる
  if (list.length === 0) {
    const fallbackAll: RecallCandidate[] = [];
    for (const doc of docByPath.values()) {
      for (const p of doc.paragraphs) {
        if (p.displayText.trim().length === 0) {
          continue;
        }
        const normBody = p.displayNormalized.normalized;
        if (excludes.some((ex) => normBody.includes(ex))) {
          continue;
        }
        fallbackAll.push({
          id: 0,
          doc,
          paragraph: p,
          baseScore: 20,
          matchedKeywords: [],
          highlightTerms: [],
        });
      }
    }
    if (fallbackAll.length <= 30) {
      list = fallbackAll;
    }
  }

  const sliced = list.slice(0, MAX_RECALL_CANDIDATES);
  sliced.forEach((item, idx) => {
    item.id = idx + 1;
  });
  return sliced;
}

/**
 * AI 回答内の引用番号 [origId] を、最終表示順の [newRank] へ一括置換する。
 */
export function remapCitationsInAnswer(
  answer: string,
  oldToNewMap: ReadonlyMap<number, number>
): string {
  if (!answer || oldToNewMap.size === 0) {
    return answer;
  }
  return answer.replace(/\[(\d+)\]/g, (full, numStr: string) => {
    const oldId = Number.parseInt(numStr, 10);
    const mapped = oldToNewMap.get(oldId);
    return mapped !== undefined ? `[${mapped}]` : full;
  });
}

function buildPassageContextBlock(
  items: ReadonlyArray<{
    id: number;
    filePath: string;
    heading?: string;
    startLine: number;
    text: string;
  }>
): string {
  return items
    .map((item) => {
      const headingPart = item.heading ? ` / 見出し: ${item.heading}` : "";
      return `[${item.id}] ${item.filePath} (L${item.startLine + 1}${headingPart})\n${truncateForPrompt(item.text, MAX_CANDIDATE_TEXT_LEN)}`;
    })
    .join("\n\n");
}

/**
 * Gemini (gemini-4-hydrogen 等) を使って、
 * 1) 発話・入力文のキーワード展開＆同義語展開
 * 2) Vault からの高速候補リコール
 * 3) Gemini による意味的ランキング・関連理由生成・ノート根拠付き回答生成
 * を実行する。
 */
export async function searchAndAnswerWithGemini(
  documents: readonly IndexedDocument[],
  userText: string,
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn,
  options?: AiSearchOptions
): Promise<AiSearchOutcome> {
  const cleanedInput = userText.replace(/\s+/g, " ").trim();
  const maxSnippetLength =
    options?.maxSnippetLength ?? DEFAULT_MAX_SNIPPET_LENGTH;
  const sortBy = options?.sortBy ?? "relevance";
  const modelName = getAiBackendBadgeLabel(settings);

  const parsedRaw = parseQuery(cleanedInput);
  const excludes = parsedRaw.excludes;

  // Step 1: キーワード＋関連語展開
  options?.onStageChange?.(`${modelName} でキーワードと関連語を抽出中...`);
  const localExtracted = extractKeywordsFromSpeech(cleanedInput, {
    documents,
    maxKeywords: settings.maxExtractedKeywords,
  });

  let expansion: GeminiQueryExpansion;
  try {
    expansion = await expandQueryWithGemini(cleanedInput, settings, requestFn, {
      retryDelayMs: options?.retryDelayMs,
      signal: options?.signal,
      cliExecutor: options?.cliExecutor,
    });
  } catch (err) {
    // 認証エラー・モデル404・ユーザーキャンセルはそのまま通知する
    if (
      err instanceof VoiceError &&
      (err.needsSettings || err.code === "cancelled")
    ) {
      throw err;
    }
    expansion = {
      keywords: localExtracted.keywords.map((k) => k.text),
      relatedTerms: [],
      isQuestion: /[？?]$/.test(cleanedInput),
    };
  }

  const coreKeywords =
    expansion.keywords.length > 0
      ? expansion.keywords
      : localExtracted.keywords.map((k) => k.text);
  const queryString =
    coreKeywords.length > 0
      ? coreKeywords.map((k) => (/\s/.test(k) ? `"${k}"` : k)).join(" ")
      : cleanedInput;

  // Step 2: ローカル高速リコール
  const candidates = recallCandidatesForAi(
    documents,
    cleanedInput,
    coreKeywords,
    expansion.relatedTerms,
    excludes,
    options?.pathFilter
  );

  if (candidates.length === 0) {
    return {
      userText: cleanedInput,
      keywords: coreKeywords,
      relatedTerms: expansion.relatedTerms,
      queryString,
      answer:
        "検索対象の範囲内に、この内容に関連するノート段落が見つかりませんでした。検索範囲を「すべて」にするか、別の表現でお試しください。",
      usedModel: modelName,
      response: {
        queryStatus: "valid",
        mode: "similar",
        totalMatchingFiles: 0,
        totalMatchingParagraphs: 0,
        displayedParagraphs: 0,
        isTruncated: false,
        groups: [],
      },
      contextPassages: [],
    };
  }

  // Step 3: Gemini による意味的ランキング（および任意の根拠付き回答生成）
  const shouldGenerateAnswer = options?.generateAnswer !== false;
  options?.onStageChange?.(`${modelName} で関連する文章を探索中...`);

  const candidateBlock = buildPassageContextBlock(
    candidates.map((c) => ({
      id: c.id,
      filePath: c.doc.filePath,
      heading: c.paragraph.heading,
      startLine: c.paragraph.startLine,
      text: c.paragraph.displayText || c.paragraph.rawText,
    }))
  );

  const rerankPrompt = shouldGenerateAnswer
    ? [
        "あなたは Obsidian ノートの検索アシスタントです。",
        "以下のユーザー入力とノート段落候補を比較し、意味的に関連度の高い段落を選んでランキングし、ノート内容だけを根拠に簡潔な日本語で回答・要約してください。",
        "",
        "出力形式 (JSON のみ):",
        '{"answer": "ノートに基づく簡潔な回答または要約（根拠箇所を [番号] で引用）", "ranked": [{"id": 候補番号, "score": 1〜100の整数, "reason": "関連理由を35文字以内の日本語で"}]}',
        "",
        "ルール:",
        "- ranked には関連する段落のみ（最大 12 件）を関連度の高い順に含めてください。無関係な段落は除外してください。",
        "- もし有力な関連段落が1つもない場合、ranked は空配列にし、answer にその旨を正直に書いてください。",
        "- answer では必ずノート候補に書かれている事実のみを述べ、根拠となる候補番号を [1] や [2] のように記載してください。",
        "",
        `ユーザー入力: ${cleanedInput}`,
        "",
        "ノート段落候補:",
        candidateBlock,
      ].join("\n")
    : [
        "あなたは Obsidian ノートの検索アシスタントです。",
        "以下のユーザー入力とノート段落候補を比較し、意味的に関連度の高い段落を選んでランキングしてください。",
        "",
        "出力形式 (JSON のみ):",
        '{"ranked": [{"id": 候補番号, "score": 1〜100の整数, "reason": "関連理由を35文字以内の日本語で"}]}',
        "",
        "ルール:",
        "- ranked には関連する段落のみ（最大 12 件）を関連度の高い順に含めてください。無関係な段落は除外してください。",
        "- もし有力な関連段落が1つもない場合、ranked は空配列にしてください。",
        "",
        `ユーザー入力: ${cleanedInput}`,
        "",
        "ノート段落候補:",
        candidateBlock,
      ].join("\n");

  const { text: rawRerank, model: usedModel } = await callAiText(
    settings,
    requestFn,
    {
      contents: [{ role: "user", parts: [{ text: rerankPrompt }] }],
      jsonMode: true,
      temperature: 0.1,
      retryDelayMs: options?.retryDelayMs,
      signal: options?.signal,
      cliExecutor: options?.cliExecutor,
      onFallbackModel: (fbModel) => {
        options?.onStageChange?.(
          `${modelName} が混雑中のため ${fbModel} で関連文章を探索中...`
        );
      },
    }
  );

  const parsedRerank = parseJsonLoose<{
    answer?: unknown;
    ranked?: Array<{
      id?: unknown;
      score?: unknown;
      reason?: unknown;
    }>;
  }>(rawRerank);

  const candidateById = new Map<number, RecallCandidate>();
  for (const c of candidates) {
    candidateById.set(c.id, c);
  }

  interface RankedItem {
    candidate: RecallCandidate;
    score: number;
    reason: string;
    citationIndex: number;
  }

  const rankedItems: RankedItem[] = [];
  const usedIds = new Set<number>();

  if (Array.isArray(parsedRerank?.ranked)) {
    for (const entry of parsedRerank.ranked) {
      if (!entry || typeof entry.id !== "number") {
        continue;
      }
      const id = Math.round(entry.id);
      const cand = candidateById.get(id);
      if (!cand || usedIds.has(id)) {
        continue;
      }
      usedIds.add(id);
      const score =
        typeof entry.score === "number" && Number.isFinite(entry.score)
          ? Math.max(1, Math.min(100, Math.round(entry.score)))
          : Math.max(1, Math.min(100, Math.round(cand.baseScore)));
      const reason =
        typeof entry.reason === "string" ? entry.reason.trim().slice(0, 80) : "";
      rankedItems.push({
        candidate: cand,
        score,
        reason,
        citationIndex: 0,
      });
    }
  }

  // AI が空リストを返したが回答で候補を引用している／JSONパースに失敗した場合の安全フォールバック
  if (rankedItems.length === 0 && !Array.isArray(parsedRerank?.ranked)) {
    for (const cand of candidates.slice(0, 8)) {
      rankedItems.push({
        candidate: cand,
        score: Math.max(1, Math.min(95, Math.round(cand.baseScore))),
        reason: "",
        citationIndex: 0,
      });
    }
  }

  rankedItems.sort((a, b) => b.score - a.score);

  const oldToNewCitation = new Map<number, number>();
  rankedItems.forEach((item, idx) => {
    item.citationIndex = idx + 1;
    oldToNewCitation.set(item.candidate.id, item.citationIndex);
  });

  const rawAnswer =
    shouldGenerateAnswer && typeof parsedRerank?.answer === "string"
      ? parsedRerank.answer.trim()
      : "";
  const answer = remapCitationsInAnswer(rawAnswer, oldToNewCitation);

  // ハイライト候補語（中核語 + 関連語のうち正規化済み）
  const allHighlightNorms = [
    ...coreKeywords.map((k) => normalizeText(k).normalized),
    ...expansion.relatedTerms.map((k) => normalizeText(k).normalized),
  ].filter((t) => t.length > 0);

  // ファイルグループ化（AI ランキング順を尊重）
  interface GroupedEntry {
    doc: IndexedDocument;
    bestScore: number;
    matches: ParagraphMatch[];
  }
  const groupMap = new Map<string, GroupedEntry>();
  const contextPassages: AiContextPassage[] = [];

  for (const item of rankedItems) {
    const { candidate, score, reason, citationIndex } = item;
    const { doc, paragraph } = candidate;

    const matchedHighlightTerms = allHighlightNorms.filter(
      (term) =>
        paragraph.displayNormalized.normalized.includes(term) ||
        paragraph.normalized.normalized.includes(term)
    );
    const termsForSnippet =
      matchedHighlightTerms.length > 0
        ? matchedHighlightTerms
        : candidate.highlightTerms;

    const { snippet, highlightRanges } = createParagraphSnippet(
      paragraph,
      termsForSnippet,
      maxSnippetLength
    );
    const bestLine = findBestMatchLine(paragraph, termsForSnippet);

    let headingHighlightRanges = undefined;
    if (paragraph.heading && allHighlightNorms.length > 0) {
      const headingNorm = normalizeText(paragraph.heading);
      const headingMatched = allHighlightNorms.filter((t) =>
        headingNorm.normalized.includes(t)
      );
      if (headingMatched.length > 0) {
        headingHighlightRanges = collectHighlightRanges(
          headingNorm,
          headingMatched
        ).highlightRanges;
      }
    }

    const match: ParagraphMatch = {
      filePath: doc.filePath,
      startLine: bestLine,
      endLine: paragraph.endLine,
      snippet,
      highlightRanges,
      heading: paragraph.heading,
      headingHighlightRanges,
      similarityScore: score,
      matchedKeywords:
        matchedHighlightTerms.length > 0
          ? matchedHighlightTerms
          : candidate.matchedKeywords,
      aiReason: reason || undefined,
      citationIndex,
    };

    contextPassages.push({
      citationIndex,
      filePath: doc.filePath,
      fileName: doc.fileName,
      startLine: bestLine,
      endLine: paragraph.endLine,
      heading: paragraph.heading,
      text: paragraph.displayText || paragraph.rawText,
      snippet,
      similarityScore: score,
      aiReason: reason || undefined,
    });

    const existingGroup = groupMap.get(doc.filePath);
    if (existingGroup) {
      existingGroup.bestScore = Math.max(existingGroup.bestScore, score);
      existingGroup.matches.push(match);
    } else {
      groupMap.set(doc.filePath, {
        doc,
        bestScore: score,
        matches: [match],
      });
    }
  }

  const groupedList = Array.from(groupMap.values());
  groupedList.sort((a, b) => {
    if (sortBy === "mtime") {
      if (b.doc.mtime !== a.doc.mtime) {
        return b.doc.mtime - a.doc.mtime;
      }
      return b.bestScore - a.bestScore;
    }
    if (b.bestScore !== a.bestScore) {
      return b.bestScore - a.bestScore;
    }
    return b.doc.mtime - a.doc.mtime;
  });

  const groups: FileSearchGroup[] = groupedList.map((g) => ({
    filePath: g.doc.filePath,
    fileName: g.doc.fileName,
    mtime: g.doc.mtime,
    totalMatchesInFile: g.matches.length,
    matches: g.matches,
  }));

  const response: SearchResponse = {
    queryStatus: "valid",
    mode: "similar",
    totalMatchingFiles: groups.length,
    totalMatchingParagraphs: rankedItems.length,
    displayedParagraphs: rankedItems.length,
    isTruncated: false,
    groups,
  };

  return {
    userText: cleanedInput,
    keywords: coreKeywords,
    relatedTerms: expansion.relatedTerms,
    queryString,
    answer,
    usedModel,
    response,
    contextPassages,
  };
}

function mergeExtraRecalledPassages(
  question: string,
  basePassages: readonly AiContextPassage[],
  documents: readonly IndexedDocument[],
  pathFilter?: PathFilterOptions,
  limit = 6
): AiContextPassage[] {
  const mergedPassages: AiContextPassage[] = [...basePassages];
  const seenKeys = new Set(
    mergedPassages.map((p) => buildParagraphKey(p.filePath, p.startLine))
  );

  const extractedQ = extractKeywordsFromSpeech(question, {
    documents,
    maxKeywords: 6,
  });
  if (extractedQ.queryString.length === 0) {
    return mergedPassages;
  }

  const extraRes = searchSimilarDocuments(
    documents,
    parseQuery(extractedQ.queryString),
    {
      maxResults: Math.max(8, limit + 2),
      pathFilter,
    }
  );
  let added = 0;
  for (const g of extraRes.groups) {
    for (const m of g.matches) {
      if (added >= limit) {
        return mergedPassages;
      }
      const key = buildParagraphKey(m.filePath, m.startLine);
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      mergedPassages.push({
        citationIndex: mergedPassages.length + 1,
        filePath: m.filePath,
        fileName: g.fileName,
        startLine: m.startLine,
        endLine: m.endLine,
        heading: m.heading,
        text: m.snippet,
        snippet: m.snippet,
        similarityScore: m.similarityScore ?? 50,
      });
      added++;
    }
  }
  return mergedPassages;
}

/**
 * 音声で入力された文そのものを直接 AI (CLI または Gemini API) に聞く。
 * 関連文 [1]〜[N] に根拠がある場合は引用しつつ、ノートに書かれていない部分も
 * 直接の質問として分かりやすく回答する。
 */
export async function askDirectQuestionWithGemini(
  spokenText: string,
  currentPassages: readonly AiContextPassage[],
  documents: readonly IndexedDocument[],
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn,
  options?: {
    pathFilter?: PathFilterOptions;
    retryDelayMs?: number;
    signal?: AbortSignal;
    cliExecutor?: CliExecutorFn;
  }
): Promise<AiFollowUpOutcome> {
  const cleanedText = spokenText.replace(/\s+/g, " ").trim();
  if (!cleanedText) {
    throw new VoiceError("api-error", "質問する文章がありません。");
  }

  const mergedPassages =
    currentPassages.length > 0
      ? [...currentPassages]
      : mergeExtraRecalledPassages(
          cleanedText,
          [],
          documents,
          options?.pathFilter,
          8
        );

  const passageText =
    mergedPassages.length > 0
      ? buildPassageContextBlock(
          mergedPassages.map((p) => ({
            id: p.citationIndex,
            filePath: p.filePath,
            heading: p.heading,
            startLine: p.startLine,
            text: p.text,
          }))
        )
      : "";

  const systemInstruction = [
    "あなたは Obsidian ユーザーのアシスタントです。",
    "ユーザーが音声で入力した文章・質問に対して、分かりやすく簡潔な日本語で直接回答してください。",
    "関連するノート抜粋が提供されており質問に役立つ場合は、ノート内の根拠を [1] や [2] のように番号で引用して回答に織り込んでください。",
    "ノート抜粋に十分な情報がない場合でも、ノートにある内容と一般的な解説を明確に分けて、質問自体にしっかり答えてください。",
  ].join("\n");

  const prompt = passageText
    ? `入力された文:\n${cleanedText}\n\n参考用の関連ノート抜粋:\n${passageText}`
    : `入力された文:\n${cleanedText}`;

  const { text: answer, model: usedModel } = await callAiText(
    settings,
    requestFn,
    {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      systemInstruction,
      jsonMode: false,
      temperature: 0.25,
      retryDelayMs: options?.retryDelayMs,
      signal: options?.signal,
      cliExecutor: options?.cliExecutor,
    }
  );

  return {
    answer: answer || "回答を生成できませんでした。",
    usedModel,
    contextPassages: mergedPassages,
  };
}

/**
 * 現在の検索結果（および入力された音声文・追加リコール段落）を根拠として、
 * ユーザーの追加質問に AI (CLI または Gemini API) がマルチターンで回答する。
 */
export async function askFollowUpQuestionWithGemini(
  question: string,
  currentPassages: readonly AiContextPassage[],
  history: readonly AiQaTurn[],
  documents: readonly IndexedDocument[],
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn,
  options?: {
    pathFilter?: PathFilterOptions;
    initialContextText?: string;
    retryDelayMs?: number;
    signal?: AbortSignal;
    cliExecutor?: CliExecutorFn;
  }
): Promise<AiFollowUpOutcome> {
  const cleanedQuestion = question.replace(/\s+/g, " ").trim();
  if (!cleanedQuestion) {
    throw new VoiceError("api-error", "質問文を入力してください。");
  }

  // 既存の根拠段落に、質問文からローカル追加リコールした関連段落を最大6件補完する
  const mergedPassages = mergeExtraRecalledPassages(
    cleanedQuestion,
    currentPassages,
    documents,
    options?.pathFilter,
    6
  );

  const passageText =
    mergedPassages.length > 0
      ? buildPassageContextBlock(
          mergedPassages.map((p) => ({
            id: p.citationIndex,
            filePath: p.filePath,
            heading: p.heading,
            startLine: p.startLine,
            text: p.text,
          }))
        )
      : "（該当するノート抜粋はありません）";

  const systemInstruction = [
    "あなたはユーザーの Obsidian ノートを参照して質問に答えるアシスタントです。",
    "提供されたノート抜粋 [1]〜[N] や元の入力文を踏まえて、簡潔で分かりやすい日本語で回答してください。",
    "ノート抜粋を参照した箇所は文中に [1] や [2] のように番号で引用してください。",
    "ノート抜粋に書かれていない事柄を補足する場合は、ノート記載内容と区別して明示してください。",
  ].join("\n");

  const initialIntro = options?.initialContextText?.trim()
    ? `元の入力文:\n${options.initialContextText.trim()}\n\n以下が参照対象のノート抜粋です:\n\n${passageText}`
    : `以下が参照対象のノート抜粋です:\n\n${passageText}`;

  const contents: GeminiContent[] = [
    {
      role: "user",
      parts: [{ text: initialIntro }],
    },
    {
      role: "model",
      parts: [
        {
          text: "承知しました。元の入力文とノート抜粋を根拠として、引用番号付きで質問にお答えします。",
        },
      ],
    },
  ];

  const recentHistory = history.slice(-MAX_QA_HISTORY_TURNS);
  for (const turn of recentHistory) {
    contents.push({ role: "user", parts: [{ text: turn.question }] });
    contents.push({ role: "model", parts: [{ text: turn.answer }] });
  }
  contents.push({ role: "user", parts: [{ text: cleanedQuestion }] });

  const { text: answer, model: usedModel } = await callAiText(
    settings,
    requestFn,
    {
      contents,
      systemInstruction,
      jsonMode: false,
      temperature: 0.2,
      retryDelayMs: options?.retryDelayMs,
      signal: options?.signal,
      cliExecutor: options?.cliExecutor,
    }
  );

  return {
    answer: answer || "回答を生成できませんでした。",
    usedModel,
    contextPassages: mergedPassages,
  };
}

/**
 * 設定画面の接続テスト用軽量リクエスト。
 */
export async function testAiBackendConnection(
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn,
  options?: {
    signal?: AbortSignal;
    cliExecutor?: CliExecutorFn;
  }
): Promise<{ model: string; responseText: string }> {
  const { text, model } = await callAiText(settings, requestFn, {
    contents: [
      {
        role: "user",
        parts: [{ text: "Reply strictly with the single word: OK" }],
      },
    ],
    jsonMode: false,
    temperature: 0,
    retryDelayMs: 0,
    timeoutMs: 30_000,
    signal: options?.signal,
    cliExecutor: options?.cliExecutor,
  });

  return {
    model,
    responseText: text.trim() || "OK",
  };
}
