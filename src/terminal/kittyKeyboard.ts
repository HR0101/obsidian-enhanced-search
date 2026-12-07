export interface KittyKeyInput {
  type: "keydown" | "keyup";
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export const KITTY_FLAG_DISAMBIGUATE = 1;
export const KITTY_FLAG_REPORT_EVENTS = 2;
export const KITTY_FLAG_REPORT_ALTERNATE = 4;
export const KITTY_FLAG_REPORT_ALL_KEYS = 8;
export const KITTY_FLAG_REPORT_TEXT = 16;

const MAX_KITTY_STACK_DEPTH = 64;

const MODIFIER_ONLY_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "AltGraph",
  "OS",
  "Super",
  "Hyper",
  "Fn",
  "FnLock",
  "Symbol",
  "Process",
]);

const DIRECTIONAL_FINAL: Record<string, string> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
};

const TILDE_CODE: Record<string, number> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
};

function formatKittyCsiU(
  keyCode: number,
  mod: number,
  eventType: number | null,
  shiftedKeyCode?: number
): string {
  const keyPart =
    shiftedKeyCode !== undefined ? `${keyCode}:${shiftedKeyCode}` : `${keyCode}`;

  if (mod === 1 && eventType === null) {
    return `\x1b[${keyPart}u`;
  }
  if (eventType === null) {
    return `\x1b[${keyPart};${mod}u`;
  }
  return `\x1b[${keyPart};${mod}:${eventType}u`;
}

function resolveAsciiKeyCode(ev: KittyKeyInput): number | null {
  if (ev.code === "Space" || ev.key === " ") {
    return 32;
  }
  if (/^Key[A-Z]$/.test(ev.code)) {
    const lower = ev.code.slice(3).toLowerCase();
    return lower.charCodeAt(0);
  }
  if (/^Digit[0-9]$/.test(ev.code)) {
    return ev.code.charCodeAt(5);
  }
  if (ev.key.length === 1) {
    const code = ev.key.charCodeAt(0);
    if (code >= 32 && code <= 126) {
      return ev.key >= "A" && ev.key <= "Z" ? ev.key.toLowerCase().charCodeAt(0) : code;
    }
  }
  return null;
}

/**
 * Kitty Keyboard Protocol のモードスタック管理と DOM キーイベント -> CSI u 変換器。
 * Shift+Enter 改行や /voice 等の押下/解放イベント検知を `@xterm/xterm` 上で補完する。
 */
export class KittyKeyboardController {
  private readonly stack: number[] = [];

  getFlags(): number {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1]! : 0;
  }

  pushFlags(flags: number): void {
    const safe = Number.isFinite(flags) ? Math.max(0, Math.floor(flags)) : 0;
    if (this.stack.length >= MAX_KITTY_STACK_DEPTH) {
      this.stack.shift();
    }
    this.stack.push(safe);
  }

  popFlags(count = 1): void {
    const n = Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1;
    for (let i = 0; i < n && this.stack.length > 0; i++) {
      this.stack.pop();
    }
  }

  setFlags(flags: number, mode = 1): void {
    const safe = Number.isFinite(flags) ? Math.max(0, Math.floor(flags)) : 0;
    const current = this.getFlags();
    let next = safe;
    if (mode === 2) {
      next = current | safe;
    } else if (mode === 3) {
      next = current & ~safe;
    }
    if (this.stack.length === 0) {
      this.stack.push(next);
    } else {
      this.stack[this.stack.length - 1] = next;
    }
  }

  reset(): void {
    this.stack.length = 0;
  }

  buildQueryResponse(): string {
    return `\x1b[?${this.getFlags()}u`;
  }

  encodeKeyEvent(ev: KittyKeyInput): string | null {
    const flags = this.getFlags();
    if (flags === 0) {
      return null;
    }
    if (ev.isComposing || ev.keyCode === 229 || ev.key === "Process") {
      return null;
    }
    // macOS Cmd+... は Obsidian / システムショートカットへ委ねる
    if (ev.metaKey) {
      return null;
    }
    if (MODIFIER_ONLY_KEYS.has(ev.key)) {
      return null;
    }

    const reportEvents = (flags & KITTY_FLAG_REPORT_EVENTS) !== 0;
    const reportAllKeys = (flags & KITTY_FLAG_REPORT_ALL_KEYS) !== 0;
    const disambiguate = (flags & KITTY_FLAG_DISAMBIGUATE) !== 0;
    const reportAlternate = (flags & KITTY_FLAG_REPORT_ALTERNATE) !== 0;

    if (ev.type === "keyup" && !reportEvents) {
      return null;
    }

    const modMask =
      (ev.shiftKey ? 1 : 0) | (ev.altKey ? 2 : 0) | (ev.ctrlKey ? 4 : 0);
    const mod = 1 + modMask;
    const eventType =
      reportEvents && (ev.type === "keyup" || ev.repeat)
        ? ev.type === "keyup"
          ? 3
          : 2
        : null;

    if (ev.key === "Escape") {
      if (disambiguate || reportAllKeys || eventType !== null) {
        return formatKittyCsiU(27, mod, eventType);
      }
      return null;
    }

    if (ev.key === "Enter" || ev.key === "Tab" || ev.key === "Backspace") {
      const code = ev.key === "Enter" ? 13 : ev.key === "Tab" ? 9 : 127;
      if (mod > 1 || reportAllKeys || eventType !== null) {
        return formatKittyCsiU(code, mod, eventType);
      }
      return null;
    }

    const dirFinal = DIRECTIONAL_FINAL[ev.key];
    if (dirFinal) {
      if (mod > 1 || eventType !== null || reportAllKeys) {
        if (eventType !== null) {
          return `\x1b[1;${mod}:${eventType}${dirFinal}`;
        }
        return mod > 1 ? `\x1b[1;${mod}${dirFinal}` : `\x1b[${dirFinal}`;
      }
      return null;
    }

    const tilde = TILDE_CODE[ev.key];
    if (tilde !== undefined) {
      if (mod > 1 || eventType !== null || reportAllKeys) {
        if (eventType !== null) {
          return `\x1b[${tilde};${mod}:${eventType}~`;
        }
        return mod > 1 ? `\x1b[${tilde};${mod}~` : `\x1b[${tilde}~`;
      }
      return null;
    }

    const ascii = resolveAsciiKeyCode(ev);
    if (ascii === null) {
      return null;
    }

    const isSpace = ascii === 32;
    const hasCtrlOrAlt = ev.ctrlKey || ev.altKey;
    const shouldReportSpaceEvent = isSpace && reportEvents && eventType !== null;

    if (hasCtrlOrAlt && (disambiguate || reportAllKeys)) {
      return formatKittyCsiU(ascii, mod, eventType);
    }

    if (reportAllKeys || shouldReportSpaceEvent) {
      const shifted =
        reportAlternate &&
        ev.shiftKey &&
        ev.key.length === 1 &&
        ev.key.charCodeAt(0) !== ascii
          ? ev.key.charCodeAt(0)
          : undefined;
      return formatKittyCsiU(ascii, mod, eventType, shifted);
    }

    if (isSpace && ev.shiftKey && disambiguate) {
      return formatKittyCsiU(32, mod, eventType);
    }

    return null;
  }
}
