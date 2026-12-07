import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type * as ChildProcessTypes from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectInstalledClis,
  resolveCliExecutable,
  runCliText,
  transcribeWithWhisperCli,
  validateCliBackendReady,
  type NodeRuntimeAdapter,
} from "../src/ai/cliRunner";
import { VoiceError } from "../src/voice/audioRecorder";
import { DEFAULT_VOICE_SETTINGS } from "../src/voice/voiceConfig";

interface SpawnRecord {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  stdin: string;
}

function makeTempExecutable(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", "utf8");
  fs.chmodSync(filePath, 0o755);
}

describe("cliRunner", () => {
  const createdDirs: string[] = [];

  function createTempRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oes-clitest-"));
    createdDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createMockRuntime(
    homeDir: string,
    tmpDir: string,
    options?: {
      pathEnv?: string;
      platform?: string;
      onSpawn?: (
        rec: SpawnRecord,
        controls: {
          emitClose: (code: number | null) => void;
          writeStdout: (text: string) => void;
          writeStderr: (text: string) => void;
        }
      ) => void;
      onKill?: (signal?: NodeJS.Signals | number) => void;
    }
  ): { runtime: NodeRuntimeAdapter; records: SpawnRecord[] } {
    const records: SpawnRecord[] = [];
    const spawnMock = vi.fn((command: string, args: readonly string[], spawnOpts: ChildProcessTypes.SpawnOptions) => {
      const child = new EventEmitter() as unknown as ChildProcessTypes.ChildProcessWithoutNullStreams & {
        killCalls: Array<NodeJS.Signals | number | undefined>;
      };
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const stdinChunks: Buffer[] = [];
      stdin.on("data", (chunk: Buffer | string) => {
        stdinChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      child.stdout = stdout as never;
      child.stderr = stderr as never;
      child.stdin = stdin as never;
      child.killCalls = [];
      child.kill = ((sig?: NodeJS.Signals | number) => {
        child.killCalls.push(sig);
        options?.onKill?.(sig);
        return true;
      }) as never;

      stdin.on("finish", () => {
        const rec: SpawnRecord = {
          command,
          args: [...args],
          cwd: String(spawnOpts.cwd ?? ""),
          env: (spawnOpts.env ?? {}) as Record<string, string | undefined>,
          stdin: Buffer.concat(stdinChunks).toString("utf8"),
        };
        records.push(rec);

        const controls = {
          emitClose: (code: number | null) => {
            stdout.end();
            stderr.end();
            child.emit("close", code);
          },
          writeStdout: (text: string) => {
            stdout.write(text);
          },
          writeStderr: (text: string) => {
            stderr.write(text);
          },
        };

        options?.onSpawn?.(rec, controls);
      });

      return child;
    });

    const runtime: NodeRuntimeAdapter = {
      cp: { spawn: spawnMock } as unknown as typeof ChildProcessTypes,
      fs,
      os: {
        ...os,
        homedir: () => homeDir,
        tmpdir: () => tmpDir,
      } as typeof os,
      path,
      env: {
        HOME: homeDir,
        PATH: options?.pathEnv ?? "/usr/bin:/bin",
      },
      platform: options?.platform ?? "darwin",
    };

    return { runtime, records };
  }

  it("resolveCliExecutable と detectInstalledClis が ~/.local/bin やカスタムパスを検出する", () => {
    const root = createTempRoot();
    const homeDir = path.join(root, "home");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const claudeBin = path.join(homeDir, ".local", "bin", "claude");
    const codexBin = path.join(homeDir, ".nodebrew", "current", "bin", "codex");
    const customGemini = path.join(homeDir, "custom-tools", "my-gemini");
    makeTempExecutable(claudeBin);
    makeTempExecutable(codexBin);
    makeTempExecutable(customGemini);

    const { runtime } = createMockRuntime(homeDir, tmpDir, { pathEnv: "" });

    expect(resolveCliExecutable(["claude"], undefined, runtime)).toBe(claudeBin);
    expect(resolveCliExecutable(["gemini"], "~/custom-tools/my-gemini", runtime)).toBe(
      customGemini
    );
    expect(resolveCliExecutable(["claude"], undefined, null)).toBeNull();

    const detected = detectInstalledClis(
      {
        geminiCliPath: "~/custom-tools/my-gemini",
      },
      runtime
    );
    expect(detected.isDesktop).toBe(true);
    expect(detected.claude).toEqual({ available: true, path: claudeBin });
    expect(detected.codex).toEqual({ available: true, path: codexBin });
    expect(detected.gemini).toEqual({ available: true, path: customGemini });
    expect(detected.whisperCli).toEqual({ available: false, path: null });

    const mobileDetected = detectInstalledClis({}, null);
    expect(mobileDetected.isDesktop).toBe(false);
    expect(mobileDetected.claude.available).toBe(false);
  });

  it("validateCliBackendReady がデスクトップ制約と未導入 CLI を正しく判定する", () => {
    const root = createTempRoot();
    const homeDir = path.join(root, "home");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    const { runtime } = createMockRuntime(homeDir, tmpDir, { pathEnv: "" });

    expect(
      validateCliBackendReady("claude-cli", DEFAULT_VOICE_SETTINGS, null)?.code
    ).toBe("not-supported");
    expect(
      validateCliBackendReady("claude-cli", DEFAULT_VOICE_SETTINGS, runtime)?.code
    ).toBe("config-missing");

    makeTempExecutable(path.join(homeDir, ".local", "bin", "claude"));
    expect(
      validateCliBackendReady("claude-cli", DEFAULT_VOICE_SETTINGS, runtime)
    ).toBeNull();
  });

  it("runCliText (claude-cli) が正しいフラグ・stdin・cwd(tmpdir)・モデルラベルで実行する", async () => {
    const root = createTempRoot();
    const homeDir = path.join(root, "home");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const claudeBin = path.join(homeDir, ".local", "bin", "claude");
    makeTempExecutable(claudeBin);

    const { runtime, records } = createMockRuntime(homeDir, tmpDir, {
      pathEnv: "",
      onSpawn: (_rec, controls) => {
        controls.writeStdout('{"keywords":["テスト"]}');
        controls.emitClose(0);
      },
    });

    const result = await runCliText(
      {
        backend: "claude-cli",
        prompt: "検索用キーワードを抽出して",
        systemInstruction: "JSONのみで返すこと",
        settings: {
          ...DEFAULT_VOICE_SETTINGS,
          aiBackend: "claude-cli",
          claudeCliModel: "haiku",
        },
      },
      runtime
    );

    expect(result.text).toBe('{"keywords":["テスト"]}');
    expect(result.modelLabel).toBe("Claude CLI (haiku)");
    expect(result.executablePath).toBe(claudeBin);
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.cwd).toBe(tmpDir);
    expect(rec.stdin).toBe("検索用キーワードを抽出して");
    expect(rec.env.NO_COLOR).toBe("1");
    expect(rec.args).toContain("-p");
    expect(rec.args).toContain("--no-session-persistence");
    expect(rec.args).toContain("haiku");
    expect(rec.args).toContain("--system-prompt");
    expect(rec.args).not.toContain("--bare");
  });

  it("runCliText (codex-cli) が -o 一時ファイルから結果を取得し終了後に削除する", async () => {
    const root = createTempRoot();
    const homeDir = path.join(root, "home");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const codexBin = path.join(homeDir, ".nodebrew", "current", "bin", "codex");
    makeTempExecutable(codexBin);

    let capturedOutFile = "";
    const { runtime, records } = createMockRuntime(homeDir, tmpDir, {
      pathEnv: "",
      onSpawn: (rec, controls) => {
        const outIdx = rec.args.indexOf("-o");
        capturedOutFile = rec.args[outIdx + 1] ?? "";
        fs.writeFileSync(capturedOutFile, "Codexからの回答[1]", "utf8");
        controls.writeStderr("hook noise ignored");
        controls.emitClose(0);
      },
    });

    const result = await runCliText(
      {
        backend: "codex-cli",
        prompt: "PostgreSQLのバックアップ方法は？",
        systemInstruction: "簡潔に答えてください",
        settings: {
          ...DEFAULT_VOICE_SETTINGS,
          aiBackend: "codex-cli",
          codexCliModel: "",
        },
      },
      runtime
    );

    expect(result.text).toBe("Codexからの回答[1]");
    expect(result.modelLabel).toBe("Codex CLI");
    expect(records[0]!.args).toContain("exec");
    expect(records[0]!.args).toContain("--ignore-user-config");
    expect(records[0]!.args).toContain("--skip-git-repo-check");
    expect(records[0]!.stdin).toContain("簡潔に答えてください");
    expect(capturedOutFile).not.toBe("");
    expect(fs.existsSync(capturedOutFile)).toBe(false);
  });

  it("runCliText (gemini-cli) が JSON 応答を取り出し IneligibleTierError を分かりやすく変換する", async () => {
    const root = createTempRoot();
    const homeDir = path.join(root, "home");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const geminiBin = path.join(homeDir, ".nodebrew", "current", "bin", "gemini");
    makeTempExecutable(geminiBin);

    let mode: "ok" | "ineligible" = "ok";
    const { runtime } = createMockRuntime(homeDir, tmpDir, {
      pathEnv: "",
      onSpawn: (_rec, controls) => {
        if (mode === "ok") {
          controls.writeStdout(
            JSON.stringify({ response: "Gemini CLI からの回答", stats: {} })
          );
          controls.emitClose(0);
        } else {
          controls.writeStderr(
            "IneligibleTierError: This client is no longer supported"
          );
          controls.emitClose(1);
        }
      },
    });

    const okRes = await runCliText(
      {
        backend: "gemini-cli",
        prompt: "テスト",
        settings: {
          ...DEFAULT_VOICE_SETTINGS,
          aiBackend: "gemini-cli",
        },
      },
      runtime
    );
    expect(okRes.text).toBe("Gemini CLI からの回答");
    expect(okRes.modelLabel).toBe("Gemini CLI");

    mode = "ineligible";
    await expect(
      runCliText(
        {
          backend: "gemini-cli",
          prompt: "テスト",
          settings: {
            ...DEFAULT_VOICE_SETTINGS,
            aiBackend: "gemini-cli",
          },
        },
        runtime
      )
    ).rejects.toMatchObject({
      name: "VoiceError",
      code: "api-error",
      needsSettings: true,
    } satisfies Partial<VoiceError>);
  });

  it("runCliText が未ログインエラー・AbortSignal・タイムアウトを適切に処理する", async () => {
    const root = createTempRoot();
    const homeDir = path.join(root, "home");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    makeTempExecutable(path.join(homeDir, ".local", "bin", "claude"));

    let killed = false;
    let scenario: "auth" | "hang" = "auth";
    const { runtime } = createMockRuntime(homeDir, tmpDir, {
      pathEnv: "",
      onSpawn: (_rec, controls) => {
        if (scenario === "auth") {
          controls.writeStderr("Error: Not logged in. Please run /login");
          controls.emitClose(1);
        }
      },
      onKill: () => {
        killed = true;
      },
    });

    await expect(
      runCliText(
        {
          backend: "claude-cli",
          prompt: "hello",
          settings: { ...DEFAULT_VOICE_SETTINGS, aiBackend: "claude-cli" },
        },
        runtime
      )
    ).rejects.toMatchObject({
      code: "api-error",
      needsSettings: true,
    } satisfies Partial<VoiceError>);

    scenario = "hang";
    const ac = new AbortController();
    const promise = runCliText(
      {
        backend: "claude-cli",
        prompt: "hello",
        signal: ac.signal,
        timeoutMs: 5000,
        settings: { ...DEFAULT_VOICE_SETTINGS, aiBackend: "claude-cli" },
      },
      runtime
    );
    setTimeout(() => ac.abort(), 15);
    await expect(promise).rejects.toMatchObject({
      code: "cancelled",
    } satisfies Partial<VoiceError>);
    expect(killed).toBe(true);

    killed = false;
    await expect(
      runCliText(
        {
          backend: "claude-cli",
          prompt: "hello",
          timeoutMs: 25,
          settings: { ...DEFAULT_VOICE_SETTINGS, aiBackend: "claude-cli" },
        },
        runtime
      )
    ).rejects.toMatchObject({
      code: "network-error",
    } satisfies Partial<VoiceError>);
    expect(killed).toBe(true);
  });

  it("transcribeWithWhisperCli が whisper-cli (+ffmpeg変換) と mlx_whisper で文字起こしする", async () => {
    const root = createTempRoot();
    const homeDir = path.join(root, "home");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const whisperCpp = path.join(homeDir, ".local", "bin", "whisper-cli");
    const ffmpegBin = path.join(homeDir, ".local", "bin", "ffmpeg");
    const mlxBin = path.join(homeDir, ".local", "bin", "mlx_whisper");
    makeTempExecutable(whisperCpp);
    makeTempExecutable(ffmpegBin);
    makeTempExecutable(mlxBin);

    const { runtime, records } = createMockRuntime(homeDir, tmpDir, {
      pathEnv: "",
      onSpawn: (rec, controls) => {
        if (rec.command === ffmpegBin) {
          const wavOut = rec.args[rec.args.length - 1]!;
          fs.writeFileSync(wavOut, "RIFF", "utf8");
          controls.emitClose(0);
          return;
        }
        if (rec.command === whisperCpp) {
          const ofIdx = rec.args.indexOf("-of");
          const prefix = rec.args[ofIdx + 1]!;
          fs.writeFileSync(`${prefix}.txt`, " ローカル音声 のテスト \n", "utf8");
          controls.emitClose(0);
          return;
        }
        if (rec.command === mlxBin) {
          const outDirIdx = rec.args.indexOf("--output_dir");
          const outDir = rec.args[outDirIdx + 1]!;
          fs.writeFileSync(
            path.join(outDir, "input.txt"),
            "MLX ウィスパー の結果",
            "utf8"
          );
          controls.emitClose(0);
        }
      },
    });

    const audio = {
      data: new Uint8Array([1, 2, 3, 4]),
      mimeType: "audio/webm",
      filename: "voice.webm",
      durationMs: 1200,
    };

    const cppText = await transcribeWithWhisperCli(
      audio,
      {
        ...DEFAULT_VOICE_SETTINGS,
        provider: "whisper-cli",
        whisperCliPath: whisperCpp,
        whisperCliModel: "~/models/ggml-base.bin",
        language: "ja",
      },
      runtime
    );
    expect(cppText).toBe("ローカル音声 のテスト");
    expect(records.map((r) => r.command)).toEqual([ffmpegBin, whisperCpp]);

    const mlxText = await transcribeWithWhisperCli(
      audio,
      {
        ...DEFAULT_VOICE_SETTINGS,
        provider: "whisper-cli",
        whisperCliPath: mlxBin,
        whisperCliModel: "turbo",
        language: "ja",
      },
      runtime
    );
    expect(mlxText).toBe("MLX ウィスパー の結果");
    expect(records[2]!.args).toContain("--model");
    expect(records[2]!.args).toContain("turbo");
  });
});
