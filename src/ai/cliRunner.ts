import type * as ChildProcessTypes from "node:child_process";
import type * as FsTypes from "node:fs";
import type * as OsTypes from "node:os";
import type * as PathTypes from "node:path";
import { VoiceError, type RecordedAudio } from "../voice/audioRecorder";
import {
  getAiBackendBadgeLabel,
  type AiBackend,
  type VoiceSearchSettings,
} from "../voice/voiceConfig";

export interface NodeRuntimeAdapter {
  cp: typeof ChildProcessTypes;
  fs: typeof FsTypes;
  os: typeof OsTypes;
  path: typeof PathTypes;
  env: Record<string, string | undefined>;
  platform: string;
}

export interface CliRunRequest {
  backend: Exclude<AiBackend, "gemini-api">;
  prompt: string;
  systemInstruction?: string;
  settings: VoiceSearchSettings;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CliRunResult {
  text: string;
  modelLabel: string;
  executablePath: string;
}

export interface CliDetectionInfo {
  available: boolean;
  path: string | null;
}

export interface DetectedClis {
  isDesktop: boolean;
  claude: CliDetectionInfo;
  codex: CliDetectionInfo;
  gemini: CliDetectionInfo;
  whisperCli: CliDetectionInfo;
}

const DEFAULT_CLI_TIMEOUT_MS = 90_000;
const WHISPER_CLI_TIMEOUT_MS = 120_000;

function isNodeDesktopRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    Boolean(process.versions?.node)
  );
}

export function getDefaultNodeAdapter(): NodeRuntimeAdapter | null {
  if (!isNodeDesktopRuntime() || typeof require !== "function") {
    return null;
  }
  try {
    const cp = require("child_process") as typeof ChildProcessTypes;
    const fs = require("fs") as typeof FsTypes;
    const os = require("os") as typeof OsTypes;
    const path = require("path") as typeof PathTypes;
    return {
      cp,
      fs,
      os,
      path,
      env: process.env,
      platform: process.platform,
    };
  } catch {
    return null;
  }
}

function expandHomePath(rawPath: string, homeDir: string, pathMod: typeof PathTypes): string {
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return pathMod.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function collectCandidateDirectories(
  runtime: NodeRuntimeAdapter
): string[] {
  const { fs, os, path, env, platform } = runtime;
  const homeDir = os.homedir();
  const sep = platform === "win32" ? ";" : ":";
  const pathDirs = (env.PATH ?? "")
    .split(sep)
    .map((d) => d.trim())
    .filter(Boolean);

  const extraDirs: string[] = [];
  if (platform === "win32") {
    const appData = env.APPDATA ?? path.join(homeDir, "AppData", "Roaming");
    const localAppData =
      env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    extraDirs.push(
      path.join(appData, "npm"),
      path.join(localAppData, "Programs", "nodejs"),
      path.join(homeDir, ".local", "bin"),
      path.join(homeDir, ".cargo", "bin")
    );
  } else {
    extraDirs.push(
      path.join(homeDir, ".local", "bin"),
      path.join(homeDir, ".nodebrew", "current", "bin"),
      "/Library/Frameworks/Python.framework/Versions/Current/bin",
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      path.join(homeDir, ".npm-global", "bin"),
      path.join(homeDir, ".pnpm"),
      path.join(homeDir, ".bun", "bin"),
      path.join(homeDir, ".cargo", "bin"),
      path.join(homeDir, ".volta", "bin")
    );

    // nvm インストール環境を探索（新しいバージョン優先）
    const nvmVersionsDir = path.join(homeDir, ".nvm", "versions", "node");
    try {
      if (fs.existsSync(nvmVersionsDir)) {
        const versions = fs
          .readdirSync(nvmVersionsDir)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const ver of versions) {
          extraDirs.push(path.join(nvmVersionsDir, ver, "bin"));
        }
      }
    } catch {
      // ignore
    }
  }

  const seen = new Set<string>();
  const combined: string[] = [];
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      combined.push(dir);
    }
  }
  return combined;
}

