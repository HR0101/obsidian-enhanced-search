import {
  buildAugmentedCliEnv,
  getDefaultNodeAdapter,
  resolveCliExecutable,
  type NodeRuntimeAdapter,
} from "../ai/cliRunner";

export interface PtySpawnOptions {
  /** 起動するシェルまたはコマンド（省略時は $SHELL / zsh / bash） */
  command?: string;
  args?: readonly string[];
  /** 作業ディレクトリ（既定は Vault ルート） */
  cwd?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string | undefined>;
}

export interface PtySessionEvents {
  onData?: (chunk: Uint8Array) => void;
  onExit?: (exitCode: number | null, signal: number | null) => void;
  onError?: (err: Error) => void;
}

export interface PtyAvailability {
  supported: boolean;
  pythonPath: string | null;
  reason?: string;
}

/**
 * Node 環境下で Python stdlib `pty` を使ってネイティブモジュールなしに
 * macOS / Linux の疑似端末 (PTY) を提供するインラインヘルパー。
 * stdin は JSON 行 (`{"t":"i","d":"<b64>"}` / `{"t":"r","c":cols,"r":rows}`)、
 * stdout は PTY マスタからの生バイト列をそのまま流す。
 */
export const UNIX_PTY_HELPER_PY = `
import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios

def set_winsize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(2, rows), max(2, cols), 0, 0))

def write_all(fd, data):
    view = memoryview(data)
    sent = 0
    total = len(view)
    while sent < total:
        n = os.write(fd, view[sent:])
        if n <= 0:
            break
        sent += n

def main():
    cols = max(2, int(sys.argv[1]))
    rows = max(2, int(sys.argv[2]))
    cmd = sys.argv[3:]
    if not cmd:
        sys.exit(2)

    master_fd, slave_fd = pty.openpty()
    set_winsize(slave_fd, rows, cols)

    pid = os.fork()
    if pid == 0:
        os.close(master_fd)
        try:
            os.setsid()
        except OSError:
            pass
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError:
            pass
        os.dup2(slave_fd, 0)
        os.dup2(slave_fd, 1)
        os.dup2(slave_fd, 2)
        if slave_fd > 2:
            os.close(slave_fd)
        try:
            os.execvp(cmd[0], cmd)
        except Exception as err:
            try:
                os.write(2, (str(err) + "\\n").encode("utf-8", "replace"))
            except OSError:
                pass
            os._exit(127)

    os.close(slave_fd)

    def terminate_child(sig=signal.SIGHUP):
        try:
            os.killpg(pid, sig)
        except OSError:
            try:
                os.kill(pid, sig)
            except OSError:
                pass

    signal.signal(signal.SIGTERM, lambda _s, _f: terminate_child(signal.SIGTERM))
    signal.signal(signal.SIGHUP, lambda _s, _f: terminate_child(signal.SIGHUP))

    in_buf = bytearray()
    stdin_open = True
    child_exited = False
    wait_status = 0

    while True:
        watch = [master_fd]
        if stdin_open:
            watch.append(0)
        try:
            readable, _, _ = select.select(watch, [], [], 0.2)
        except InterruptedError:
            continue
        except (OSError, ValueError):
            break

        if 0 in readable:
            try:
                chunk = os.read(0, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                stdin_open = False
                terminate_child(signal.SIGHUP)
            else:
                in_buf.extend(chunk)
                while True:
                    nl = in_buf.find(b"\\n")
                    if nl == -1:
                        break
                    raw_line = bytes(in_buf[:nl]).strip()
                    del in_buf[:nl + 1]
                    if not raw_line:
                        continue
                    try:
                        msg = json.loads(raw_line.decode("utf-8"))
                    except Exception:
                        continue
                    kind = msg.get("t")
                    if kind == "i":
                        payload = base64.b64decode(msg.get("d", ""))
                        if payload:
                            try:
                                write_all(master_fd, payload)
                            except OSError:
                                pass
                    elif kind == "r":
                        try:
                            set_winsize(master_fd, int(msg.get("r", rows)), int(msg.get("c", cols)))
                        except OSError:
                            pass

        if master_fd in readable:
            try:
                out = os.read(master_fd, 65536)
            except OSError as err:
                if err.errno == errno.EIO:
                    out = b""
                else:
                    raise
            if not out:
                break
            write_all(1, out)

        if not child_exited:
            try:
                wpid, wstatus = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    child_exited = True
                    wait_status = wstatus
            except ChildProcessError:
                child_exited = True

    try:
        os.close(master_fd)
    except OSError:
        pass

    if not child_exited:
        try:
            _, wait_status = os.waitpid(pid, 0)
        except ChildProcessError:
            wait_status = 0

    if hasattr(os, "waitstatus_to_exitcode"):
        code = os.waitstatus_to_exitcode(wait_status)
        if code < 0:
            code = 128 + (-code)
    else:
        code = os.WEXITSTATUS(wait_status) if os.WIFEXITED(wait_status) else 1
    sys.exit(code)

if __name__ == "__main__":
    main()
`.trim();

export function checkPtyAvailability(
  runtimeArg?: NodeRuntimeAdapter | null
): PtyAvailability {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    return {
      supported: false,
      pythonPath: null,
      reason: "内蔵ターミナルはデスクトップ版 Obsidian 専用です。",
    };
  }
  if (runtime.platform === "win32") {
    return {
      supported: false,
      pythonPath: null,
      reason:
        "現在の内蔵 PTY バックエンドは macOS / Linux (Unix PTY) 向けです。",
    };
  }
  const pythonPath = resolveCliExecutable(["python3", "python"], undefined, runtime);
  if (!pythonPath) {
    return {
      supported: false,
      pythonPath: null,
      reason:
        "PTY 起動用の python3 が見つかりませんでした。macOS 標準 Python または Homebrew Python 3 を導入してください。",
    };
  }
  return {
    supported: true,
    pythonPath,
  };
}

