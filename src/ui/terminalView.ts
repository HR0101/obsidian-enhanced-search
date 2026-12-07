import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import { ItemView, Notice, WorkspaceLeaf, setIcon } from "obsidian";
import { detectInstalledClis } from "../ai/cliRunner";
import { KittyKeyboardController } from "../terminal/kittyKeyboard";
import {
  PtySession,
  checkPtyAvailability,
  resolveDefaultShell,
} from "../terminal/ptySession";

export const VIEW_TYPE_ENHANCED_TERMINAL = "enhanced-paragraph-terminal-view";

function readCssColor(
  styles: CSSStyleDeclaration,
  varName: string,
  fallback: string
): string {
  const val = styles.getPropertyValue(varName).trim();
  return val || fallback;
}

function buildTerminalTheme(): ITheme {
  const isDark = document.body.classList.contains("theme-dark");
  const styles = getComputedStyle(document.body);

  if (isDark) {
    const bg = readCssColor(styles, "--background-primary", "#1e1e1e");
    const fg = readCssColor(styles, "--text-normal", "#e4e4e7");
    const accent = readCssColor(styles, "--interactive-accent", "#7f6df2");
    return {
      background: bg,
      foreground: fg,
      cursor: fg,
      cursorAccent: bg,
      selectionBackground: "rgba(127, 109, 242, 0.35)",
      black: "#27272a",
      red: "#f87171",
      green: "#4ade80",
      yellow: "#facc15",
      blue: "#60a5fa",
      magenta: accent,
      cyan: "#2dd4bf",
      white: "#e4e4e7",
      brightBlack: "#71717a",
      brightRed: "#fca5a5",
      brightGreen: "#86efac",
      brightYellow: "#fde047",
      brightBlue: "#93c5fd",
      brightMagenta: "#c4b5fd",
      brightCyan: "#5eead4",
      brightWhite: "#ffffff",
    };
  }

  const bg = readCssColor(styles, "--background-primary", "#ffffff");
  const fg = readCssColor(styles, "--text-normal", "#1f2328");
  const accent = readCssColor(styles, "--interactive-accent", "#5b48e8");
  return {
    background: bg,
    foreground: fg,
    cursor: fg,
    cursorAccent: bg,
    selectionBackground: "rgba(91, 72, 232, 0.22)",
    black: "#24292f",
    red: "#cf222e",
    green: "#1a7f37",
    yellow: "#9a6700",
    blue: "#0969da",
    magenta: accent,
    cyan: "#0598bc",
    white: "#57606a",
    brightBlack: "#6e7781",
    brightRed: "#a40e26",
    brightGreen: "#2da44e",
    brightYellow: "#bf8700",
    brightBlue: "#218bff",
    brightMagenta: "#8250df",
    brightCyan: "#1b7c83",
    brightWhite: "#8c959f",
  };
}