function isExecutableFile(
  filePath: string,
  runtime: NodeRuntimeAdapter
): boolean {
  const { fs, platform } = runtime;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveCliExecutable(
  binaryNames: readonly string[],
  customPath?: string,
  runtimeArg?: NodeRuntimeAdapter | null
): string | null {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    return null;
  }

  const { os, path, platform } = runtime;
  const homeDir = os.homedir();

  if (customPath && customPath.trim().length > 0) {
    const expanded = expandHomePath(customPath.trim(), homeDir, path);
    if (isExecutableFile(expanded, runtime)) {
      return expanded;
    }
    // バイナリ名としてカスタム指定された場合も探索
    if (!expanded.includes("/") && !expanded.includes("\\")) {
      return resolveCliExecutable([expanded], undefined, runtime);
    }
    return null;
  }

  const dirs = collectCandidateDirectories(runtime);
  const suffixes = platform === "win32" ? ["", ".cmd", ".exe", ".bat"] : [""];

  for (const name of binaryNames) {
    for (const dir of dirs) {
      for (const suffix of suffixes) {
        const candidate = path.join(dir, `${name}${suffix}`);
        if (isExecutableFile(candidate, runtime)) {
          return candidate;
        }
      }
    }
  }

  return null;
}

export function buildAugmentedCliEnv(
  executablePath: string,
  runtime: NodeRuntimeAdapter
): Record<string, string | undefined> {
  const { path, env, platform } = runtime;
  const sep = platform === "win32" ? ";" : ":";
  const execDir = path.dirname(executablePath);
  const dirs = collectCandidateDirectories(runtime);
  const mergedDirs = [execDir, ...dirs.filter((d) => d !== execDir)];

  return {
    ...env,
    PATH: mergedDirs.join(sep),
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
}

export function detectInstalledClis(
  settings?: Partial<VoiceSearchSettings>,
  runtimeArg?: NodeRuntimeAdapter | null
): DetectedClis {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    return {
      isDesktop: false,
      claude: { available: false, path: null },
      codex: { available: false, path: null },
      gemini: { available: false, path: null },
      whisperCli: { available: false, path: null },
    };
  }

  const claudePath = resolveCliExecutable(
    ["claude"],
    settings?.claudeCliPath,
    runtime
  );
  const codexPath = resolveCliExecutable(
    ["codex"],
    settings?.codexCliPath,
    runtime
  );
  const geminiPath = resolveCliExecutable(
    ["gemini"],
    settings?.geminiCliPath,
    runtime
  );
  const whisperPath = resolveCliExecutable(
    ["whisper-cli", "mlx_whisper", "whisper", "faster-whisper"],
    settings?.whisperCliPath,
    runtime
  );

  return {
    isDesktop: true,
    claude: { available: Boolean(claudePath), path: claudePath },
    codex: { available: Boolean(codexPath), path: codexPath },
    gemini: { available: Boolean(geminiPath), path: geminiPath },
    whisperCli: { available: Boolean(whisperPath), path: whisperPath },
  };
}

function formatCliFailureMessage(
  label: string,
  exitCode: number | null,
  stdout: string,
  stderr: string
): VoiceError {
  const combined = `${stderr}\n${stdout}`.trim();
  const lower = combined.toLowerCase();

  if (
    lower.includes("not logged in") ||
    lower.includes("please log in") ||
    lower.includes("login required") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication") ||
    lower.includes("ineligibletiererror")
  ) {
    if (lower.includes("ineligibletiererror")) {
      return new VoiceError(
        "api-error",
        `${label} が現在のアカウント種別に対応していません（無料枠制限等）。別の CLI（Claude CLI / Codex CLI）または Gemini API キーへ切り替えてください。`,
        true
      );
    }
    return new VoiceError(
      "api-error",
      `${label} にログインされていません。ターミナルで該当 CLI のログインを済ませてから再度お試しください。`,
      true
    );
  }

  if (lower.includes("rate limit") || lower.includes("429") || lower.includes("overloaded") || lower.includes("503")) {
    return new VoiceError(
      "api-error",
      `${label} のサービス側が一時的に混み合っています。少し待ってから再度お試しください。`
    );
  }

  const firstUsefulLine =
    combined
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(
        (line) =>
          line.length > 0 &&
          !line.startsWith("Warning:") &&
          !line.startsWith("Skill conflict") &&
          !line.startsWith("Ripgrep is not available") &&
          !line.startsWith("MCP issues detected")
      ) ?? "";

  const detail = firstUsefulLine.slice(0, 180);
  return new VoiceError(
    "api-error",
    `${label} の実行に失敗しました (code ${exitCode ?? "?"})${detail ? `: ${detail}` : ""}`
  );
}