export function resolveDefaultShell(
  runtimeArg?: NodeRuntimeAdapter | null
): string {
  const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
  if (!runtime) {
    return "/bin/zsh";
  }
  const envShell = runtime.env.SHELL?.trim();
  if (envShell) {
    const resolved = resolveCliExecutable([envShell], envShell, runtime);
    if (resolved) {
      return resolved;
    }
  }
  return (
    resolveCliExecutable(["zsh", "bash", "sh"], undefined, runtime) ?? "/bin/sh"
  );
}

export class PtySession {
  private readonly runtime: NodeRuntimeAdapter;
  private child: ReturnType<NodeRuntimeAdapter["cp"]["spawn"]> | null = null;
  private alive = false;
  private readonly dataListeners = new Set<(chunk: Uint8Array) => void>();
  private readonly exitListeners = new Set<
    (exitCode: number | null, signal: number | null) => void
  >();
  private readonly errorListeners = new Set<(err: Error) => void>();

  constructor(
    events?: PtySessionEvents,
    runtimeArg?: NodeRuntimeAdapter | null
  ) {
    const runtime = runtimeArg === undefined ? getDefaultNodeAdapter() : runtimeArg;
    if (!runtime) {
      throw new Error("内蔵ターミナルはデスクトップ版 Obsidian でのみ利用できます。");
    }
    this.runtime = runtime;
    if (events?.onData) {
      this.dataListeners.add(events.onData);
    }
    if (events?.onExit) {
      this.exitListeners.add(events.onExit);
    }
    if (events?.onError) {
      this.errorListeners.add(events.onError);
    }
  }

  onData(cb: (chunk: Uint8Array) => void): () => void {
    this.dataListeners.add(cb);
    return () => this.dataListeners.delete(cb);
  }

  onExit(cb: (exitCode: number | null, signal: number | null) => void): () => void {
    this.exitListeners.add(cb);
    return () => this.exitListeners.delete(cb);
  }

  onError(cb: (err: Error) => void): () => void {
    this.errorListeners.add(cb);
    return () => this.errorListeners.delete(cb);
  }

  isAlive(): boolean {
    return this.alive;
  }

  start(options: PtySpawnOptions = {}): { command: string; cwd: string } {
    if (this.alive) {
      this.kill();
    }

    const avail = checkPtyAvailability(this.runtime);
    if (!avail.supported || !avail.pythonPath) {
      throw new Error(avail.reason ?? "PTY を利用できません。");
    }

    const shellPath = resolveDefaultShell(this.runtime);
    const command = options.command?.trim() || shellPath;
    const isInteractiveShell =
      command === shellPath && (!options.args || options.args.length === 0);
    const args = isInteractiveShell
      ? ["-l"]
      : [...(options.args ?? [])];

    const cwd =
      options.cwd?.trim() || this.runtime.os.homedir() || this.runtime.os.tmpdir();
    const cols = Math.max(20, Math.round(options.cols ?? 100));
    const rows = Math.max(5, Math.round(options.rows ?? 30));

    const augmentedEnv = buildAugmentedCliEnv(command, this.runtime);
    const lang =
      augmentedEnv.LANG?.trim() ||
      augmentedEnv.LC_ALL?.trim() ||
      "ja_JP.UTF-8";

    const spawnEnv: Record<string, string | undefined> = {
      ...augmentedEnv,
      ...options.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: lang,
      TERM_PROGRAM: "obsidian-enhanced-search",
    };
    // NO_COLOR があるとターミナル内のカラー出力まで消えてしまうため外す
    delete spawnEnv.NO_COLOR;
    delete spawnEnv.FORCE_COLOR;

    const child = this.runtime.cp.spawn(
      avail.pythonPath,
      ["-u", "-c", UNIX_PTY_HELPER_PY, String(cols), String(rows), command, ...args],
      {
        cwd,
        env: spawnEnv as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    this.child = child;
    this.alive = true;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (const listener of this.dataListeners) {
        listener(bytes);
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (const listener of this.dataListeners) {
        listener(bytes);
      }
    });

    child.on("error", (err: Error) => {
      this.alive = false;
      for (const listener of this.errorListeners) {
        listener(err);
      }
    });

    child.on("close", (code: number | null, sig: NodeJS.Signals | null) => {
      if (this.child === child) {
        this.alive = false;
        this.child = null;
      }
      const sigNum = typeof sig === "number" ? sig : null;
      for (const listener of this.exitListeners) {
        listener(code, sigNum);
      }
    });

    return { command, cwd };
  }

  write(data: string | Uint8Array): void {
    if (!this.alive || !this.child?.stdin?.writable) {
      return;
    }
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const frame = JSON.stringify({ t: "i", d: buf.toString("base64") }) + "\n";
    try {
      this.child.stdin.write(frame);
    } catch {
      // ignore EPIPE
    }
  }

  resize(cols: number, rows: number): void {
    if (!this.alive || !this.child?.stdin?.writable) {
      return;
    }
    const safeCols = Math.max(2, Math.round(cols));
    const safeRows = Math.max(2, Math.round(rows));
    const frame = JSON.stringify({ t: "r", c: safeCols, r: safeRows }) + "\n";
    try {
      this.child.stdin.write(frame);
    } catch {
      // ignore EPIPE
    }
  }

  kill(): void {
    const child = this.child;
    if (!child) {
      return;
    }
    this.alive = false;
    this.child = null;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 400);
    } catch {
      // ignore
    }
  }
}
