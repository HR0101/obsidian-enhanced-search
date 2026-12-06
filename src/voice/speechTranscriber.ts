import { VoiceError, type RecordedAudio } from "./audioRecorder";
import {
  buildMultipartFormData,
  uint8ArrayToBase64,
  type MultipartField,
} from "./multipart";
import type { VoiceSearchSettings } from "./voiceConfig";

export interface HttpRequestParams {
  url: string;
  method: string;
  contentType?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  throw?: boolean;
}

export interface HttpResponseLike {
  status: number;
  text: string;
  json?: unknown;
}

export type HttpRequestFn = (
  params: HttpRequestParams
) => Promise<HttpResponseLike>;

const OPENAI_TRANSCRIPTION_URL = "https://api.openai.com/v1/audio/transcriptions";
const GROQ_TRANSCRIPTION_URL =
  "https://api.groq.com/openai/v1/audio/transcriptions";
const GEMINI_INTERACTIONS_URL =
  "https://generativelanguage.googleapis.com/v1beta/interactions";

export function isGeminiTranscribeModel(model: string): boolean {
  return /^gemini-.*transcribe/i.test(model.trim());
}

function supportsThinkingLevel(model: string): boolean {
  return /^gemini-(3|4)/i.test(model.trim()) && !isGeminiTranscribeModel(model);
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 録音を開始する前に、選択中のプロバイダ設定が揃っているかを検証する。
 */
export function validateVoiceSettings(
  settings: VoiceSearchSettings
): VoiceError | null {
  switch (settings.provider) {
    case "openai":
      if (!settings.openaiApiKey.trim()) {
        return new VoiceError(
          "config-missing",
          "OpenAI API キーが設定されていません。プラグイン設定から入力してください。",
          true
        );
      }
      return null;

    case "groq":
      if (!settings.groqApiKey.trim()) {
        return new VoiceError(
          "config-missing",
          "Groq API キーが設定されていません。プラグイン設定から入力してください。",
          true
        );
      }
      return null;

    case "local-whisper":
      if (!settings.localWhisperEndpoint.trim() || !isValidHttpUrl(settings.localWhisperEndpoint.trim())) {
        return new VoiceError(
          "config-missing",
          "ローカルWhisperサーバーの有効なURL（http://...）を設定してください。",
          true
        );
      }
      return null;

    case "gemini":
      if (!settings.geminiApiKey.trim()) {
        return new VoiceError(
          "config-missing",
          "Gemini API キーが設定されていません。プラグイン設定から入力してください。",
          true
        );
      }
      return null;
  }
}

function extractErrorDetail(res: HttpResponseLike): string {
  try {
    const parsed =
      res.json !== undefined && res.json !== null
        ? res.json
        : JSON.parse(res.text);
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as {
        error?: { message?: string } | string;
        message?: string;
        detail?: string;
      };
      if (typeof obj.error === "string" && obj.error.trim()) {
        return obj.error.trim();
      }
      if (
        typeof obj.error === "object" &&
        obj.error !== null &&
        typeof obj.error.message === "string" &&
        obj.error.message.trim()
      ) {
        return obj.error.message.trim();
      }
      if (typeof obj.message === "string" && obj.message.trim()) {
        return obj.message.trim();
      }
      if (typeof obj.detail === "string" && obj.detail.trim()) {
        return obj.detail.trim();
      }
    }
  } catch {
    // non-JSON response
  }
  return res.text.trim().slice(0, 160);
}

function toHttpVoiceError(
  res: HttpResponseLike,
  provider: VoiceSearchSettings["provider"]
): VoiceError {
  const detail = extractErrorDetail(res);
  if (res.status === 401 || res.status === 403) {
    return new VoiceError(
      "api-error",
      "APIキーが無効またはアクセス権限がありません。プラグイン設定を確認してください。",
      true
    );
  }
  if (res.status === 404) {
    return new VoiceError(
      "api-error",
      provider === "local-whisper"
        ? "ローカルWhisperサーバーのエンドポイントが見つかりません（404）。URL設定を確認してください。"
        : "指定したモデルまたはAPIエンドポイントが見つかりません（404）。設定を確認してください。",
      true
    );
  }
  if (res.status === 429) {
    return new VoiceError(
      "api-error",
      "APIの利用制限（レート制限）に達しました。少し待ってから再度お試しください。"
    );
  }
  return new VoiceError(
    "api-error",
    `音声認識APIエラー (HTTP ${res.status})${detail ? `: ${detail}` : ""}`
  );
}