interface SpawnOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function spawnCliCommand(
  executablePath: string,
  args: readonly string[],
  options: {
    stdinText?: string;
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutMs: number;
    signal?: AbortSignal;
    label: string;
  },
  runtime: NodeRuntimeAdapter
): Promise<SpawnOutput> {
  return new Promise<SpawnOutput>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new VoiceError("cancelled", "AI 処理をキャンセルしました。"));
      return;
    }

    const useShell =
      runtime.platform === "win32" &&
      (executablePath.toLowerCase().endsWith(".cmd") ||
        executablePath.toLowerCase().endsWith(".bat"));

    const child = runtime.cp.spawn(executablePath, [...args], {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: useShell,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const cleanupListeners = () => {
      clearTimeout(timeoutHandle);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const killChild = () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 500);
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      killChild();
      reject(new VoiceError("cancelled", "AI 処理をキャンセルしました。"));
    };

    const timeoutHandle = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      killChild();
      reject(
        new VoiceError(
          "network-error",
          `${options.label} の応答がタイムアウトしました (${Math.round(
            options.timeoutMs / 1000
          )}秒)。`
        )
      );
    }, options.timeoutMs);

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.on("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      reject(
        new VoiceError(
          "config-missing",
          `${options.label} を起動できませんでした: ${err.message}`,
          true
        )
      );
    });

    child.on("close", (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    try {
      if (child.stdin) {
        if (options.stdinText !== undefined) {
          child.stdin.write(options.stdinText, "utf8");
        }
        child.stdin.end();
      }
    } catch {
      // ignore EPIPE if child exited early
    }
  });
}

function getCliMissingError(backend: Exclude<AiBackend, "gemini-api">): VoiceError {
  switch (backend) {
    case "claude-cli":
      return new VoiceError(
        "config-missing",
        "Claude Code CLI (`claude`) が見つかりませんでした。インストール済みか確認するか、設定で実行パスを指定してください。",
        true
      );
    case "codex-cli":
      return new VoiceError(
        "config-missing",
        "Codex CLI (`codex`) が見つかりませんでした。インストール済みか確認するか、設定で実行パスを指定してください。",
        true
      );
    case "gemini-cli":
      return new VoiceError(
        "config-missing",
        "Gemini CLI (`gemini`) が見つかりませんでした。インストール済みか確認するか、設定で実行パスを指定してください。",
        true
      );
  }
}

export function validateCliBackendReady(
  backend: Exclude<AiBackend, "gemini-api">,
  settings: VoiceSearchSettings,
  runtimeArg?: NodeRuntimeAdapter | null
): VoiceError | null {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    return new VoiceError(
      "not-supported",
      "CLI 連携はデスクトップ版 Obsidian でのみ利用できます。モバイル版では Gemini API モードをご利用ください。",
      true
    );
  }

  const binaryName =
    backend === "claude-cli"
      ? "claude"
      : backend === "codex-cli"
        ? "codex"
        : "gemini";
  const customPath =
    backend === "claude-cli"
      ? settings.claudeCliPath
      : backend === "codex-cli"
        ? settings.codexCliPath
        : settings.geminiCliPath;

  const resolved = resolveCliExecutable([binaryName], customPath, runtime);
  if (!resolved) {
    return getCliMissingError(backend);
  }
  return null;
}

function parseGeminiCliStdout(rawStdout: string): string {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return "";
  }
  try {
    const parsed = JSON.parse(trimmed) as { response?: unknown; text?: unknown };
    if (typeof parsed.response === "string") {
      return parsed.response.trim();
    }
    if (typeof parsed.text === "string") {
      return parsed.text.trim();
    }
  } catch {
    // プレーンテキストとして返す
  }
  return trimmed;
}

/**
 * ローカルにインストール・ログイン済みの AI CLI (`claude`, `codex`, `gemini`) を
 * 非対話モードで起動し、API キー不要でテキスト生成結果を得る。
 */
