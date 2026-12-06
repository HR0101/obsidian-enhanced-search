export type VoiceErrorCode =
  | "not-supported"
  | "permission-denied"
  | "no-microphone"
  | "too-short"
  | "no-audio"
  | "cancelled"
  | "config-missing"
  | "api-error"
  | "network-error";

export class VoiceError extends Error {
  readonly code: VoiceErrorCode;
  readonly needsSettings: boolean;
  readonly httpStatus?: number;

  constructor(
    code: VoiceErrorCode,
    message: string,
    needsSettings = false,
    httpStatus?: number
  ) {
    super(message);
    this.name = "VoiceError";
    this.code = code;
    this.needsSettings = needsSettings;
    this.httpStatus = httpStatus;
  }
}

export interface RecordedAudio {
  data: Uint8Array;
  /** パラメータなしの純粋な MIME タイプ (例: audio/webm, audio/mp4, audio/ogg) */
  mimeType: string;
  filename: string;
  durationMs: number;
}

const MIN_RECORDING_DURATION_MS = 150;
const MAX_RECORDING_DURATION_MS = 60_000;

interface MimeCandidate {
  recorderType: string;
  baseMimeType: string;
  ext: string;
}

const MIME_CANDIDATES: readonly MimeCandidate[] = [
  { recorderType: "audio/webm;codecs=opus", baseMimeType: "audio/webm", ext: "webm" },
  { recorderType: "audio/webm", baseMimeType: "audio/webm", ext: "webm" },
  { recorderType: "audio/mp4", baseMimeType: "audio/mp4", ext: "m4a" },
  { recorderType: "audio/ogg;codecs=opus", baseMimeType: "audio/ogg", ext: "ogg" },
  { recorderType: "audio/ogg", baseMimeType: "audio/ogg", ext: "ogg" },
];

function pickBestMimeCandidate(): MimeCandidate {
  if (typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function") {
    for (const candidate of MIME_CANDIDATES) {
      try {
        if (MediaRecorder.isTypeSupported(candidate.recorderType)) {
          return candidate;
        }
      } catch {
        // 一部環境で isTypeSupported が例外を投げるケースを無視
      }
    }
  }
  return { recorderType: "", baseMimeType: "audio/webm", ext: "webm" };
}

function normalizeBaseMime(mimeType: string, fallback: string): { mimeType: string; ext: string } {
  const base = (mimeType.split(";")[0] ?? "").trim().toLowerCase() || fallback;
  if (base.includes("mp4") || base.includes("m4a")) {
    return { mimeType: "audio/mp4", ext: "m4a" };
  }
  if (base.includes("ogg")) {
    return { mimeType: "audio/ogg", ext: "ogg" };
  }
  if (base.includes("wav")) {
    return { mimeType: "audio/wav", ext: "wav" };
  }
  if (base.includes("mpeg") || base.includes("mp3")) {
    return { mimeType: "audio/mpeg", ext: "mp3" };
  }
  return { mimeType: "audio/webm", ext: "webm" };
}

/**
 * getUserMedia + MediaRecorder を用いたクロスプラットフォーム録音器。
 * 起動中の早期停止・キャンセル競合を安全に処理し、終了時に必ずマイクストリームを解放する。
 */
