import { describe, expect, it, vi } from "vitest";
import {
  askDirectQuestionWithGemini,
  askFollowUpQuestionWithGemini,
  remapCitationsInAnswer,
  searchAndAnswerWithGemini,
  validateAiSettings,
} from "../src/ai/geminiAssistant";
import { parseParagraphs } from "../src/core/paragraphParser";
import type { IndexedDocument } from "../src/core/types";
import type { HttpRequestParams } from "../src/voice/speechTranscriber";
import {
  DEFAULT_VOICE_SETTINGS,
  type VoiceSearchSettings,
} from "../src/voice/voiceConfig";

function makeDoc(
  filePath: string,
  mtime: number,
  content: string
): IndexedDocument {
  const parts = filePath.split("/");
  return {
    filePath,
    fileName: parts[parts.length - 1] ?? filePath,
    mtime,
    paragraphs: parseParagraphs(content),
  };
}

const geminiSettings: VoiceSearchSettings = {
  ...DEFAULT_VOICE_SETTINGS,
  provider: "gemini",
  geminiApiKey: "AIza-test-key",
  geminiModel: "gemini-3.5-transcribe",
  geminiSearchEnabled: true,
  geminiSearchModel: "gemini-4-hydrogen",
};

describe("geminiAssistant", () => {
  it("remapCitationsInAnswer が候補IDを最終表示順の引用番号へズレなく書き換える", () => {
    const map = new Map<number, number>([
      [5, 1],
      [2, 2],
    ]);
    expect(
      remapCitationsInAnswer(
        "まず[5]を確認し、続いて[2]の手順と[99]を実施します。",
        map
      )
    ).toBe("まず[1]を確認し、続いて[2]の手順と[99]を実施します。");
  });

  it("gemini-4-hydrogen による同義語展開・意味ランキング・引用付き回答生成が一連で動作する", async () => {
    const docs = [
      makeDoc(
        "ops/postgres.md",
        200,
        [
          "## マイグレーション手順",
          "",
          "本番PostgreSQLのマイグレーション前にpg_dumpでバックアップを取得する。",
        ].join("\n")
      ),
      makeDoc(
        "diary/lunch.md",
        300,
        "今日は近所のカフェでコーヒーを飲んだ。"
      ),
    ];

    const calls: HttpRequestParams[] = [];
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      calls.push(params);
      if (calls.length === 1) {
        // 1回目: キーワード＋同義語展開（「移行」→「マイグレーション」等を展開）
        return {
          status: 200,
          text: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "thinking...", thought: true },
                    {
                      text: JSON.stringify({
                        keywords: ["データベース", "移行", "手順"],
                        relatedTerms: ["マイグレーション", "PostgreSQL", "バックアップ"],
                        isQuestion: true,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        };
      }

      // 2回目: 関連段落ランキングと根拠付き回答
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      answer:
                        "本番PostgreSQLの移行前には pg_dump でバックアップを取得する手順が記載されています[1]。",
                      ranked: [
                        {
                          id: 1,
                          score: 94,
                          reason: "PostgreSQL移行前のバックアップ手順を直接説明",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    });

    const outcome = await searchAndAnswerWithGemini(
      docs,
      "データベースの移行手順どうなってたっけ？",
      geminiSettings,
      mockReq
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toContain("/models/gemini-4-hydrogen:generateContent");
    const firstBody = JSON.parse(calls[0]?.body as string) as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
    };
    expect(firstBody.generationConfig?.thinkingConfig?.thinkingLevel).toBe("low");

    expect(outcome.keywords).toEqual(["データベース", "移行", "手順"]);
    expect(outcome.relatedTerms).toContain("マイグレーション");
    expect(outcome.answer).toContain("[1]");
    expect(outcome.response.totalMatchingParagraphs).toBe(1);
    const match = outcome.response.groups[0]?.matches[0];
    expect(match?.filePath).toBe("ops/postgres.md");
    expect(match?.similarityScore).toBe(94);
    expect(match?.citationIndex).toBe(1);
    expect(match?.aiReason).toContain("バックアップ手順");
    expect(outcome.contextPassages).toHaveLength(1);
  });

  it("追加質問 (askFollowUpQuestionWithGemini) が履歴と追加リコール段落を含めて回答を返す", async () => {
    const docs = [
      makeDoc(
        "ops/postgres.md",
        200,
        [
          "## マイグレーション手順",
          "",
          "本番PostgreSQLのマイグレーション前にpg_dumpでバックアップを取得する。",
          "",
          "失敗時のロールバック手順はpg_restoreでスナップショットを復元する。",
        ].join("\n")
      ),
    ];

    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      capturedBodies.push(
        JSON.parse(params.body as string) as Record<string, unknown>
      );
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "hidden thought", thought: true },
                  {
                    text: "失敗時は pg_restore でスナップショットを復元してロールバックします[2]。",
                  },
                ],
              },
            },
          ],
        }),
      };
    });

    const res = await askFollowUpQuestionWithGemini(
      "失敗したときのロールバック方法は？",
      [
        {
          citationIndex: 1,
          filePath: "ops/postgres.md",
          fileName: "postgres.md",
          startLine: 2,
          endLine: 2,
          heading: "マイグレーション手順",
          text: "本番PostgreSQLのマイグレーション前にpg_dumpでバックアップを取得する。",
          snippet: "本番PostgreSQLのマイグレーション前にpg_dumpでバックアップを取得する。",
          similarityScore: 94,
        },
      ],
      [
        {
          question: "最初に何をする？",
          answer: "pg_dumpでバックアップを取得します[1]。",
        },
      ],
      docs,
      geminiSettings,
      mockReq
    );

    expect(res.answer).toContain("pg_restore");
    expect(res.answer).not.toContain("hidden thought");
    // 元の[1]に加えて、質問文から追加リコールされたロールバック段落が[2]として補完される
    expect(res.contextPassages.length).toBeGreaterThanOrEqual(2);
    expect(
      res.contextPassages.some((p) => p.text.includes("ロールバック"))
    ).toBe(true);
    expect(capturedBodies[0]?.systemInstruction).toBeDefined();
  });

  it("generateAnswer: false 指定時は関連文ランキングのみ行い answer を空で返す", async () => {
    const docs = [
      makeDoc(
        "dev/plugin.md",
        200,
        "Obsidianプラグインで音声入力のスペース長押しを実装する設計メモ。"
      ),
    ];

    const calls: HttpRequestParams[] = [];
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      calls.push(params);
      if (calls.length === 1) {
        return {
          status: 200,
          text: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        keywords: ["音声入力", "スペース", "長押し"],
                        relatedTerms: ["Push-to-Talk"],
                        isQuestion: false,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      ranked: [
                        {
                          id: 1,
                          score: 91,
                          reason: "音声入力とスペース長押しの設計を説明",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    });

    const outcome = await searchAndAnswerWithGemini(
      docs,
      "音声入力のスペース長押しについて",
      geminiSettings,
      mockReq,
      { generateAnswer: false }
    );

    expect(outcome.answer).toBe("");
    expect(outcome.response.totalMatchingParagraphs).toBe(1);
    expect(outcome.response.groups[0]?.matches[0]?.aiReason).toContain("設計");
  });

  it("askDirectQuestionWithGemini が入力された文と関連文をもとに直接回答する", async () => {
    const docs = [
      makeDoc(
        "ops/postgres.md",
        200,
        "PostgreSQLのバックアップはpg_dumpで日次取得している。"
      ),
    ];

    const bodies: Array<{ contents?: Array<{ parts?: Array<{ text?: string }> }> }> = [];
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      bodies.push(JSON.parse(params.body as string));
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: "ノート[1]では pg_dump による日次バックアップが運用されています。",
                  },
                ],
              },
            },
          ],
        }),
      };
    });

    const res = await askDirectQuestionWithGemini(
      "バックアップの仕組みどうなっていたっけ？",
      [],
      docs,
      geminiSettings,
      mockReq
    );

    expect(res.answer).toContain("[1]");
    expect(res.contextPassages).toHaveLength(1);
    expect(bodies[0]?.contents?.[0]?.parts?.[0]?.text).toContain(
      "バックアップの仕組みどうなっていたっけ？"
    );
  });

  it("askFollowUpQuestionWithGemini に initialContextText を渡すと元の発話文がプロンプトに含まれる", async () => {
    const docs = [makeDoc("a.md", 100, "テストメモの内容です。")];
    const bodies: string[] = [];
    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      bodies.push(params.body as string);
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [{ content: { parts: [{ text: "追加回答です。" }] } }],
        }),
      };
    });

    const res = await askFollowUpQuestionWithGemini(
      "もう少し詳しく教えて",
      [],
      [],
      docs,
      geminiSettings,
      mockReq,
      { initialContextText: "Obsidian検索プラグインの仕組み" }
    );

    expect(res.answer).toBe("追加回答です。");
    expect(bodies[0]).toContain("Obsidian検索プラグインの仕組み");
  });

  it("gemini-4-hydrogen が HTTP 503 で混雑している場合に自動リトライ＆代替モデルへ切り替えて成功する", async () => {
    const docs = [
      makeDoc(
        "ops/postgres.md",
        200,
        "PostgreSQLのバックアップはpg_dumpで取得する。"
      ),
    ];

    const calledUrls: string[] = [];
    const stages: string[] = [];

    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      calledUrls.push(params.url);
      if (params.url.includes("gemini-4-hydrogen")) {
        return {
          status: 503,
          text: JSON.stringify({
            error: {
              message:
                "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.",
            },
          }),
        };
      }
      // 1回目の expandQuery は gemini-3.8-flash で成功、2回目の rerank も gemini-3.8-flash で成功
      const isSecondPhase = calledUrls.filter((u) => u.includes("gemini-3.8-flash")).length >= 2;
      if (!isSecondPhase) {
        return {
          status: 200,
          text: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        keywords: ["PostgreSQL", "バックアップ"],
                        relatedTerms: ["pg_dump"],
                        isQuestion: false,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      ranked: [
                        {
                          id: 1,
                          score: 95,
                          reason: "pg_dump バックアップ手順の記述",
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    });

    const outcome = await searchAndAnswerWithGemini(
      docs,
      "PostgreSQLのバックアップ方法",
      geminiSettings,
      mockReq,
      {
        generateAnswer: false,
        retryDelayMs: 0,
        onStageChange: (label) => stages.push(label),
      }
    );

    expect(outcome.usedModel).toBe("gemini-3.8-flash");
    expect(outcome.response.totalMatchingParagraphs).toBe(1);
    expect(outcome.response.groups[0]?.matches[0]?.aiReason).toContain("pg_dump");
    expect(stages.some((s) => s.includes("混雑中のため"))).toBe(true);
    // gemini-4-hydrogen を2回試したあと gemini-3.8-flash へフォールバックしていること
    expect(calledUrls.filter((u) => u.includes("gemini-4-hydrogen")).length).toBeGreaterThanOrEqual(2);
  });

  it("askDirectQuestionWithGemini も 503 混雑時に代替モデルで回答を返し usedModel を報告する", async () => {
    const docs = [makeDoc("ops/postgres.md", 200, "PostgreSQLのバックアップ手順。")];
    const urls: string[] = [];

    const mockReq = vi.fn(async (params: HttpRequestParams) => {
      urls.push(params.url);
      if (params.url.includes("gemini-4-hydrogen")) {
        return {
          status: 503,
          text: JSON.stringify({ error: { message: "high demand" } }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "代替モデルからの回答です[1]。" }],
              },
            },
          ],
        }),
      };
    });

    const res = await askDirectQuestionWithGemini(
      "バックアップについて教えて",
      [],
      docs,
      geminiSettings,
      mockReq,
      { retryDelayMs: 0 }
    );

    expect(res.usedModel).toBe("gemini-3.8-flash");
    expect(res.answer).toContain("[1]");
    expect(urls).toHaveLength(3); // primary x2 (503) -> fallback (200)
  });

  it("API キーなしでも claude-cli / codex-cli で検索・直接質問・追加質問が動作し HTTP 通信しない", async () => {
    const docs = [
      makeDoc(
        "ops/postgres.md",
        200,
        "本番PostgreSQLのマイグレーション前にpg_dumpでバックアップを取得する。"
      ),
    ];

    const cliSettings: VoiceSearchSettings = {
      ...DEFAULT_VOICE_SETTINGS,
      geminiApiKey: "",
      aiBackend: "claude-cli",
      claudeCliModel: "haiku",
    };

    const httpReq = vi.fn(async () => {
      throw new Error("CLI モードで HTTP API が呼ばれてはいけない");
    });

    const cliPrompts: string[] = [];
    const cliExecutor = vi.fn(async (req) => {
      cliPrompts.push(req.prompt);
      if (cliPrompts.length === 1) {
        return {
          text: JSON.stringify({
            keywords: ["データベース", "バックアップ"],
            relatedTerms: ["PostgreSQL", "pg_dump"],
            isQuestion: false,
          }),
          modelLabel: "Claude CLI (haiku)",
          executablePath: "/usr/local/bin/claude",
        };
      }
      if (cliPrompts.length === 2) {
        return {
          text: JSON.stringify({
            ranked: [{ id: 1, score: 98, reason: "pg_dump手順に一致" }],
          }),
          modelLabel: "Claude CLI (haiku)",
          executablePath: "/usr/local/bin/claude",
        };
      }
      return {
        text: "pg_dumpで事前バックアップを取ります[1]。",
        modelLabel: "Claude CLI (haiku)",
        executablePath: "/usr/local/bin/claude",
      };
    });

    const outcome = await searchAndAnswerWithGemini(
      docs,
      "PostgreSQLのバックアップ方法",
      cliSettings,
      httpReq,
      { generateAnswer: false, cliExecutor }
    );

    expect(httpReq).not.toHaveBeenCalled();
    expect(outcome.usedModel).toBe("Claude CLI (haiku)");
    expect(outcome.response.totalMatchingParagraphs).toBe(1);
    expect(outcome.response.groups[0]?.matches[0]?.aiReason).toBe("pg_dump手順に一致");

    const direct = await askDirectQuestionWithGemini(
      "なぜ事前バックアップが必要？",
      outcome.contextPassages,
      docs,
      cliSettings,
      httpReq,
      { cliExecutor }
    );
    expect(direct.usedModel).toBe("Claude CLI (haiku)");
    expect(direct.answer).toContain("[1]");

    const followUp = await askFollowUpQuestionWithGemini(
      "どのコマンドを使う？",
      direct.contextPassages,
      [{ question: "なぜ事前バックアップが必要？", answer: direct.answer }],
      docs,
      {
        ...cliSettings,
        aiBackend: "codex-cli",
        codexCliModel: "",
      },
      httpReq,
      {
        cliExecutor: vi.fn(async (req) => {
          expect(req.prompt).toContain("[User]");
          expect(req.prompt).toContain("どのコマンドを使う？");
          return {
            text: "pg_dump コマンドを使用します[1]。",
            modelLabel: "Codex CLI",
            executablePath: "/usr/local/bin/codex",
          };
        }),
      }
    );
    expect(followUp.usedModel).toBe("Codex CLI");
    expect(followUp.answer).toContain("pg_dump");
    expect(httpReq).not.toHaveBeenCalled();

    expect(
      validateAiSettings({ ...DEFAULT_VOICE_SETTINGS, geminiApiKey: "", aiBackend: "gemini-api" })
        ?.code
    ).toBe("config-missing");
  });
});