export async function runCliText(
  req: CliRunRequest,
  runtimeArg?: NodeRuntimeAdapter | null
): Promise<CliRunResult> {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    throw new VoiceError(
      "not-supported",
      "CLI 連携はデスクトップ版 Obsidian でのみ利用できます。",
      true
    );
  }

  const label = getAiBackendBadgeLabel(req.settings);
  const timeoutMs = req.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const cwd = runtime.os.tmpdir();

  if (req.backend === "claude-cli") {
    const execPath = resolveCliExecutable(
      ["claude"],
      req.settings.claudeCliPath,
      runtime
    );
    if (!execPath) {
      throw getCliMissingError("claude-cli");
    }

    const args = [
      "-p",
      "--output-format",
      "text",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--no-chrome",
    ];
    const model = req.settings.claudeCliModel.trim();
    if (model) {
      args.push("--model", model);
    }
    if (req.systemInstruction?.trim()) {
      args.push("--system-prompt", req.systemInstruction.trim());
    }

    const res = await spawnCliCommand(
      execPath,
      args,
      {
        stdinText: req.prompt,
        cwd,
        env: buildAugmentedCliEnv(execPath, runtime),
        timeoutMs,
        signal: req.signal,
        label,
      },
      runtime
    );

    if (res.exitCode !== 0) {
      throw formatCliFailureMessage(label, res.exitCode, res.stdout, res.stderr);
    }
    const text = res.stdout.trim();
    if (!text) {
      throw new VoiceError("api-error", `${label} から空の応答が返されました。`);
    }
    return { text, modelLabel: label, executablePath: execPath };
  }

  if (req.backend === "codex-cli") {
    const execPath = resolveCliExecutable(
      ["codex"],
      req.settings.codexCliPath,
      runtime
    );
    if (!execPath) {
      throw getCliMissingError("codex-cli");
    }

    const outFile = runtime.path.join(
      runtime.os.tmpdir(),
      `oes-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`
    );

    const args = [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "-s",
      "read-only",
      "--color",
      "never",
      "-c",
      'model_reasoning_effort="low"',
      "-o",
      outFile,
    ];
    const model = req.settings.codexCliModel.trim();
    if (model) {
      args.push("-m", model);
    }
    args.push("-");

    const combinedPrompt = req.systemInstruction?.trim()
      ? `${req.systemInstruction.trim()}\n\n${req.prompt}`
      : req.prompt;

    try {
      const res = await spawnCliCommand(
        execPath,
        args,
        {
          stdinText: combinedPrompt,
          cwd,
          env: buildAugmentedCliEnv(execPath, runtime),
          timeoutMs,
          signal: req.signal,
          label,
        },
        runtime
      );

      let fileText = "";
      try {
        if (runtime.fs.existsSync(outFile)) {
          fileText = runtime.fs.readFileSync(outFile, "utf8").trim();
        }
      } catch {
        fileText = "";
      }

      if (res.exitCode !== 0 && !fileText) {
        throw formatCliFailureMessage(label, res.exitCode, res.stdout, res.stderr);
      }

      const text = fileText || res.stdout.trim();
      if (!text) {
        throw new VoiceError("api-error", `${label} から空の応答が返されました。`);
      }
      return { text, modelLabel: label, executablePath: execPath };
    } finally {
      try {
        if (runtime.fs.existsSync(outFile)) {
          runtime.fs.unlinkSync(outFile);
        }
      } catch {
        // ignore cleanup errors
      }
    }
  }

  // gemini-cli
  const execPath = resolveCliExecutable(
    ["gemini"],
    req.settings.geminiCliPath,
    runtime
  );
  if (!execPath) {
    throw getCliMissingError("gemini-cli");
  }

  const args = ["-p", "", "-o", "json"];
  const model = req.settings.geminiCliModel.trim();
  if (model) {
    args.push("-m", model);
  }

  const combinedPrompt = req.systemInstruction?.trim()
    ? `${req.systemInstruction.trim()}\n\n${req.prompt}`
    : req.prompt;

  const res = await spawnCliCommand(
    execPath,
    args,
    {
      stdinText: combinedPrompt,
      cwd,
      env: buildAugmentedCliEnv(execPath, runtime),
      timeoutMs,
      signal: req.signal,
      label,
    },
    runtime
  );

  if (res.exitCode !== 0) {
    throw formatCliFailureMessage(label, res.exitCode, res.stdout, res.stderr);
  }

  const text = parseGeminiCliStdout(res.stdout);
  if (!text) {
    throw new VoiceError("api-error", `${label} から空の応答が返されました。`);
  }
  return { text, modelLabel: label, executablePath: execPath };
}

export function validateWhisperCliReady(
  settings: VoiceSearchSettings,
  runtimeArg?: NodeRuntimeAdapter | null
): VoiceError | null {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    return new VoiceError(
      "not-supported",
      "ローカル Whisper CLI はデスクトップ版 Obsidian でのみ利用できます。",
      true
    );
  }
  const execPath = resolveCliExecutable(
    ["whisper-cli", "mlx_whisper", "whisper", "faster-whisper"],
    settings.whisperCliPath,
    runtime
  );
  if (!execPath) {
    return new VoiceError(
      "config-missing",
      "ローカル Whisper CLI (`whisper-cli` / `mlx_whisper` / `whisper`) が見つかりません。導入するか別の音声認識プロバイダを選択してください。",
      true
    );
  }
  return null;
}

/**
 * ローカルにインストールされた Whisper CLI (`whisper-cli`, `mlx_whisper`, `whisper`) で
 * API キーなし・完全オフラインで録音音声を文字起こしする。
 */