export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private selectedCandidate: MimeCandidate | null = null;

  private isStarting = false;
  private stopRequestedDuringStart = false;
  private cancelled = false;
  private stopPromise: Promise<RecordedAudio> | null = null;
  private maxDurationTimer: number | null = null;

  private audioContext: AudioContext | null = null;
  private levelRafId: number | null = null;
  private onAutoStop: (() => void) | null = null;

  async start(options?: {
    onLevel?: (level: number) => void;
    onMaxDurationReached?: () => void;
  }): Promise<void> {
    this.cleanupResources();
    this.chunks = [];
    this.cancelled = false;
    this.stopRequestedDuringStart = false;
    this.stopPromise = null;
    this.onAutoStop = options?.onMaxDurationReached ?? null;

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      throw new VoiceError(
        "not-supported",
        "この環境ではマイク録音 (MediaRecorder) が利用できません。"
      );
    }

    this.isStarting = true;
    let acquiredStream: MediaStream;
    try {
      acquiredStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      this.isStarting = false;
      const name = (error as { name?: string } | null)?.name ?? "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        throw new VoiceError(
          "permission-denied",
          "マイクへのアクセスが拒否されました。OS・Obsidianのマイク権限を確認してください。"
        );
      }
      if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        throw new VoiceError(
          "no-microphone",
          "利用可能なマイクが見つかりませんでした。"
        );
      }
      throw new VoiceError(
        "not-supported",
        `マイクの起動に失敗しました: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    this.isStarting = false;

    // 権限ダイアログ待機中や起動直後にキャンセル／停止された場合は即座にマイクを解放
    if (this.cancelled) {
      this.stopStreamTracks(acquiredStream);
      throw new VoiceError("cancelled", "音声入力をキャンセルしました。");
    }

    if (this.stopRequestedDuringStart) {
      this.stopStreamTracks(acquiredStream);
      throw new VoiceError(
        "too-short",
        "録音時間が短すぎます。スペースキーを押したまま話してください。"
      );
    }

    this.stream = acquiredStream;
    this.selectedCandidate = pickBestMimeCandidate();

    try {
      this.recorder = this.selectedCandidate.recorderType
        ? new MediaRecorder(acquiredStream, {
            mimeType: this.selectedCandidate.recorderType,
          })
        : new MediaRecorder(acquiredStream);
    } catch {
      this.recorder = new MediaRecorder(acquiredStream);
    }

    this.recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    this.startedAt = Date.now();
    this.recorder.start(200);

    if (options?.onLevel) {
      this.startLevelMeter(acquiredStream, options.onLevel);
    }

    this.maxDurationTimer = window.setTimeout(() => {
      this.maxDurationTimer = null;
      this.onAutoStop?.();
    }, MAX_RECORDING_DURATION_MS);
  }

  async stop(): Promise<RecordedAudio> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    if (this.isStarting) {
      this.stopRequestedDuringStart = true;
      throw new VoiceError(
        "too-short",
        "録音時間が短すぎます。スペースキーを押したまま話してください。"
      );
    }

    const recorder = this.recorder;
    if (!recorder || recorder.state === "inactive") {
      this.cleanupResources();
      throw new VoiceError("no-audio", "録音データがありません。");
    }

    const durationMs = Math.max(0, Date.now() - this.startedAt);

    this.stopPromise = new Promise<RecordedAudio>((resolve, reject) => {
      recorder.onerror = () => {
        this.cleanupResources();
        reject(new VoiceError("no-audio", "録音処理中にエラーが発生しました。"));
      };

      recorder.onstop = async () => {
        try {
          if (this.cancelled) {
            this.cleanupResources();
            reject(new VoiceError("cancelled", "音声入力をキャンセルしました。"));
            return;
          }

          const rawMime =
            recorder.mimeType ||
            this.selectedCandidate?.baseMimeType ||
            "audio/webm";
          const { mimeType, ext } = normalizeBaseMime(
            rawMime,
            this.selectedCandidate?.baseMimeType ?? "audio/webm"
          );

          const blob = new Blob(this.chunks, { type: mimeType });
          const buffer = await blob.arrayBuffer();
          const data = new Uint8Array(buffer);
          this.cleanupResources();

          if (durationMs < MIN_RECORDING_DURATION_MS) {
            reject(
              new VoiceError(
                "too-short",
                "録音時間が短すぎます。スペースキーを押したまま話してください。"
              )
            );
            return;
          }

          if (data.byteLength === 0) {
            reject(
              new VoiceError(
                "no-audio",
                "音声データを取得できませんでした。マイク入力を確認してください。"
              )
            );
            return;
          }

          resolve({
            data,
            mimeType,
            filename: `voice-search.${ext}`,
            durationMs,
          });
        } catch (err) {
          this.cleanupResources();
          reject(
            err instanceof VoiceError
              ? err
              : new VoiceError("no-audio", "録音データの変換に失敗しました。")
          );
        }
      };

      try {
        recorder.stop();
      } catch {
        this.cleanupResources();
        reject(new VoiceError("no-audio", "録音の停止に失敗しました。"));
      }
    });

    return this.stopPromise;
  }

  cancel(): void {
    this.cancelled = true;
    const recorder = this.recorder;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.onstop = null;
        recorder.onerror = null;
        recorder.stop();
      } catch {
        // ignore stop errors on cancel
      }
    }
    this.cleanupResources();
  }

  private startLevelMeter(
    stream: MediaStream,
    onLevel: (level: number) => void
  ): void {
    try {
      const AudioCtx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) {
        return;
      }
      const ctx = new AudioCtx();
      this.audioContext = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const samples = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!this.audioContext || this.cancelled) {
          return;
        }
        analyser.getByteTimeDomainData(samples);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
          const centered = (samples[i]! - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / samples.length);
        onLevel(Math.min(1, rms * 3.5));
        this.levelRafId = window.requestAnimationFrame(tick);
      };
      this.levelRafId = window.requestAnimationFrame(tick);
    } catch {
      // 音量メーターが初期化できなくても録音本体には影響させない
    }
  }

  private stopStreamTracks(stream: MediaStream | null): void {
    if (!stream) {
      return;
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
  }

  private cleanupResources(): void {
    if (this.maxDurationTimer !== null) {
      window.clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.levelRafId !== null) {
      window.cancelAnimationFrame(this.levelRafId);
      this.levelRafId = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    this.stopStreamTracks(this.stream);
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
    this.onAutoStop = null;
  }
}
