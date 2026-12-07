import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type * as ChildProcessTypes from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { NodeRuntimeAdapter } from "../src/ai/cliRunner";
import {
  KITTY_FLAG_DISAMBIGUATE,
  KITTY_FLAG_REPORT_ALL_KEYS,
  KITTY_FLAG_REPORT_ALTERNATE,
  KITTY_FLAG_REPORT_EVENTS,
  KittyKeyboardController,
  type KittyKeyInput,
} from "../src/terminal/kittyKeyboard";
import {
  PtySession,
  checkPtyAvailability,
  resolveDefaultShell,
} from "../src/terminal/ptySession";

function makeKeyEvent(partial: Partial<KittyKeyInput> & { key: string }): KittyKeyInput {
  return {
    type: "keydown",
    code: partial.code ?? "",
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    ...partial,
  };
}

describe("KittyKeyboardController", () => {
  it("スタック操作 (push / set / pop / reset) と query 応答を正しく管理する", () => {
    const kbd = new KittyKeyboardController();
    expect(kbd.getFlags()).toBe(0);
    expect(kbd.buildQueryResponse()).toBe("\x1b[?0u");

    kbd.pushFlags(KITTY_FLAG_DISAMBIGUATE | KITTY_FLAG_REPORT_ALTERNATE);
    expect(kbd.getFlags()).toBe(5);
    expect(kbd.buildQueryResponse()).toBe("\x1b[?5u");

    kbd.setFlags(KITTY_FLAG_REPORT_EVENTS, 2); // bit OR
    expect(kbd.getFlags()).toBe(7);

    kbd.setFlags(KITTY_FLAG_REPORT_EVENTS, 3); // bit clear
    expect(kbd.getFlags()).toBe(5);

    kbd.pushFlags(15);
    expect(kbd.getFlags()).toBe(15);

    kbd.popFlags(1);
    expect(kbd.getFlags()).toBe(5);

    kbd.reset();
    expect(kbd.getFlags()).toBe(0);
  });

  it("Shift+Enter・Ctrl+C・Escape・日本語IME・Cmdショートカットを適切に処理する", () => {
    const kbd = new KittyKeyboardController();
    kbd.pushFlags(5); // Claude Code 既定 (disambiguate | alternate)

    expect(
      kbd.encodeKeyEvent(
        makeKeyEvent({ key: "Enter", code: "Enter", shiftKey: true })
      )
    ).toBe("\x1b[13;2u");

    expect(
      kbd.encodeKeyEvent(
        makeKeyEvent({ key: "c", code: "KeyC", ctrlKey: true })
      )
    ).toBe("\x1b[99;5u");

    expect(
      kbd.encodeKeyEvent(makeKeyEvent({ key: "Escape", code: "Escape" }))
    ).toBe("\x1b[27u");

    // 通常の文字・Enter・Space は xterm 標準に任せる
    expect(
      kbd.encodeKeyEvent(makeKeyEvent({ key: "Enter", code: "Enter" }))
    ).toBeNull();
    expect(
      kbd.encodeKeyEvent(makeKeyEvent({ key: "a", code: "KeyA" }))
    ).toBeNull();
    expect(
      kbd.encodeKeyEvent(makeKeyEvent({ key: " ", code: "Space" }))
    ).toBeNull();

    // 日本語 IME 中および Cmd キーは無視
    expect(
      kbd.encodeKeyEvent(
        makeKeyEvent({ key: "Enter", code: "Enter", shiftKey: true, isComposing: true })
      )
    ).toBeNull();
    expect(
      kbd.encodeKeyEvent(
        makeKeyEvent({ key: "c", code: "KeyC", metaKey: true, ctrlKey: true })
      )
    ).toBeNull();
  });

  it("REPORT_EVENTS 有効時に Space の repeat (:2) と keyup (:3) を送信する", () => {
    const kbd = new KittyKeyboardController();
    kbd.pushFlags(KITTY_FLAG_DISAMBIGUATE | KITTY_FLAG_REPORT_EVENTS);

    expect(
      kbd.encodeKeyEvent(
        makeKeyEvent({ type: "keydown", key: " ", code: "Space", repeat: true })
      )
    ).toBe("\x1b[32;1:2u");

    expect(
      kbd.encodeKeyEvent(
        makeKeyEvent({ type: "keyup", key: " ", code: "Space" })
      )
    ).toBe("\x1b[32;1:3u");

    kbd.setFlags(KITTY_FLAG_REPORT_ALL_KEYS, 2);
    expect(
      kbd.encodeKeyEvent(
        makeKeyEvent({ type: "keydown", key: " ", code: "Space" })
      )
    ).toBe("\x1b[32u");
  });
});

