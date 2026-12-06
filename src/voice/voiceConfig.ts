export type VoiceProvider = "openai" | "groq" | "local-whisper" | "gemini";

export interface ModelPreset {
  id: string;
  label: string;
}

export const GEMINI_TRANSCRIBE_MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "gemini-3.5-transcribe",
    label: "gemini-3.5-transcribe（文字起こし特化・推奨）",
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "gemini-3.5-flash-lite（超高速・低コスト）",
  },
  {
    id: "gemini-3.8-flash",
    label: "gemini-3.8-flash（バランス型）",
  },
  {
    id: "gemini-4-hydrogen",
    label: "gemini-4-hydrogen（Gemini 4 標準）",
  },
];

export const GEMINI_SEARCH_MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "gemini-4-hydrogen",
    label: "gemini-4-hydrogen（高速・高精度・推奨）",
  },
  {
    id: "gemini-3.8-flash",
    label: "gemini-3.8-flash（高速・省コスト）",
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "gemini-3.5-flash-lite（最速・最安）",
  },
  {
    id: "gemini-4-neon",
    label: "gemini-4-neon（高度な推論・質問応答向け）",
  },
];

export interface VoiceSearchSettings {
  provider: VoiceProvider;
  openaiApiKey: string;
  openaiModel: string;
  groqApiKey: string;
  groqModel: string;
  localWhisperEndpoint: string;
  localWhisperApiKey: string;
  localWhisperModel: string;
  geminiApiKey: string;
  /** 音声文字起こしに使う Gemini モデル */
  geminiModel: string;
  /** Gemini による関連文章検索・質問応答を有効にするか */
  geminiSearchEnabled: boolean;
  /** 関連文章の探索・ランキング・質問応答に使う Gemini モデル */
  geminiSearchModel: string;
  language: string;
  longPressMs: number;
  maxExtractedKeywords: number;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSearchSettings = {
  provider: "gemini",
  openaiApiKey: "",
  openaiModel: "gpt-4o-mini-transcribe",
  groqApiKey: "",
  groqModel: "whisper-large-v3-turbo",
  localWhisperEndpoint: "http://127.0.0.1:8080/v1/audio/transcriptions",
  localWhisperApiKey: "",
  localWhisperModel: "whisper-1",
  geminiApiKey: "",
  geminiModel: "gemini-3.5-transcribe",
  geminiSearchEnabled: true,
  geminiSearchModel: "gemini-4-hydrogen",
  language: "ja",
  longPressMs: 350,
  maxExtractedKeywords: 8,
};

const VALID_PROVIDERS: ReadonlySet<string> = new Set<VoiceProvider>([
  "openai",
  "groq",
  "local-whisper",
  "gemini",
]);

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function readString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function sanitizeVoiceSettings(
  raw: Partial<VoiceSearchSettings> | null | undefined
): VoiceSearchSettings {
  const provider: VoiceProvider =
    typeof raw?.provider === "string" && VALID_PROVIDERS.has(raw.provider)
      ? (raw.provider as VoiceProvider)
      : DEFAULT_VOICE_SETTINGS.provider;

  return {
    provider,
    openaiApiKey: readString(
      raw?.openaiApiKey,
      DEFAULT_VOICE_SETTINGS.openaiApiKey
    ).trim(),
    openaiModel:
      readString(raw?.openaiModel, DEFAULT_VOICE_SETTINGS.openaiModel).trim() ||
      DEFAULT_VOICE_SETTINGS.openaiModel,
    groqApiKey: readString(
      raw?.groqApiKey,
      DEFAULT_VOICE_SETTINGS.groqApiKey
    ).trim(),
    groqModel:
      readString(raw?.groqModel, DEFAULT_VOICE_SETTINGS.groqModel).trim() ||
      DEFAULT_VOICE_SETTINGS.groqModel,
    localWhisperEndpoint:
      readString(
        raw?.localWhisperEndpoint,
        DEFAULT_VOICE_SETTINGS.localWhisperEndpoint
      ).trim() || DEFAULT_VOICE_SETTINGS.localWhisperEndpoint,
    localWhisperApiKey: readString(
      raw?.localWhisperApiKey,
      DEFAULT_VOICE_SETTINGS.localWhisperApiKey
    ).trim(),
    localWhisperModel: readString(
      raw?.localWhisperModel,
      DEFAULT_VOICE_SETTINGS.localWhisperModel
    ).trim(),
    geminiApiKey: readString(
      raw?.geminiApiKey,
      DEFAULT_VOICE_SETTINGS.geminiApiKey
    ).trim(),
    geminiModel:
      readString(raw?.geminiModel, DEFAULT_VOICE_SETTINGS.geminiModel).trim() ||
      DEFAULT_VOICE_SETTINGS.geminiModel,
    geminiSearchEnabled:
      typeof raw?.geminiSearchEnabled === "boolean"
        ? raw.geminiSearchEnabled
        : DEFAULT_VOICE_SETTINGS.geminiSearchEnabled,
    geminiSearchModel:
      readString(
        raw?.geminiSearchModel,
        DEFAULT_VOICE_SETTINGS.geminiSearchModel
      ).trim() || DEFAULT_VOICE_SETTINGS.geminiSearchModel,
    language: readString(raw?.language, DEFAULT_VOICE_SETTINGS.language).trim(),
    longPressMs: clampInt(
      raw?.longPressMs,
      DEFAULT_VOICE_SETTINGS.longPressMs,
      200,
      1200
    ),
    maxExtractedKeywords: clampInt(
      raw?.maxExtractedKeywords,
      DEFAULT_VOICE_SETTINGS.maxExtractedKeywords,
      3,
      15
    ),
  };
}
