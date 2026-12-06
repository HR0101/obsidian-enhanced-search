export type VoiceInputState = "idle" | "arming" | "recording" | "processing";
export type VoiceRecordingSource = "space" | "manual";

export interface SpaceKeyEventLike {
  key: string;
  code?: string;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export interface KeyHandleResult {
  handled: boolean;
  preventDefault: boolean;
}

export interface SpaceLongPressCallbacks {
  getLongPressMs: () => number;
  onArmStart?: () => void;
  onArmCancel?: () => void;
  onInsertSpace: () => void;
  onStartRecording: (source: VoiceRecordingSource) => void;
  onStopRecording: () => void;
  onCancelRecording: () => void;
  onCancelProcessing: () => void;
}

export interface TimerAdapter {
  setTimeout: (fn: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
}

const defaultTimerAdapter: TimerAdapter = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
  clearTimeout: (id) => {
    globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  },
};

function isSpaceKey(evt: SpaceKeyEventLike): boolean {
  return (
    evt.code === "Space" ||
    evt.key === " " ||
    evt.key === "\u3000" ||
    evt.key === "Spacebar"
  );
}

function hasAnyModifier(evt: SpaceKeyEventLike): boolean {
  return Boolean(evt.ctrlKey || evt.metaKey || evt.altKey || evt.shiftKey);
}

/**
 * 検索欄でのスペースキー長押しによる Push-to-Talk 音声入力と、
 * 短押しスペース入力・高速タイピング・IME変換・マイクボタン手動トグルを安全に調停する状態機械。
 */
export class SpaceLongPressController {
  private readonly callbacks: SpaceLongPressCallbacks;
  private readonly timers: TimerAdapter;

  private state: VoiceInputState = "idle";
  private recordingSource: VoiceRecordingSource | null = null;
  private armTimerId: number | null = null;

  constructor(callbacks: SpaceLongPressCallbacks, timers?: TimerAdapter) {
    this.callbacks = callbacks;
    this.timers = timers ?? defaultTimerAdapter;
  }

  getState(): VoiceInputState {
    return this.state;
  }

  getRecordingSource(): VoiceRecordingSource | null {
    return this.recordingSource;
  }

  handleKeyDown(evt: SpaceKeyEventLike): KeyHandleResult {
    // 実際にIME変換中（compositionstart〜compositionendの間）は一切横取りしない
    if (evt.isComposing) {
      return { handled: false, preventDefault: false };
    }

    if (evt.key === "Escape") {
      if (this.state === "arming") {
        this.clearArmTimer();
        this.state = "idle";
        this.callbacks.onArmCancel?.();
        return { handled: true, preventDefault: true };
      }
      if (this.state === "recording") {
        this.state = "idle";
        this.recordingSource = null;
        this.callbacks.onCancelRecording();
        return { handled: true, preventDefault: true };
      }
      if (this.state === "processing") {
        this.state = "idle";
        this.recordingSource = null;
        this.callbacks.onCancelProcessing();
        return { handled: true, preventDefault: true };
      }
      return { handled: false, preventDefault: false };
    }

    // macOS日本語IMEオン・未変換状態では keyCode=229 / key="Process" でも code="Space" が届くため
    // isComposing が false の間はスペース長押しとして認識する
    if (isSpaceKey(evt) && !hasAnyModifier(evt)) {
      if (this.state === "idle") {
        // 外部から押しっぱなしでフォーカスインした repeat イベントでは録音を始めない
        if (evt.repeat) {
          return { handled: false, preventDefault: false };
        }
        this.state = "arming";
        this.recordingSource = null;
        this.callbacks.onArmStart?.();
        const threshold = Math.max(150, this.callbacks.getLongPressMs());
        this.armTimerId = this.timers.setTimeout(() => {
          this.armTimerId = null;
          if (this.state !== "arming") {
            return;
          }
          this.state = "recording";
          this.recordingSource = "space";
          this.callbacks.onStartRecording("space");
        }, threshold);
        return { handled: true, preventDefault: true };
      }

      if (this.state === "arming" || this.state === "recording") {
        return { handled: true, preventDefault: true };
      }

      return { handled: false, preventDefault: false };
    }

    // スペース以外のキー押下（日本語IMEでの文字入力開始 keyCode=229 を含む）
    // スペース短押し直後に次の文字を素早く打った場合（foo + Space + b -> "foo b"）
    // 保留中のスペースを先に出力してから後続キーを通常処理へ通す
    if (this.state === "arming") {
      this.clearArmTimer();
      this.state = "idle";
      this.callbacks.onInsertSpace();
      return { handled: false, preventDefault: false };
    }

    // 録音中の誤打鍵で検索欄を汚さない
    if (this.state === "recording") {
      return { handled: true, preventDefault: true };
    }

    return { handled: false, preventDefault: false };
  }

  handleKeyUp(evt: SpaceKeyEventLike): KeyHandleResult {
    if (!isSpaceKey(evt)) {
      return { handled: false, preventDefault: false };
    }

    if (this.state === "arming") {
      this.clearArmTimer();
      this.state = "idle";
      this.callbacks.onInsertSpace();
      return { handled: true, preventDefault: true };
    }

    if (this.state === "recording" && this.recordingSource === "space") {
      this.state = "processing";
      this.recordingSource = null;
      this.callbacks.onStopRecording();
      return { handled: true, preventDefault: true };
    }

    return { handled: false, preventDefault: false };
  }

  handleCompositionStart(): void {
    if (this.state === "arming") {
      this.clearArmTimer();
      this.state = "idle";
      this.callbacks.onInsertSpace();
    }
  }

  handleBlur(): void {
    if (this.state === "arming") {
      this.clearArmTimer();
      this.state = "idle";
      this.callbacks.onArmCancel?.();
      return;
    }
    // Push-to-Talk 中にウィンドウ切替等でフォーカスを失ったら録音しっぱなしを防ぐ
    if (this.state === "recording" && this.recordingSource === "space") {
      this.state = "idle";
      this.recordingSource = null;
      this.callbacks.onCancelRecording();
    }
  }

  toggleManualRecording(): void {
    if (this.state === "idle") {
      this.state = "recording";
      this.recordingSource = "manual";
      this.callbacks.onStartRecording("manual");
      return;
    }
    if (this.state === "arming") {
      this.clearArmTimer();
      this.state = "recording";
      this.recordingSource = "manual";
      this.callbacks.onStartRecording("manual");
      return;
    }
    if (this.state === "recording") {
      this.state = "processing";
      this.recordingSource = null;
      this.callbacks.onStopRecording();
      return;
    }
    if (this.state === "processing") {
      this.state = "idle";
      this.recordingSource = null;
      this.callbacks.onCancelProcessing();
    }
  }

  /** 録音開始の失敗（権限拒否等）や解析完了後に待機状態へ戻す */
  resetToIdle(): void {
    this.clearArmTimer();
    this.state = "idle";
    this.recordingSource = null;
  }

  dispose(): void {
    this.clearArmTimer();
    const prev = this.state;
    this.state = "idle";
    this.recordingSource = null;
    if (prev === "recording") {
      this.callbacks.onCancelRecording();
    } else if (prev === "processing") {
      this.callbacks.onCancelProcessing();
    }
  }

  private clearArmTimer(): void {
    if (this.armTimerId !== null) {
      this.timers.clearTimeout(this.armTimerId);
      this.armTimerId = null;
    }
  }
}
