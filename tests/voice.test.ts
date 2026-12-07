import { describe, expect, it, vi } from "vitest";
import { VoiceError, type RecordedAudio } from "../src/voice/audioRecorder";
import {
  buildMultipartFormData,
  uint8ArrayToBase64,
} from "../src/voice/multipart";
import {
  transcribeAudio,
  validateVoiceSettings,
  type HttpRequestParams,
} from "../src/voice/speechTranscriber";
import {
  DEFAULT_VOICE_SETTINGS,
  getAiBackendBadgeLabel,
  sanitizeVoiceSettings,
  type VoiceSearchSettings,
} from "../src/voice/voiceConfig";

const sampleAudio: RecordedAudio = {
  data: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]),
  mimeType: "audio/webm",
  filename: "voice-search.webm",
  durationMs: 1400,
};

describe("multipart & base64 helpers", () => {
  it("RFC 7578 準拠の multipart/form-data ペイロードとバイナリを正確に組み立てる", () => {
    const payload = buildMultipartFormData(
      [
        { name: "model", value: "whisper-1" },
        {
          name: "file",
          filename: "test.webm",
          contentType: "audio/webm",
          data: new Uint8Array([65, 66, 67]),
        },
      ],
      "TESTBOUNDARY"
    );

    expect(payload.contentType).toBe("multipart/form-data; boundary=TESTBOUNDARY");
    const decoded = new TextDecoder().decode(payload.body);
    expect(decoded).toContain("--TESTBOUNDARY\r\n");
    expect(decoded).toContain('Content-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n');
    expect(decoded).toContain(
      'Content-Disposition: form-data; name="file"; filename="test.webm"\r\nContent-Type: audio/webm\r\n\r\nABC\r\n'
    );
    expect(decoded.endsWith("--TESTBOUNDARY--\r\n")).toBe(true);
  });

  it("uint8ArrayToBase64 が大きなバッファでも安全に Base64 変換できる", () => {
    const large = new Uint8Array(70_000);
    for (let i = 0; i < large.length; i++) {
      large[i] = i % 256;
    }
    const b64 = uint8ArrayToBase64(large);
    expect(b64.length).toBeGreaterThan(90_000);
    expect(atob(b64).length).toBe(70_000);
  });
});

describe("sanitizeVoiceSettings & validateVoiceSettings", () => {
  it("不正値を安全な既定値と範囲に丸める", () => {
    const sanitized = sanitizeVoiceSettings({
      provider: "invalid" as unknown as VoiceSearchSettings["provider"],
      longPressMs: 50,
      maxExtractedKeywords: 99,
      openaiApiKey: "  sk-test  ",
    });

    expect(sanitized.provider).toBe("gemini");
    expect(sanitized.geminiModel).toBe("gemini-3.5-transcribe");
    expect(sanitized.geminiSearchModel).toBe("gemini-4-hydrogen");
    expect(sanitized.geminiSearchEnabled).toBe(true);
    expect(sanitized.longPressMs).toBe(200);
    expect(sanitized.maxExtractedKeywords).toBe(15);
    expect(sanitized.openaiApiKey).toBe("sk-test");
    expect(sanitized.aiBackend).toBe("gemini-api");
  });

  it("aiBackend と CLI 関連設定をサニタイズしバッジ表示を組み立てる", () => {
    const cliSettings = sanitizeVoiceSettings({
      provider: "whisper-cli",
      aiBackend: "claude-cli",
      claudeCliModel: "sonnet",
      claudeCliPath: "/custom/claude",
    });

    expect(cliSettings.provider).toBe("whisper-cli");
    expect(cliSettings.aiBackend).toBe("claude-cli");
    expect(cliSettings.claudeCliModel).toBe("sonnet");
    expect(cliSettings.claudeCliPath).toBe("/custom/claude");
    expect(getAiBackendBadgeLabel(cliSettings)).toBe("Claude CLI (sonnet)");

    const invalidBackend = sanitizeVoiceSettings({
      aiBackend: "unknown-cli" as unknown as VoiceSearchSettings["aiBackend"],
    });
    expect(invalidBackend.aiBackend).toBe("gemini-api");
  });

  it("プロバイダごとの必須設定不足を検出する", () => {
    expect(validateVoiceSettings(DEFAULT_VOICE_SETTINGS)?.code).toBe("config-missing");

    expect(
      validateVoiceSettings({
        ...DEFAULT_VOICE_SETTINGS,
        provider: "local-whisper",
        localWhisperEndpoint: "http://127.0.0.1:8080/v1/audio/transcriptions",
      })
    ).toBeNull();

    expect(
      validateVoiceSettings({
        ...DEFAULT_VOICE_SETTINGS,
        provider: "local-whisper",
        localWhisperEndpoint: "not-a-url",
      })?.code
    ).toBe("config-missing");
  });
});