async function transcribeOpenAICompatible(
  audio: RecordedAudio,
  endpoint: string,
  apiKey: string,
  model: string,
  language: string,
  provider: VoiceSearchSettings["provider"],
  requestFn: HttpRequestFn
): Promise<string> {
  const fields: MultipartField[] = [
    {
      name: "file",
      filename: audio.filename,
      contentType: audio.mimeType,
      data: audio.data,
    },
    {
      name: "response_format",
      value: "json",
    },
  ];

  if (model.trim().length > 0) {
    fields.push({ name: "model", value: model.trim() });
  }
  if (language.trim().length > 0) {
    fields.push({ name: "language", value: language.trim() });
  }

  const payload = buildMultipartFormData(fields);
  const headers: Record<string, string> = {};
  if (apiKey.trim().length > 0) {
    headers["Authorization"] = `Bearer ${apiKey.trim()}`;
  }

  let res: HttpResponseLike;
  try {
    res = await requestFn({
      url: endpoint,
      method: "POST",
      contentType: payload.contentType,
      headers,
      body: payload.body,
      throw: false,
    });
  } catch (err) {
    throw new VoiceError(
      "network-error",
      provider === "local-whisper"
        ? "ローカルWhisperサーバーに接続できませんでした。サーバーの起動状態とURLを確認してください。"
        : `音声認識サーバーへの接続に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      provider === "local-whisper"
    );
  }

  if (res.status < 200 || res.status >= 300) {
    throw toHttpVoiceError(res, provider);
  }

  try {
    const data =
      res.json !== undefined && res.json !== null
        ? res.json
        : JSON.parse(res.text);
    if (typeof data === "object" && data !== null && typeof (data as { text?: unknown }).text === "string") {
      return (data as { text: string }).text.trim();
    }
    if (typeof data === "string") {
      return data.trim();
    }
  } catch {
    // 簡易ローカルサーバーが text/plain で直接文字起こし文字列を返す場合にも対応
    if (res.text.trim().length > 0) {
      return res.text.trim();
    }
  }

  return "";
}

function extractTextFromGeminiInteractions(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) {
    return "";
  }
  const obj = parsed as {
    output_text?: unknown;
    outputs?: Array<{ type?: unknown; text?: unknown; thought?: unknown }>;
    steps?: Array<{
      type?: unknown;
      content?: Array<{ type?: unknown; text?: unknown; thought?: unknown }>;
    }>;
    candidates?: Array<{
      content?: {
        parts?: Array<{ text?: unknown; thought?: unknown }>;
      };
    }>;
  };

  if (typeof obj.output_text === "string" && obj.output_text.trim().length > 0) {
    return obj.output_text.replace(/\s+/g, " ").trim();
  }

  if (Array.isArray(obj.outputs)) {
    const texts = obj.outputs
      .filter(
        (item) =>
          item &&
          item.thought !== true &&
          (item.type === "text" || item.type === undefined) &&
          typeof item.text === "string"
      )
      .map((item) => item.text as string);
    const joined = texts.join(" ").replace(/\s+/g, " ").trim();
    if (joined.length > 0) {
      return joined;
    }
  }

  if (Array.isArray(obj.steps)) {
    const texts: string[] = [];
    for (const step of obj.steps) {
      if (!step || !Array.isArray(step.content)) {
        continue;
      }
      if (step.type !== undefined && step.type !== "model_output") {
        continue;
      }
      for (const item of step.content) {
        if (
          item &&
          item.thought !== true &&
          (item.type === "text" || item.type === undefined) &&
          typeof item.text === "string"
        ) {
          texts.push(item.text);
        }
      }
    }
    const joined = texts.join(" ").replace(/\s+/g, " ").trim();
    if (joined.length > 0) {
      return joined;
    }
  }

  if (Array.isArray(obj.candidates)) {
    const parts = obj.candidates[0]?.content?.parts ?? [];
    return parts
      .filter((p) => p && p.thought !== true && typeof p.text === "string")
      .map((p) => p.text as string)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  return "";
}

async function transcribeGeminiInteractions(
  audio: RecordedAudio,
  settings: VoiceSearchSettings,
  model: string,
  requestFn: HttpRequestFn
): Promise<string> {
  const body = JSON.stringify({
    model,
    input: [
      {
        type: "audio",
        data: uint8ArrayToBase64(audio.data),
        mime_type: audio.mimeType,
      },
    ],
  });

  let res: HttpResponseLike;
  try {
    res = await requestFn({
      url: GEMINI_INTERACTIONS_URL,
      method: "POST",
      contentType: "application/json",
      headers: {
        "x-goog-api-key": settings.geminiApiKey.trim(),
      },
      body,
      throw: false,
    });
  } catch (err) {
    throw new VoiceError(
      "network-error",
      `Gemini Interactions API への接続に失敗しました: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  if (res.status < 200 || res.status >= 300) {
    throw toHttpVoiceError(res, "gemini");
  }

  try {
    const parsed =
      res.json !== undefined && res.json !== null
        ? res.json
        : JSON.parse(res.text);
    return extractTextFromGeminiInteractions(parsed);
  } catch {
    throw new VoiceError(
      "api-error",
      "Gemini Interactions API の応答を解析できませんでした。"
    );
  }
}

async function transcribeGemini(
  audio: RecordedAudio,
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn
): Promise<string> {
  const model = settings.geminiModel.trim() || "gemini-3.5-transcribe";

  // gemini-3.5-transcribe 等の文字起こし特化モデルは Interactions API を使用
  if (isGeminiTranscribeModel(model)) {
    return transcribeGeminiInteractions(audio, settings, model, requestFn);
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const langHint =
    settings.language === "ja"
      ? "音声の主な言語は日本語です。"
      : settings.language === "en"
        ? "The primary spoken language is English."
        : "";

  const prompt = [
    "Transcribe the spoken audio accurately into plain text.",
    langHint,
    "Output ONLY the transcribed speech itself with no explanations, no quotes, no timestamps, and no markdown.",
    "If there is no intelligible speech, output an empty string.",
  ]
    .filter(Boolean)
    .join(" ");

  const generationConfig: Record<string, unknown> = {
    temperature: 0,
  };
  if (supportsThinkingLevel(model)) {
    generationConfig["thinkingConfig"] = { thinkingLevel: "low" };
  }

  const body = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: audio.mimeType,
              data: uint8ArrayToBase64(audio.data),
            },
          },
        ],
      },
    ],
    generationConfig,
  });

  let res: HttpResponseLike;
  try {
    res = await requestFn({
      url,
      method: "POST",
      contentType: "application/json",
      headers: {
        "x-goog-api-key": settings.geminiApiKey.trim(),
      },
      body,
      throw: false,
    });
  } catch (err) {
    throw new VoiceError(
      "network-error",
      `Gemini API への接続に失敗しました: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (res.status < 200 || res.status >= 300) {
    throw toHttpVoiceError(res, "gemini");
  }

  try {
    const parsed = (
      res.json !== undefined && res.json !== null
        ? res.json
        : JSON.parse(res.text)
    ) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string; thought?: boolean }>;
        };
      }>;
    };

    const parts = parsed.candidates?.[0]?.content?.parts ?? [];
    const transcript = parts
      .filter((p) => p && p.thought !== true && typeof p.text === "string")
      .map((p) => p.text as string)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return transcript;
  } catch {
    throw new VoiceError(
      "api-error",
      "Gemini API の応答を解析できませんでした。"
    );
  }
}

/**
 * 設定されたプロバイダ（OpenAI / Groq / ローカルWhisperサーバー / Gemini）へ
 * 録音データを送信し、文字起こしテキストを返す。
 */
export async function transcribeAudio(
  audio: RecordedAudio,
  settings: VoiceSearchSettings,
  requestFn: HttpRequestFn
): Promise<string> {
  const validationError = validateVoiceSettings(settings);
  if (validationError) {
    throw validationError;
  }

  switch (settings.provider) {
    case "openai":
      return transcribeOpenAICompatible(
        audio,
        OPENAI_TRANSCRIPTION_URL,
        settings.openaiApiKey,
        settings.openaiModel,
        settings.language,
        "openai",
        requestFn
      );

    case "groq":
      return transcribeOpenAICompatible(
        audio,
        GROQ_TRANSCRIPTION_URL,
        settings.groqApiKey,
        settings.groqModel,
        settings.language,
        "groq",
        requestFn
      );

    case "local-whisper":
      return transcribeOpenAICompatible(
        audio,
        settings.localWhisperEndpoint.trim(),
        settings.localWhisperApiKey,
        settings.localWhisperModel,
        settings.language,
        "local-whisper",
        requestFn
      );

    case "gemini":
      return transcribeGemini(audio, settings, requestFn);
  }
}