describe("PtySession", () => {
  it("プラットフォーム判定とデフォルトシェル解決を行う", () => {
    expect(checkPtyAvailability(null).supported).toBe(false);

    const winRuntime: NodeRuntimeAdapter = {
      cp: {} as typeof ChildProcessTypes,
      fs,
      os,
      path,
      env: {},
      platform: "win32",
    };
    expect(checkPtyAvailability(winRuntime).supported).toBe(false);

    if (process.platform !== "win32") {
      const avail = checkPtyAvailability();
      expect(avail.supported).toBe(true);
      expect(avail.pythonPath).toBeTruthy();
      expect(resolveDefaultShell().length).toBeGreaterThan(0);
    }
  });

  it("モックランタイム上で JSON フレーム送信・環境変数補完・終了処理が機能する", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oes-pty-mock-"));
    try {
      const fakePy = path.join(tmpRoot, "python3");
      const fakeZsh = path.join(tmpRoot, "zsh");
      fs.writeFileSync(fakePy, "#!/bin/sh\n", "utf8");
      fs.writeFileSync(fakeZsh, "#!/bin/sh\n", "utf8");
      fs.chmodSync(fakePy, 0o755);
      fs.chmodSync(fakeZsh, 0o755);

      const writtenStdin: string[] = [];
      let spawnedEnv: Record<string, string | undefined> = {};
      let spawnedCwd = "";
      let childRef: EventEmitter | null = null;

      const runtime: NodeRuntimeAdapter = {
        cp: {
          spawn: vi.fn((_cmd, _args, opts) => {
            spawnedEnv = (opts.env ?? {}) as Record<string, string | undefined>;
            spawnedCwd = String(opts.cwd ?? "");
            const child = new EventEmitter() as unknown as ChildProcessTypes.ChildProcessWithoutNullStreams;
            child.stdout = new PassThrough() as never;
            child.stderr = new PassThrough() as never;
            const stdin = new PassThrough();
            stdin.on("data", (d: Buffer | string) => {
              writtenStdin.push(Buffer.isBuffer(d) ? d.toString("utf8") : d);
            });
            child.stdin = stdin as never;
            child.kill = vi.fn(() => true) as never;
            childRef = child as unknown as EventEmitter;
            return child;
          }),
        } as unknown as typeof ChildProcessTypes,
        fs,
        os,
        path,
        env: {
          PATH: tmpRoot,
          SHELL: fakeZsh,
          NO_COLOR: "1",
        },
        platform: "darwin",
      };

      const exits: Array<number | null> = [];
      const pty = new PtySession(
        { onExit: (code) => exits.push(code) },
        runtime
      );

      const started = pty.start({ cwd: tmpRoot, cols: 90, rows: 28 });
      expect(started.command).toBe(fakeZsh);
      expect(spawnedCwd).toBe(tmpRoot);
      expect(spawnedEnv.TERM).toBe("xterm-256color");
      expect(spawnedEnv.NO_COLOR).toBeUndefined();
      expect(pty.isAlive()).toBe(true);

      pty.write("echo test\n");
      pty.resize(120, 40);

      const frames = writtenStdin
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { t: string; d?: string; c?: number; r?: number });
      expect(frames[0]?.t).toBe("i");
      expect(Buffer.from(frames[0]?.d ?? "", "base64").toString("utf8")).toBe(
        "echo test\n"
      );
      expect(frames[1]).toEqual({ t: "r", c: 120, r: 40 });

      (childRef as unknown as EventEmitter).emit("close", 0, null);
      expect(pty.isAlive()).toBe(false);
      expect(exits).toEqual([0]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  if (process.platform !== "win32") {
    it("実際の macOS/Unix PTY で端末サイズ変更 (TIOCSWINSZ) と UTF-8 入出力が動作する", async () => {
      const avail = checkPtyAvailability();
      if (!avail.supported) {
        return;
      }

      const chunks: string[] = [];
      let resolveExit!: (code: number | null) => void;
      const exitPromise = new Promise<number | null>((r) => {
        resolveExit = r;
      });

      const pty = new PtySession({
        onData: (chunk) => {
          chunks.push(Buffer.from(chunk).toString("utf8"));
        },
        onExit: (code) => {
          resolveExit(code);
        },
      });

      pty.start({
        command: "/bin/sh",
        args: ["-c", "read line; stty size; echo LINE:$line"],
        cwd: os.tmpdir(),
        cols: 88,
        rows: 24,
      });

      pty.resize(111, 33);
      pty.write("日本語テスト\n");

      const code = await exitPromise;
      const output = chunks.join("");
      expect(code).toBe(0);
      expect(output).toContain("33 111");
      expect(output).toContain("LINE:日本語テスト");
    });
  }
});