function getVaultBasePath(view: ItemView): string {
  const adapter = view.app.vault.adapter as unknown as {
    getBasePath?: () => string;
  };
  if (typeof adapter.getBasePath === "function") {
    const base = adapter.getBasePath().trim();
    if (base) {
      return base;
    }
  }
  return "";
}

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export class EnhancedTerminalView extends ItemView {
  private terminal: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private pty: PtySession | null = null;
  private readonly kitty = new KittyKeyboardController();
  private resizeObserver: ResizeObserver | null = null;
  private resizeTimer: number | null = null;

  private hostEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private cwdPath = "";
  private pendingInitialCommand: string | null = null;
  private awaitingPromptForPendingCmd = false;
  private hasReceivedOutput = false;
  private interceptedKeydownCode: string | null = null;
  private processExited = false;

  constructor(leaf: WorkspaceLeaf, initialCommand?: string) {
    super(leaf);
    if (initialCommand?.trim()) {
      this.pendingInitialCommand = initialCommand.trim();
    }
  }

  getViewType(): string {
    return VIEW_TYPE_ENHANCED_TERMINAL;
  }

  getDisplayText(): string {
    return "Terminal";
  }

  getIcon(): string {
    return "terminal";
  }

  focusTerminal(): void {
    this.terminal?.focus();
  }

  runCommand(command: string): void {
    const cleaned = command.trim();
    if (!cleaned) {
      return;
    }
    if (!this.pty || !this.pty.isAlive()) {
      this.pendingInitialCommand = cleaned;
      this.startPtySession();
      this.terminal?.focus();
      return;
    }
    if (!this.hasReceivedOutput) {
      this.pendingInitialCommand = cleaned;
      this.awaitingPromptForPendingCmd = true;
      this.terminal?.focus();
      return;
    }
    this.pty.write(`${cleaned}\r`);
    this.terminal?.focus();
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass("oes-terminal-container");

    this.cwdPath = getVaultBasePath(this);
    const detected = detectInstalledClis();

    const toolbar = container.createDiv({ cls: "oes-terminal-toolbar" });
    const leftGroup = toolbar.createDiv({ cls: "oes-terminal-toolbar-group" });

    const statusBadge = leftGroup.createDiv({
      cls: "oes-terminal-status",
      attr: { title: this.cwdPath || "ホームディレクトリ" },
    });
    const termIcon = statusBadge.createSpan({ cls: "oes-terminal-status-icon" });
    setIcon(termIcon, "terminal");
    this.statusEl = statusBadge.createSpan({
      cls: "oes-terminal-status-text",
      text: "起動準備中...",
    });

    const claudeBtn = leftGroup.createEl("button", {
      cls: "oes-terminal-btn is-primary",
      attr: {
        type: "button",
        title: detected.claude.available
          ? `Claude Code (${detected.claude.path}) を起動`
          : "ターミナルで claude コマンドを実行",
      },
    });
    const claudeIcon = claudeBtn.createSpan({ cls: "oes-terminal-btn-icon" });
    setIcon(claudeIcon, "sparkles");
    claudeBtn.createSpan({ text: "Claude" });
    claudeBtn.addEventListener("click", () => {
      this.runCommand("claude");
    });

    const codexBtn = leftGroup.createEl("button", {
      cls: "oes-terminal-btn",
      attr: {
        type: "button",
        title: detected.codex.available
          ? `Codex CLI (${detected.codex.path}) を起動`
          : "ターミナルで codex コマンドを実行",
      },
    });
    codexBtn.createSpan({ text: "Codex" });
    codexBtn.addEventListener("click", () => {
      this.runCommand("codex");
    });

    const rightGroup = toolbar.createDiv({ cls: "oes-terminal-toolbar-group" });

    const clearBtn = rightGroup.createEl("button", {
      cls: "oes-terminal-icon-btn",
      attr: {
        type: "button",
        "aria-label": "画面をクリア (Cmd+K)",
        title: "画面をクリア (Cmd+K)",
      },
    });
    setIcon(clearBtn, "trash-2");
    clearBtn.addEventListener("click", () => {
      this.terminal?.clear();
      this.terminal?.focus();
    });

    const restartBtn = rightGroup.createEl("button", {
      cls: "oes-terminal-icon-btn",
      attr: {
        type: "button",
        "aria-label": "シェルを再起動",
        title: "シェルを再起動",
      },
    });
    setIcon(restartBtn, "rotate-cw");
    restartBtn.addEventListener("click", () => {
      this.restartTerminal();
    });

    this.hostEl = container.createDiv({ cls: "oes-terminal-host" });
    this.hostEl.addEventListener("mousedown", () => {
      window.setTimeout(() => this.terminal?.focus(), 0);
    });

    this.initTerminalInstance();
    this.startPtySession();

    this.registerEvent(
      this.app.workspace.on("css-change", () => {
        if (this.terminal) {
          this.terminal.options.theme = buildTerminalTheme();
        }
      })
    );
  }

  private initTerminalInstance(): void {
    if (!this.hostEl) {
      return;
    }

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontSize: 13,
      lineHeight: 1.28,
      fontFamily:
        'var(--font-monospace, "SF Mono", Menlo, Monaco, "Hiragino Kaku Gothic ProN", monospace)',
      scrollback: 5000,
      macOptionIsMeta: true,
      allowProposedApi: false,
      theme: buildTerminalTheme(),
      linkHandler: {
        activate: (_event, uri) => {
          if (isAllowedExternalUrl(uri)) {
            window.open(uri, "_blank", "noopener,noreferrer");
          }
        },
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(this.hostEl);

    try {
      fitAddon.fit();
    } catch {
      // レイアウト確定前は ResizeObserver で後から再フィットされる
    }

    this.registerTerminalHandlers(term);

    this.terminal = term;
    this.fitAddon = fitAddon;

    this.resizeObserver = new ResizeObserver(() => {
      this.scheduleFit();
    });
    this.resizeObserver.observe(this.hostEl);
    this.scheduleFit();
  }

  private registerTerminalHandlers(term: Terminal): void {
    // Kitty Keyboard Protocol の問い合わせ・スタック操作・XTVERSION を処理
    term.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
      this.pty?.write(this.kitty.buildQueryResponse());
      return true;
    });
    term.parser.registerCsiHandler({ prefix: ">", final: "u" }, (params) => {
      const flags = typeof params[0] === "number" ? params[0] : 0;
      this.kitty.pushFlags(flags);
      return true;
    });
    term.parser.registerCsiHandler({ prefix: "<", final: "u" }, (params) => {
      const count = typeof params[0] === "number" ? params[0] : 1;
      this.kitty.popFlags(count);
      return true;
    });
    term.parser.registerCsiHandler({ prefix: "=", final: "u" }, (params) => {
      const flags = typeof params[0] === "number" ? params[0] : 0;
      const mode = typeof params[1] === "number" ? params[1] : 1;
      this.kitty.setFlags(flags, mode);
      return true;
    });
    term.parser.registerCsiHandler({ prefix: ">", final: "q" }, () => {
      this.pty?.write("\x1bP>|obsidian-enhanced-terminal(1.0)\x1b\\");
      return true;
    });

    term.onData((data) => {
      if (this.processExited && (data === "\r" || data === "\n")) {
        this.restartTerminal();
        return;
      }
      this.pty?.write(data);
    });

    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      const isMac = navigator.platform.toLowerCase().includes("mac");

      // プロセス終了後に Enter を押したら即座に再起動
      if (this.processExited && ev.type === "keydown" && ev.key === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        this.restartTerminal();
        return false;
      }

      // クリップボード / クリアショートカット (macOS: Cmd+C/V/K, Win/Linux: Ctrl+Shift+C/V)
      if (ev.type === "keydown") {
        const keyLower = ev.key.toLowerCase();
        const isCopy =
          (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && keyLower === "c") ||
          (!isMac && ev.ctrlKey && ev.shiftKey && !ev.metaKey && keyLower === "c");
        if (isCopy && term.hasSelection()) {
          const selected = term.getSelection();
          if (selected) {
            void navigator.clipboard?.writeText(selected).catch(() => undefined);
          }
          ev.preventDefault();
          ev.stopPropagation();
          return false;
        }

        const isPaste =
          (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && keyLower === "v") ||
          (!isMac && ev.ctrlKey && ev.shiftKey && !ev.metaKey && keyLower === "v");
        if (isPaste) {
          ev.preventDefault();
          ev.stopPropagation();
          void navigator.clipboard
            ?.readText()
            .then((text) => {
              if (text) {
                term.paste(text);
              }
            })
            .catch(() => {
              new Notice("クリップボードの読み取りに失敗しました。", 2000);
            });
          return false;
        }

        if (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && keyLower === "k") {
          term.clear();
          ev.preventDefault();
          ev.stopPropagation();
          return false;
        }
      }

      // keydown で Kitty 側が処理した直後の keypress 重複送出を止める
      if (ev.type === "keypress") {
        if (
          this.interceptedKeydownCode !== null &&
          ev.code === this.interceptedKeydownCode
        ) {
          this.interceptedKeydownCode = null;
          ev.preventDefault();
          ev.stopPropagation();
          return false;
        }
        return true;
      }

      if (ev.type === "keyup" && ev.code === this.interceptedKeydownCode) {
        this.interceptedKeydownCode = null;
      }

      if (ev.type === "keydown" || ev.type === "keyup") {
        const kittySeq = this.kitty.encodeKeyEvent({
          type: ev.type,
          key: ev.key,
          code: ev.code,
          shiftKey: ev.shiftKey,
          ctrlKey: ev.ctrlKey,
          altKey: ev.altKey,
          metaKey: ev.metaKey,
          repeat: ev.repeat,
          isComposing: ev.isComposing,
          keyCode: ev.keyCode,
        });
        if (kittySeq !== null) {
          this.pty?.write(kittySeq);
          if (ev.type === "keydown") {
            this.interceptedKeydownCode = ev.code;
          }
          ev.preventDefault();
          ev.stopPropagation();
          return false;
        }
      }

      // Obsidian 本体のホットキーに Esc / Tab / Ctrl 系を奪われないようにする
      // (macOS Cmd+... は Obsidian 側のコマンドパレット等にそのまま渡す)
      if (!ev.metaKey) {
        ev.stopPropagation();
      }
      return true;
    });
  }

  private scheduleFit(): void {
    if (this.resizeTimer !== null) {
      window.clearTimeout(this.resizeTimer);
    }
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = null;
      if (!this.fitAddon || !this.terminal || !this.hostEl) {
        return;
      }
      if (this.hostEl.clientWidth < 40 || this.hostEl.clientHeight < 40) {
        return;
      }
      try {
        this.fitAddon.fit();
        this.pty?.resize(this.terminal.cols, this.terminal.rows);
      } catch {
        // ignore resize errors when detached
      }
    }, 45);
  }

  private setStatusText(text: string): void {
    if (this.statusEl) {
      this.statusEl.setText(text);
    }
  }

  private startPtySession(): void {
    this.pty?.kill();
    this.pty = null;
    this.kitty.reset();
    this.processExited = false;
    this.hasReceivedOutput = false;

    const avail = checkPtyAvailability();
    if (!avail.supported) {
      this.setStatusText("利用不可");
      this.terminal?.writeln(
        `\r\n[Terminal Error] ${avail.reason ?? "起動できません。"}\r\n`
      );
      return;
    }

    const shellPath = resolveDefaultShell();
    const shellName = shellPath.split("/").pop() || "shell";
    const cols = this.terminal?.cols ?? 100;
    const rows = this.terminal?.rows ?? 30;
    const pendingCmd = this.pendingInitialCommand;
    this.pendingInitialCommand = null;
    this.awaitingPromptForPendingCmd = Boolean(pendingCmd);

    const session = new PtySession({
      onData: (chunk) => {
        this.hasReceivedOutput = true;
        this.terminal?.write(chunk);
        const queued = this.pendingInitialCommand;
        if (this.awaitingPromptForPendingCmd && queued) {
          this.awaitingPromptForPendingCmd = false;
          this.pendingInitialCommand = null;
          window.setTimeout(() => {
            if (this.pty === session && session.isAlive()) {
              session.write(`${queued}\r`);
            }
          }, 120);
        }
      },
      onExit: (code) => {
        if (this.pty !== session) {
          return;
        }
        this.processExited = true;
        this.kitty.reset();
        this.setStatusText(`終了 (${code ?? 0})`);
        this.terminal?.writeln(
          `\r\n[プロセス終了: code ${code ?? 0}] Enter または再起動ボタンでシェルを再開できます。`
        );
      },
      onError: (err) => {
        if (this.pty !== session) {
          return;
        }
        this.processExited = true;
        this.setStatusText("起動エラー");
        this.terminal?.writeln(`\r\n[PTY Error] ${err.message}`);
      },
    });

    this.pty = session;
    try {
      const started = session.start({
        command: shellPath,
        cwd: this.cwdPath,
        cols,
        rows,
      });
      const dirLabel =
        started.cwd.split("/").filter(Boolean).pop() || started.cwd;
      this.setStatusText(`${shellName} (${dirLabel})`);
    } catch (err) {
      this.processExited = true;
      this.setStatusText("起動失敗");
      const msg = err instanceof Error ? err.message : String(err);
      this.terminal?.writeln(`\r\n[起動失敗] ${msg}`);
    }
  }

  private restartTerminal(): void {
    this.terminal?.reset();
    this.startPtySession();
    this.terminal?.focus();
  }

  async onClose(): Promise<void> {
    if (this.resizeTimer !== null) {
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.pty?.kill();
    this.pty = null;
    this.kitty.reset();
    this.terminal?.dispose();
    this.terminal = null;
    this.fitAddon = null;
    this.hostEl = null;
    this.statusEl = null;
  }
}