describe("transcribeAudio", () => {
  it("OpenAI / Groq / ローカルWhisper へ正しいリクエストを送り文字起こし結果を得る", async () => {
    const calls: HttpRequestParams[] = [];
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      calls.push(params);
      return {
        status: 200,
        text: JSON.stringify({ text: "  データベース移行の手順を調べたい  " }),
        json: { text: "  データベース移行の手順を調べたい  " },
      };
    });

    // OpenAI
    const res1 = await transcribeAudio(
      sampleAudio,
      { ...DEFAULT_VOICE_SETTINGS, provider: "openai", openaiApiKey: "sk-123" },
      mockReq
    );
    expect(res1).toBe("データベース移行の手順を調べたい");
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(calls[0]?.headers?.Authorization).toBe("Bearer sk-123");
    expect(calls[0]?.contentType).toContain("multipart/form-data; boundary=");

    // Groq
    await transcribeAudio(
      sampleAudio,
      { ...DEFAULT_VOICE_SETTINGS, provider: "groq", groqApiKey: "gsk-456" },
      mockReq
    );
    expect(calls[1]?.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(calls[1]?.headers?.Authorization).toBe("Bearer gsk-456");

    // Local Whisper (API key なし)
    await transcribeAudio(
      sampleAudio,
      {
        ...DEFAULT_VOICE_SETTINGS,
        provider: "local-whisper",
        localWhisperEndpoint: "http://127.0.0.1:8178/v1/audio/transcriptions",
        localWhisperApiKey: "",
      },
      mockReq
    );
    expect(calls[2]?.url).toBe("http://127.0.0.1:8178/v1/audio/transcriptions");
    expect(calls[2]?.headers?.Authorization).toBeUndefined();
  });

  it("gemini-3.5-transcribe は Interactions API (/v1beta/interactions) で文字起こしする", async () => {
    let captured: HttpRequestParams | undefined;
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      captured = params;
      return {
        status: 200,
        text: JSON.stringify({
          outputs: [{ type: "text", text: "データベースの移行手順を教えて" }],
        }),
      };
    });

    const text = await transcribeAudio(
      sampleAudio,
      {
        ...DEFAULT_VOICE_SETTINGS,
        provider: "gemini",
        geminiApiKey: "AIza-test",
        geminiModel: "gemini-3.5-transcribe",
      },
      mockReq
    );

    expect(text).toBe("データベースの移行手順を教えて");
    expect(captured?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions"
    );
    expect(captured?.headers?.["x-goog-api-key"]).toBe("AIza-test");
    const parsedBody = JSON.parse(captured?.body as string) as {
      model: string;
      input: Array<{ type: string; mime_type: string; data: string }>;
    };
    expect(parsedBody.model).toBe("gemini-3.5-transcribe");
    expect(parsedBody.input[0]?.type).toBe("audio");
    expect(parsedBody.input[0]?.mime_type).toBe("audio/webm");
    expect(parsedBody.input[0]?.data).toBe(uint8ArrayToBase64(sampleAudio.data));
  });

  it("Gemini 汎用モデル (gemini-4-hydrogen 等) は generateContent + low thinking + thought除外で文字起こしする", async () => {
    let captured: HttpRequestParams | undefined;
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      captured = params;
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal thinking...", thought: true },
                  { text: "数式をハイライトする設計について知りたい" },
                ],
              },
            },
          ],
        }),
      };
    });

    const text = await transcribeAudio(
      sampleAudio,
      {
        ...DEFAULT_VOICE_SETTINGS,
        provider: "gemini",
        geminiApiKey: "AIza-test",
        geminiModel: "gemini-4-hydrogen",
      },
      mockReq
    );

    expect(text).toBe("数式をハイライトする設計について知りたい");
    expect(captured?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent"
    );
    const parsedBody = JSON.parse(captured?.body as string) as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
      contents: Array<{
        parts: Array<{ inline_data?: { mime_type: string; data: string } }>;
      }>;
    };
    expect(parsedBody.generationConfig?.thinkingConfig?.thinkingLevel).toBe("low");
    expect(parsedBody.contents[0]?.parts[1]?.inline_data?.mime_type).toBe(
      "audio/webm"
    );
  });

  it("Gemini 文字起こしで HTTP 503 混雑時にリトライし、必要なら代替モデルへ自動フォールバックする", async () => {
    const urls: string[] = [];
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      urls.push(params.url);
      // 1・2回目: gemini-3.5-transcribe (Interactions API) が 503
      if (urls.length <= 2) {
        return {
          status: 503,
          text: JSON.stringify({ error: { message: "high demand" } }),
        };
      }
      // 3回目: gemini-3.5-flash-lite (generateContent) で成功
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "テスト音声の文字起こし" }],
              },
            },
          ],
        }),
      };
    });

    const text = await transcribeAudio(
      sampleAudio,
      {
        ...DEFAULT_VOICE_SETTINGS,
        provider: "gemini",
        geminiApiKey: "AIza-test",
        geminiModel: "gemini-3.5-transcribe",
      },
      mockReq,
      { retryDelayMs: 0 }
    );

    expect(text).toBe("テスト音声の文字起こし");
    expect(urls).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
    ]);
  });

  it("401 エラーや接続失敗を分かりやすい VoiceError へ変換する", async () => {
    const unauthorizedReq = vi.fn(async () => ({
      status: 401,
      text: JSON.stringify({ error: { message: "Incorrect API key" } }),
    }));

    await expect(
      transcribeAudio(
        sampleAudio,
        { ...DEFAULT_VOICE_SETTINGS, provider: "openai", openaiApiKey: "bad" },
        unauthorizedReq
      )
    ).rejects.toMatchObject({
      name: "VoiceError",
      code: "api-error",
      needsSettings: true,
    } satisfies Partial<VoiceError>);

    const offlineReq = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });

    await expect(
      transcribeAudio(
        sampleAudio,
        { ...DEFAULT_VOICE_SETTINGS, provider: "local-whisper" },
        offlineReq
      )
    ).rejects.toMatchObject({
      name: "VoiceError",
      code: "network-error",
      needsSettings: true,
    } satisfies Partial<VoiceError>);
  });
});
