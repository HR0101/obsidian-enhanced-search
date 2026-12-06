import { describe, expect, it, vi } from "vitest";
import {
  askFollowUpQuestionWithGemini,
  remapCitationsInAnswer,
  searchAndAnswerWithGemini,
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
});