export async function transcribeWithWhisperCli(
  audio: RecordedAudio,
  settings: VoiceSearchSettings,
  runtimeArg?: NodeRuntimeAdapter | null
): Promise<string> {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    throw new VoiceError(
      "not-supported",
      "ローカル Whisper CLI はデスクトップ版 Obsidian でのみ利用できます。",
      true
    );
  }

  const execPath = resolveCliExecutable(
    ["whisper-cli", "mlx_whisper", "whisper", "faster-whisper"],
    settings.whisperCliPath,
    runtime
  );
  if (!execPath) {
    throw new VoiceError(
      "config-missing",
      "ローカル Whisper CLI (`whisper-cli` / `mlx_whisper` / `whisper`) が見つかりません。",
      true
    );
  }

  const workDir = runtime.fs.mkdtempSync(
    runtime.path.join(runtime.os.tmpdir(), "oes-whisper-")
  );
  const ext = audio.filename.split(".").pop() || "webm";
  const rawAudioPath = runtime.path.join(workDir, `input.${ext}`);
  const wavAudioPath = runtime.path.join(workDir, "input.wav");
  const baseName = runtime.path.basename(execPath).toLowerCase();
  const isWhisperCpp = baseName.includes("whisper-cli");

  try {
    runtime.fs.writeFileSync(rawAudioPath, Buffer.from(audio.data));

    let inputForCli = rawAudioPath;
    if (isWhisperCpp && ext.toLowerCase() !== "wav") {
      const ffmpegPath = resolveCliExecutable(["ffmpeg"], undefined, runtime);
      if (!ffmpegPath) {
        throw new VoiceError(
          "config-missing",
          "whisper-cli で音声を変換するには ffmpeg が必要です（`brew install ffmpeg`）。",
          true
        );
      }
      const ffRes = await spawnCliCommand(
        ffmpegPath,
        ["-y", "-i", rawAudioPath, "-ar", "16000", "-ac", "1", wavAudioPath],
        {
          cwd: workDir,
          env: buildAugmentedCliEnv(ffmpegPath, runtime),
          timeoutMs: 30_000,
          label: "ffmpeg",
        },
        runtime
      );
      if (ffRes.exitCode !== 0 || !runtime.fs.existsSync(wavAudioPath)) {
        throw new VoiceError(
          "api-error",
          "録音音声の WAV 変換 (ffmpeg) に失敗しました。"
        );
      }
      inputForCli = wavAudioPath;
    }

    const args: string[] = [];
    const modelArg = settings.whisperCliModel.trim();
    const lang = settings.language.trim();

    if (isWhisperCpp) {
      const outPrefix = runtime.path.join(workDir, "transcript");
      if (modelArg) {
        args.push("-m", expandHomePath(modelArg, runtime.os.homedir(), runtime.path));
      }
      if (lang) {
        args.push("-l", lang);
      }
      args.push("-f", inputForCli, "-otxt", "-of", outPrefix, "-nt", "-np");

      const res = await spawnCliCommand(
        execPath,
        args,
        {
          cwd: workDir,
          env: buildAugmentedCliEnv(execPath, runtime),
          timeoutMs: WHISPER_CLI_TIMEOUT_MS,
          label: "whisper-cli",
        },
        runtime
      );
      const txtFile = `${outPrefix}.txt`;
      if (res.exitCode !== 0) {
        throw formatCliFailureMessage("whisper-cli", res.exitCode, res.stdout, res.stderr);
      }
      if (runtime.fs.existsSync(txtFile)) {
        return runtime.fs.readFileSync(txtFile, "utf8").replace(/\s+/g, " ").trim();
      }
      return res.stdout.replace(/\s+/g, " ").trim();
    }

    // openai-whisper / mlx_whisper
    args.push(inputForCli, "--output_format", "txt", "--output_dir", workDir);
    if (lang) {
      args.push("--language", lang);
    }
    if (modelArg) {
      args.push("--model", modelArg);
    }

    const res = await spawnCliCommand(
      execPath,
      args,
      {
        cwd: workDir,
        env: buildAugmentedCliEnv(execPath, runtime),
        timeoutMs: WHISPER_CLI_TIMEOUT_MS,
        label: baseName,
      },
      runtime
    );
    if (res.exitCode !== 0) {
      throw formatCliFailureMessage(baseName, res.exitCode, res.stdout, res.stderr);
    }

    const expectedTxt = runtime.path.join(workDir, "input.txt");
    if (runtime.fs.existsSync(expectedTxt)) {
      return runtime.fs.readFileSync(expectedTxt, "utf8").replace(/\s+/g, " ").trim();
    }
    return res.stdout.replace(/\s+/g, " ").trim();
  } finally {
    try {
      runtime.fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}
