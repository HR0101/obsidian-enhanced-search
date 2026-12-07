export type VoiceProvider =
  | "openai"
  | "groq"
  | "local-whisper"
  | "whisper-cli"
  | "gemini";

export type AiBackend =
  | "gemini-api"
  | "claude-cli"
  | "codex-cli"
  | "gemini-cli";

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

export const CLAUDE_CLI_MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "haiku",
    label: "haiku（高速・検索向け推奨）",
  },
  {
    id: "sonnet",
    label: "sonnet（高精度バランス型）",
  },
  {
    id: "opus",
    label: "opus（最高精度）",
  },
  {
    id: "",
    label: "CLI 既定モデルを使用",
  },
];

export const CODEX_CLI_MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "",
    label: "CLI 既定モデルを使用（推奨）",
  },
];

export const GEMINI_CLI_MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "",
    label: "CLI 既定モデルを使用（推奨）",
  },
  {
    id: "gemini-2.5-flash",
    label: "gemini-2.5-flash",
  },
  {
    id: "gemini-2.5-pro",
    label: "gemini-2.5-pro",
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
  /** ローカル Whisper CLI (whisper-cli / whisper / mlx_whisper) のパス（空なら自動検出） */
  whisperCliPath: string;
  /** whisper-cli の ggml モデルファイルパス、または whisper/mlx_whisper のモデル名 */
  whisperCliModel: string;
  geminiApiKey: string;
  /** 音声文字起こしに使う Gemini API モデル */
  geminiModel: string;
  /** AI 関連文章検索・質問応答を有効にするか */
  geminiSearchEnabled: boolean;
  /** AI 関連検索・質問応答のバックエンド（API またはローカル CLI） */
  aiBackend: AiBackend;
  /** Gemini API 使用時のモデル */
  geminiSearchModel: string;
  /** Claude Code CLI (`claude`) の実行ファイルパス（空なら自動検出） */
  claudeCliPath: string;
  /** Claude Code CLI に渡すモデル名/エイリアス */
  claudeCliModel: string;
  /** Codex CLI (`codex`) の実行ファイルパス（空なら自動検出） */
  codexCliPath: string;
  /** Codex CLI に渡すモデル名（空なら CLI 既定） */
  codexCliModel: string;
  /** Gemini CLI (`gemini`) の実行ファイルパス（空なら自動検出） */
  geminiCliPath: string;
  /** Gemini CLI に渡すモデル名（空なら CLI 既定） */
  geminiCliModel: string;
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
  whisperCliPath: "",
  whisperCliModel: "",
  geminiApiKey: "",
  geminiModel: "gemini-3.5-transcribe",
  geminiSearchEnabled: true,
  aiBackend: "gemini-api",
  geminiSearchModel: "gemini-4-hydrogen",
  claudeCliPath: "",
  claudeCliModel: "haiku",
  codexCliPath: "",
  codexCliModel: "",
  geminiCliPath: "",
  geminiCliModel: "",
  language: "ja",
  longPressMs: 350,
  maxExtractedKeywords: 8,
};

const VALID_PROVIDERS: ReadonlySet<string> = new Set<VoiceProvider>([
  "openai",
  "groq",
  "local-whisper",
  "whisper-cli",
  "gemini",
]);

const VALID_AI_BACKENDS: ReadonlySet<string> = new Set<AiBackend>([
  "gemini-api",
  "claude-cli",
  "codex-cli",
  "gemini-cli",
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

export function isCliAiBackend(backend: AiBackend): boolean {
  return (
    backend === "claude-cli" ||
    backend === "codex-cli" ||
    backend === "gemini-cli"
  );
}

export function getAiBackendBadgeLabel(settings: VoiceSearchSettings): string {
  switch (settings.aiBackend) {
    case "claude-cli": {
      const m = settings.claudeCliModel.trim();
      return m ? `Claude CLI (${m})` : "Claude CLI";
    }
    case "codex-cli": {
      const m = settings.codexCliModel.trim();
      return m ? `Codex CLI (${m})` : "Codex CLI";
    }
    case "gemini-cli": {
      const m = settings.geminiCliModel.trim();
      return m ? `Gemini CLI (${m})` : "Gemini CLI";
    }
    case "gemini-api":
      return settings.geminiSearchModel.trim() || "gemini-4-hydrogen";
  }
}

export function sanitizeVoiceSettings(
  raw: Partial<VoiceSearchSettings> | null | undefined
): VoiceSearchSettings {
  const provider: VoiceProvider =
    typeof raw?.provider === "string" && VALID_PROVIDERS.has(raw.provider)
      ? (raw.provider as VoiceProvider)
      : DEFAULT_VOICE_SETTINGS.provider;

  const aiBackend: AiBackend =
    typeof raw?.aiBackend === "string" && VALID_AI_BACKENDS.has(raw.aiBackend)
      ? (raw.aiBackend as AiBackend)
      : DEFAULT_VOICE_SETTINGS.aiBackend;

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
    whisperCliPath: readString(
      raw?.whisperCliPath,
      DEFAULT_VOICE_SETTINGS.whisperCliPath
    ).trim(),
    whisperCliModel: readString(
      raw?.whisperCliModel,
      DEFAULT_VOICE_SETTINGS.whisperCliModel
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
    aiBackend,
    geminiSearchModel:
      readString(
        raw?.geminiSearchModel,
        DEFAULT_VOICE_SETTINGS.geminiSearchModel
      ).trim() || DEFAULT_VOICE_SETTINGS.geminiSearchModel,
    claudeCliPath: readString(
      raw?.claudeCliPath,
      DEFAULT_VOICE_SETTINGS.claudeCliPath
    ).trim(),
    claudeCliModel: readString(
      raw?.claudeCliModel,
      DEFAULT_VOICE_SETTINGS.claudeCliModel
    ).trim(),
    codexCliPath: readString(
      raw?.codexCliPath,
      DEFAULT_VOICE_SETTINGS.codexCliPath
    ).trim(),
    codexCliModel: readString(
      raw?.codexCliModel,
      DEFAULT_VOICE_SETTINGS.codexCliModel
    ).trim(),
    geminiCliPath: readString(
      raw?.geminiCliPath,
      DEFAULT_VOICE_SETTINGS.geminiCliPath
    ).trim(),
    geminiCliModel: readString(
      raw?.geminiCliModel,
      DEFAULT_VOICE_SETTINGS.geminiCliModel
    ).trim(),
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
