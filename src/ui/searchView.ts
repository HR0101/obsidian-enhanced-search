import {
  ItemView,
  Keymap,
  MarkdownView,
  Notice,
  TFile,
  WorkspaceLeaf,
  finishRenderMath,
  loadMathJax,
  renderMath,
  requestUrl,
  setIcon,
} from "obsidian";
import {
  askDirectQuestionWithGemini,
  askFollowUpQuestionWithGemini,
  searchAndAnswerWithGemini,
  validateAiSettings,
  type AiContextPassage,
  type AiQaTurn,
} from "../ai/geminiAssistant";
import { extractKeywordsFromSpeech } from "../core/keywordExtractor";
import { findMathSpans, splitSnippetWithMath } from "../core/mathSegments";
import { normalizeText } from "../core/normalizer";
import { parseQuery } from "../core/queryParser";
import { searchDocuments } from "../core/searchEngine";
import {
  SpaceLongPressController,
  type VoiceRecordingSource,
} from "../core/spaceLongPress";
import type {
  FileSearchGroup,
  ParagraphMatch,
  PathFilterOptions,
  SearchMode,
  SearchResponse,
  SearchScope,
  SearchSortMode,
  TextRange,
} from "../core/types";
import type { ParagraphIndex } from "../vault/paragraphIndex";
import { VoiceError, VoiceRecorder } from "../voice/audioRecorder";
import {
  transcribeAudio,
  validateVoiceSettings,
  type HttpRequestFn,
} from "../voice/speechTranscriber";
import {
  getAiBackendBadgeLabel,
  type VoiceSearchSettings,
} from "../voice/voiceConfig";

export const VIEW_TYPE_ENHANCED_SEARCH = "enhanced-paragraph-search-view";

const SEARCH_DEBOUNCE_MS = 300;
const LOADING_INDICATOR_DELAY_MS = 150;
const MAX_DISPLAY_RESULTS = 200;
const MAX_SNIPPET_LENGTH = 240;

export interface SearchHistoryStore {
  getHistory(): readonly string[];
  addHistory(query: string): Promise<void>;
  clearHistory(): Promise<void>;
}

export interface VoiceSearchBridge {
  getSettings(): VoiceSearchSettings;
  openSettings(): void;
  openTerminal?: (initialCommand?: string) => void;
}

interface RenderedMatchEntry {
  el: HTMLElement;
  match: ParagraphMatch;
  groupPath: string;
}

interface RenderedGroupEntry {
  filePath: string;
  groupEl: HTMLElement;
  headerBtn: HTMLButtonElement;
  chevronEl: HTMLElement;
  activeBadgeEl: HTMLElement;
}

interface ActiveVoiceContext {
  transcript: string;
  keywords: string[];
  relatedTerms?: string[];
}

interface ActiveAiSession {
  model: string;
  initialQuery: string;
  summaryAnswer: string;
  passages: AiContextPassage[];
  qaHistory: AiQaTurn[];
  isAsking: boolean;
  error: string | null;
  collapsed: boolean;
}

interface VoiceBannerError {
  message: string;
  needsSettings: boolean;
}

const obsidianHttpRequest: HttpRequestFn = async (params) => {
  const res = await requestUrl({
    url: params.url,
    method: params.method,
    contentType: params.contentType,
    headers: params.headers,
    body: params.body,
    throw: params.throw ?? false,
  });
  let parsedJson: unknown = undefined;
  try {
    parsedJson = res.json;
  } catch {
    parsedJson = undefined;
  }
  return {
    status: res.status,
    text: res.text,
    json: parsedJson,
  };
};

function formatUsedModelLabel(
  usedModel: string,
  configuredModel: string,
  allowFallbackTag = true
): string {
  return allowFallbackTag && usedModel !== configuredModel
    ? `${usedModel} (混雑時代替)`
    : usedModel;
}

function getParentFolder(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  if (idx <= 0) {
    return "";
  }
  return filePath.slice(0, idx + 1);
}

function getFolderPathWithoutSlash(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  if (idx <= 0) {
    return "";
  }
  return filePath.slice(0, idx);
}

/**
 * テキストノードと <span class="oes-highlight"> 要素のみを用いて安全にハイライト付きスニペットを構築する。
 * innerHTML は一切使用しない（XSS対策）。
 */
function renderHighlightedSnippet(
  container: HTMLElement,
  snippet: string,
  highlightRanges: readonly TextRange[]
): void {
  let cursor = 0;
  for (const range of highlightRanges) {
    if (range.start > cursor) {
      container.appendText(snippet.slice(cursor, range.start));
    }
    if (range.end > range.start) {
      container.createSpan({
        cls: "oes-highlight",
        text: snippet.slice(range.start, range.end),
      });
    }
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < snippet.length) {
    container.appendText(snippet.slice(cursor));
  }
}

/**
 * 通常テキスト（紫ハイライト付き）と LaTeX 数式（MathJax）を組み合わせて描画する。
 * 数式を 1 つ以上描画した場合は true を返す。
 */
function renderRichText(
  container: HTMLElement,
  text: string,
  highlightRanges: readonly TextRange[],
  canUseMathJax: boolean
): boolean {
  if (!canUseMathJax) {
    renderHighlightedSnippet(container, text, highlightRanges);
    return false;
  }

  const segments = splitSnippetWithMath(text, highlightRanges);
  let renderedMath = false;

  for (const seg of segments) {
    if (seg.kind === "text") {
      renderHighlightedSnippet(container, seg.text, seg.highlightRanges);
      continue;
    }

    try {
      const mathEl = renderMath(seg.source, seg.display);
      const cls = `${seg.display ? "oes-math-display" : "oes-math-inline"}${
        seg.hasHighlight ? " oes-math-highlight" : ""
      }`;
      const wrapper = seg.display
        ? container.createDiv({ cls })
        : container.createSpan({ cls });
      wrapper.appendChild(mathEl);
      renderedMath = true;
    } catch {
      const rawMath = seg.display ? `$$${seg.source}$$` : `$${seg.source}$`;
      if (seg.hasHighlight) {
        container.createSpan({ cls: "oes-highlight", text: rawMath });
      } else {
        container.appendText(rawMath);
      }
    }
  }

  return renderedMath;
}

export class EnhancedSearchView extends ItemView {
  private readonly paragraphIndex: ParagraphIndex<TFile>;
  private readonly historyStore: SearchHistoryStore;
  private readonly voiceBridge: VoiceSearchBridge;
  private readonly voiceRecorder = new VoiceRecorder();
  private readonly spaceController: SpaceLongPressController;

  private inputWrapperEl: HTMLElement | null = null;
  private inputEl: HTMLInputElement | null = null;
  private clearBtnEl: HTMLButtonElement | null = null;
  private aiSearchBtnEl: HTMLButtonElement | null = null;
  private voiceBtnEl: HTMLButtonElement | null = null;
  private termOpenBtnEl: HTMLButtonElement | null = null;
  private voiceBannerEl: HTMLElement | null = null;
  private voiceElapsedEl: HTMLElement | null = null;
  private voiceLevelFillEl: HTMLElement | null = null;
  private voiceContextEl: HTMLElement | null = null;
  private voiceAiThreadEl: HTMLElement | null = null;
  private voiceDirectBtnEl: HTMLButtonElement | null = null;
  private voiceQaInputEl: HTMLInputElement | null = null;
  private voiceQaSendBtnEl: HTMLButtonElement | null = null;
  private aiPanelHostEl: HTMLElement | null = null;
  private searchScopeButtons = new Map<SearchScope, HTMLButtonElement>();
  private searchModeButtons = new Map<SearchMode, HTMLButtonElement>();
  private sortBtnEl: HTMLButtonElement | null = null;
  private sortLabelEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private toggleAllBtnEl: HTMLButtonElement | null = null;
  private resultsEl: HTMLElement | null = null;

  private debounceTimer: number | null = null;
  private loadingTimer: number | null = null;
  private recordingElapsedTimer: number | null = null;
  private recordingStartedAt = 0;
  private currentSearchId = 0;
  private voiceSessionId = 0;
  private isComposing = false;
  private mathJaxReady = false;
  private mathJaxLoadPromise: Promise<void> | null = null;

  private searchScope: SearchScope = "vault";
  private searchMode: SearchMode = "exact";
  private sortBy: SearchSortMode = "relevance";
  private lastActiveFilePath: string | null = null;
  private readonly collapsedFiles = new Set<string>();

  private activeVoiceContext: ActiveVoiceContext | null = null;
  private activeAiSession: ActiveAiSession | null = null;
  private lastSearchResponse: SearchResponse | null = null;
  private processingLabel: string | null = null;
  private isAiSearching = false;
  private qaRequestId = 0;
  private aiAbortController: AbortController | null = null;
  private voiceErrorBanner: VoiceBannerError | null = null;
  private currentIncludeCount = 0;
  private preSpaceSnapshot: {
    value: string;
    start: number;
    end: number;
  } | null = null;
  private imeInsertedSpaceDuringArming = false;
  private awaitingMicPermission = false;

  private renderedEntries: RenderedMatchEntry[] = [];
  private renderedGroups: RenderedGroupEntry[] = [];
  private selectedVisibleIndex = -1;

  constructor(
    leaf: WorkspaceLeaf,
    paragraphIndex: ParagraphIndex<TFile>,
    historyStore: SearchHistoryStore,
    voiceBridge: VoiceSearchBridge
  ) {
    super(leaf);
    this.paragraphIndex = paragraphIndex;
    this.historyStore = historyStore;
    this.voiceBridge = voiceBridge;

    this.spaceController = new SpaceLongPressController({
      getLongPressMs: () => this.voiceBridge.getSettings().longPressMs,
      onArmStart: () => this.capturePreSpaceSnapshot(),
      onArmCancel: () => this.clearPreSpaceSnapshot(),
      onInsertSpace: () => this.insertSpaceAtCursor(),
      onStartRecording: (source) => {
        this.restorePreSpaceSnapshotIfNeeded();
        void this.beginVoiceRecording(source);
      },
      onStopRecording: () => {
        this.setInputReadOnly(false);
        void this.finishVoiceRecordingAndSearch();
      },
      onCancelRecording: () => {
        this.setInputReadOnly(false);
        this.cancelVoiceSession(true);
      },
      onCancelProcessing: () => {
        this.setInputReadOnly(false);
        this.cancelVoiceSession(true);
      },
    });
  }

  getViewType(): string {
    return VIEW_TYPE_ENHANCED_SEARCH;
  }

  getDisplayText(): string {
    return "Enhanced Search";
  }

  getIcon(): string {
    return "search";
  }

  focusInput(): void {
    this.inputEl?.focus();
    this.inputEl?.select();
  }

  setQueryAndSearch(query: string, mode?: SearchMode): void {
    if (!this.inputEl) {
      return;
    }
    if (mode) {
      this.searchMode = mode;
      this.updateControlStates();
    }
    this.activeVoiceContext = null;
    this.activeAiSession = null;
    this.qaRequestId++;
    this.renderVoiceContext();
    this.inputEl.value = query;
    this.updateClearButtonVisibility();
    this.clearTimers();
    this.inputEl.focus();
    this.inputEl.select();
    void this.executeSearch({ recordHistory: true });
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass("oes-container");

    this.lastActiveFilePath = this.app.workspace.getActiveFile()?.path ?? null;

    const headerEl = container.createDiv({ cls: "oes-header" });
    this.inputWrapperEl = headerEl.createDiv({ cls: "oes-input-wrapper" });

    const searchIconEl = this.inputWrapperEl.createSpan({
      cls: "oes-input-icon",
    });
    setIcon(searchIconEl, "search");

    this.inputEl = this.inputWrapperEl.createEl("input", {
      type: "text",
      cls: "oes-search-input",
      attr: {
        placeholder: "単語を入力 / スペース長押しで音声検索",
        "aria-label": "段落検索キーワード",
      },
    });

    const inputActions = this.inputWrapperEl.createDiv({
      cls: "oes-input-actions",
    });

    this.clearBtnEl = inputActions.createEl("button", {
      cls: "oes-clear-btn oes-is-hidden",
      attr: {
        type: "button",
        "aria-label": "検索をクリア",
        title: "クリア (Esc)",
      },
    });
    setIcon(this.clearBtnEl, "x");

    this.aiSearchBtnEl = inputActions.createEl("button", {
      cls: "oes-ai-btn",
      attr: {
        type: "button",
        "aria-label": "AI関連検索・質問 (Shift+Enter)",
        title: "入力文から AI (CLI / API) で関連文章を検索・質問 (Shift+Enter)",
      },
    });
    setIcon(this.aiSearchBtnEl, "sparkles");

    this.voiceBtnEl = inputActions.createEl("button", {
      cls: "oes-voice-btn",
      attr: {
        type: "button",
        "aria-label": "音声検索（クリックまたはスペース長押し）",
        title: "音声検索（スペースキー長押し / クリックで開始・停止）",
      },
    });
    setIcon(this.voiceBtnEl, "mic");

    this.termOpenBtnEl = inputActions.createEl("button", {
      cls: "oes-term-open-btn",
      attr: {
        type: "button",
        "aria-label": "内蔵ターミナルを開く",
        title: "Obsidian 内蔵ターミナルを開く (zsh / Claude Code CLI)",
      },
    });
    setIcon(this.termOpenBtnEl, "terminal");

    this.voiceBannerEl = headerEl.createDiv({
      cls: "oes-voice-banner oes-is-hidden",
    });

    // 音声入力時の構成: 検索バー -> 入力された文 -> 直接Geminiボタン＆質問検索欄 -> 関連文
    this.voiceContextEl = headerEl.createDiv({
      cls: "oes-voice-context oes-is-hidden",
    });

    const controlsBar = headerEl.createDiv({ cls: "oes-controls-bar" });
    const scopeGroup = controlsBar.createDiv({
      cls: "oes-scope-group",
      attr: { role: "group", "aria-label": "検索範囲" },
    });

    this.searchScopeButtons.clear();
    const scopes: Array<{ mode: SearchScope; label: string }> = [
      { mode: "vault", label: "すべて" },
      { mode: "folder", label: "このフォルダ" },
      { mode: "file", label: "このノート" },
    ];
    for (const item of scopes) {
      const btn = scopeGroup.createEl("button", {
        cls: "oes-scope-btn",
        text: item.label,
        attr: { type: "button" },
      });
      this.registerDomEvent(btn, "click", () => {
        if (this.searchScope === item.mode) {
          return;
        }
        this.searchScope = item.mode;
        this.updateControlStates();
        if ((this.inputEl?.value.trim().length ?? 0) > 0) {
          this.clearTimers();
          void this.executeSearch();
        }
      });
      this.searchScopeButtons.set(item.mode, btn);
    }

    const rightControls = controlsBar.createDiv({ cls: "oes-right-controls" });
    const modeGroup = rightControls.createDiv({
      cls: "oes-mode-group",
      attr: { role: "group", "aria-label": "検索モード" },
    });

    this.searchModeButtons.clear();
    const modes: Array<{ mode: SearchMode; label: string; title: string }> = [
      {
        mode: "exact",
        label: "完全AND",
        title: "すべての単語を含む段落を厳密検索",
      },
      {
        mode: "similar",
        label: "類似",
        title: "抽出した単語や見出しに近い内容の段落を関連度順で検索",
      },
    ];
    for (const item of modes) {
      const btn = modeGroup.createEl("button", {
        cls: "oes-mode-btn",
        text: item.label,
        attr: { type: "button", title: item.title },
      });
      this.registerDomEvent(btn, "click", () => {
        if (this.searchMode === item.mode) {
          return;
        }
        this.searchMode = item.mode;
        this.updateControlStates();
        if ((this.inputEl?.value.trim().length ?? 0) > 0) {
          this.clearTimers();
          void this.executeSearch();
        }
      });
      this.searchModeButtons.set(item.mode, btn);
    }

    this.sortBtnEl = rightControls.createEl("button", {
      cls: "oes-sort-btn",
      attr: {
        type: "button",
        title: "並び順を切り替え",
      },
    });
    const sortIcon = this.sortBtnEl.createSpan({ cls: "oes-sort-icon" });
    setIcon(sortIcon, "arrow-up-down");
    this.sortLabelEl = this.sortBtnEl.createSpan({ cls: "oes-sort-label" });

    this.registerDomEvent(this.sortBtnEl, "click", () => {
      this.sortBy = this.sortBy === "relevance" ? "mtime" : "relevance";
      this.updateControlStates();
      if ((this.inputEl?.value.trim().length ?? 0) > 0) {
        this.clearTimers();
        void this.executeSearch();
      }
    });

    const statusBar = headerEl.createDiv({ cls: "oes-status-bar" });
    this.statusTextEl = statusBar.createSpan({ cls: "oes-status-text" });

    this.toggleAllBtnEl = statusBar.createEl("button", {
      cls: "oes-toggle-all-btn oes-is-hidden",
      attr: {
        type: "button",
        "aria-label": "すべて折りたたみ / 展開",
        title: "すべて折りたたみ / 展開",
      },
    });
    setIcon(this.toggleAllBtnEl, "chevrons-down-up");

    this.resultsEl = container.createDiv({ cls: "oes-results" });

    this.registerDomEvent(this.inputEl, "compositionstart", (evt: CompositionEvent) => {
      // macOS日本語IMEでスペース押下直後に空白用の compositionstart が発火した場合は長押し待機を中断しない
      const state = this.spaceController.getState();
      if (state === "arming" && (!evt.data || /^\s+$/.test(evt.data))) {
        return;
      }
      this.isComposing = true;
      this.spaceController.handleCompositionStart();
    });

    this.registerDomEvent(this.inputEl, "compositionend", () => {
      this.isComposing = false;
      const state = this.spaceController.getState();
      if (state === "arming" || state === "recording") {
        return;
      }
      this.handleQueryChanged();
    });

    this.registerDomEvent(this.inputEl, "input", () => {
      const state = this.spaceController.getState();
      if (state === "arming") {
        // 日本語IMEが keydown.preventDefault() を無視して全角/半角スペースを挿入した場合を記録
        if (this.preSpaceSnapshot && this.inputEl && this.inputEl.value !== this.preSpaceSnapshot.value) {
          this.imeInsertedSpaceDuringArming = true;
        }
        return;
      }
      if (state === "recording") {
        this.restorePreSpaceSnapshotIfNeeded();
        return;
      }
      this.updateClearButtonVisibility();
      this.syncVoiceChipsWithInput();
      if (!this.isComposing) {
        this.handleQueryChanged();
      }
    });

    this.registerDomEvent(this.inputEl, "keydown", (evt: KeyboardEvent) => {
      this.handleInputKeydown(evt);
    });

    // inputEl からフォーカスが外れた直後でもスペース解放を確実に拾うため window で keyup を監視する
    this.registerDomEvent(window, "keyup", (evt: KeyboardEvent) => {
      const state = this.spaceController.getState();
      if (state !== "arming" && state !== "recording") {
        return;
      }
      const res = this.spaceController.handleKeyUp({
        key: evt.key,
        code: evt.code,
        repeat: evt.repeat,
        isComposing: this.isComposing || evt.isComposing,
        keyCode: evt.keyCode,
        ctrlKey: evt.ctrlKey,
        metaKey: evt.metaKey,
        altKey: evt.altKey,
        shiftKey: evt.shiftKey,
      });
      if (res.preventDefault) {
        evt.preventDefault();
      }
    });

    this.registerDomEvent(this.inputEl, "blur", () => {
      if (this.awaitingMicPermission) {
        return;
      }
      this.spaceController.handleBlur();
    });

    this.registerDomEvent(window, "blur", () => {
      if (this.awaitingMicPermission) {
        return;
      }
      this.spaceController.handleBlur();
    });

    this.registerDomEvent(this.aiSearchBtnEl, "mousedown", (evt: MouseEvent) => {
      evt.preventDefault();
    });

    this.registerDomEvent(this.aiSearchBtnEl, "click", () => {
      const text = this.inputEl?.value.trim() ?? "";
      if (text.length === 0) {
        new Notice("検索したい文章や質問を入力してから実行してください。", 2200);
        this.inputEl?.focus();
        return;
      }
      void this.runAiSearchForText(text);
    });

    // マイクボタン押下で入力欄から blur して Space 長押し状態が崩れないよう mousedown を抑止
    this.registerDomEvent(this.voiceBtnEl, "mousedown", (evt: MouseEvent) => {
      evt.preventDefault();
    });

    this.registerDomEvent(this.voiceBtnEl, "click", () => {
      this.spaceController.toggleManualRecording();
    });

    this.registerDomEvent(this.termOpenBtnEl, "click", () => {
      this.voiceBridge.openTerminal?.();
    });

    this.registerDomEvent(this.clearBtnEl, "click", () => {
      this.clearSearch();
      this.inputEl?.focus();
    });

    this.registerDomEvent(this.toggleAllBtnEl, "click", () => {
      this.toggleCollapseAll();
    });

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.handleActiveLeafChange();
      })
    );

    this.updateControlStates();
    this.updateVoiceUi();
    this.renderInitialGuide();
  }

  async onClose(): Promise<void> {
    this.voiceSessionId++;
    this.qaRequestId++;
    this.abortActiveAiRequests();
    this.awaitingMicPermission = false;
    this.setInputReadOnly(false);
    this.clearPreSpaceSnapshot();
    this.spaceController.dispose();
    this.voiceRecorder.cancel();
    this.clearRecordingElapsedTimer();
    this.clearTimers();
    this.currentSearchId++;
    this.renderedEntries = [];
    this.renderedGroups = [];
    this.searchScopeButtons.clear();
    this.searchModeButtons.clear();
    this.activeVoiceContext = null;
    this.activeAiSession = null;
    this.voiceAiThreadEl = null;
    this.voiceDirectBtnEl = null;
    this.voiceQaInputEl = null;
    this.voiceQaSendBtnEl = null;
    this.aiPanelHostEl = null;
    this.lastSearchResponse = null;
    this.processingLabel = null;
    this.isAiSearching = false;
    this.qaRequestId++;
    this.voiceErrorBanner = null;
    this.contentEl.empty();
  }

  private capturePreSpaceSnapshot(): void {
    const input = this.inputEl;
    if (!input) {
      this.preSpaceSnapshot = null;
      this.imeInsertedSpaceDuringArming = false;
      return;
    }
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    this.preSpaceSnapshot = { value: input.value, start, end };
    this.imeInsertedSpaceDuringArming = false;
  }

  private clearPreSpaceSnapshot(): void {
    this.preSpaceSnapshot = null;
    this.imeInsertedSpaceDuringArming = false;
  }

  private restorePreSpaceSnapshotIfNeeded(): void {
    const snapshot = this.preSpaceSnapshot;
    const input = this.inputEl;
    if (!snapshot || !input) {
      return;
    }
    if (input.value !== snapshot.value) {
      input.value = snapshot.value;
      try {
        input.setSelectionRange(snapshot.start, snapshot.end);
      } catch {
        // ignore
      }
      this.updateClearButtonVisibility();
    }
  }

  private setInputReadOnly(readOnly: boolean): void {
    if (this.inputEl) {
      this.inputEl.readOnly = readOnly;
    }
  }

  private insertSpaceAtCursor(): void {
    const input = this.inputEl;
    const alreadyInserted = this.imeInsertedSpaceDuringArming;
    this.clearPreSpaceSnapshot();
    if (!input) {
      return;
    }
    if (!alreadyInserted) {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const nextValue = `${input.value.slice(0, start)} ${input.value.slice(end)}`;
      input.value = nextValue;
      try {
        input.setSelectionRange(start + 1, start + 1);
      } catch {
        // ignore if element is not selectable
      }
    }
    this.updateClearButtonVisibility();
    this.syncVoiceChipsWithInput();
    if (!this.isComposing) {
      this.handleQueryChanged();
    }
  }

  private async beginVoiceRecording(
    source: VoiceRecordingSource
  ): Promise<void> {
    const settings = this.voiceBridge.getSettings();
    const configError = validateVoiceSettings(settings);
    if (configError) {
      this.setInputReadOnly(false);
      this.clearPreSpaceSnapshot();
      this.spaceController.resetToIdle();
      this.voiceErrorBanner = {
        message: configError.message,
        needsSettings: configError.needsSettings,
      };
      this.updateVoiceUi();
      return;
    }

    const sessionId = ++this.voiceSessionId;
    this.voiceErrorBanner = null;
    this.recordingStartedAt = Date.now();
    this.setInputReadOnly(true);
    this.updateVoiceUi(source);
    this.startRecordingElapsedTimer();

    this.awaitingMicPermission = true;
    try {
      await this.voiceRecorder.start({
        onLevel: (level) => {
          if (sessionId !== this.voiceSessionId) {
            return;
          }
          if (this.voiceLevelFillEl) {
            const pct = Math.max(8, Math.min(100, Math.round(level * 100)));
            this.voiceLevelFillEl.style.width = `${pct}%`;
          }
        },
        onMaxDurationReached: () => {
          if (
            sessionId === this.voiceSessionId &&
            this.spaceController.getState() === "recording"
          ) {
            this.spaceController.toggleManualRecording();
          }
        },
      });
      this.awaitingMicPermission = false;
    } catch (err) {
      this.awaitingMicPermission = false;
      if (sessionId !== this.voiceSessionId) {
        return;
      }
      this.setInputReadOnly(false);
      this.clearPreSpaceSnapshot();
      this.clearRecordingElapsedTimer();
      this.spaceController.resetToIdle();
      if (err instanceof VoiceError && err.code === "cancelled") {
        this.updateVoiceUi();
        return;
      }
      this.showVoiceError(err);
    }
  }

  private resetAiAbortController(): AbortController {
    this.aiAbortController?.abort();
    const controller = new AbortController();
    this.aiAbortController = controller;
    return controller;
  }

  private abortActiveAiRequests(): void {
    this.aiAbortController?.abort();
    this.aiAbortController = null;
  }

  private getTranscribeStageLabel(settings: VoiceSearchSettings): string {
    if (settings.provider === "gemini") {
      return `${settings.geminiModel} で音声を文字起こし中...`;
    }
    if (settings.provider === "openai") {
      return `OpenAI (${settings.openaiModel}) で音声を文字起こし中...`;
    }
    if (settings.provider === "groq") {
      return `Groq (${settings.groqModel}) で音声を文字起こし中...`;
    }
    if (settings.provider === "whisper-cli") {
      return "ローカル Whisper CLI で音声を文字起こし中...";
    }
    return "ローカルWhisperで音声を文字起こし中...";
  }

  private async finishVoiceRecordingAndSearch(): Promise<void> {
    const sessionId = this.voiceSessionId;
    const settings = this.voiceBridge.getSettings();
    this.setInputReadOnly(false);
    this.clearPreSpaceSnapshot();
    this.clearRecordingElapsedTimer();
    this.processingLabel = this.getTranscribeStageLabel(settings);
    this.updateVoiceUi();

    try {
      const audio = await this.voiceRecorder.stop();
      if (sessionId !== this.voiceSessionId) {
        return;
      }

      const transcript = await transcribeAudio(
        audio,
        settings,
        obsidianHttpRequest
      );
      if (sessionId !== this.voiceSessionId) {
        return;
      }

      const cleanedTranscript = transcript.replace(/\s+/g, " ").trim();
      if (cleanedTranscript.length === 0) {
        this.processingLabel = null;
        this.spaceController.resetToIdle();
        this.voiceErrorBanner = {
          message:
            "音声を認識できませんでした。もう少しはっきり話してみてください。",
          needsSettings: false,
        };
        this.updateVoiceUi();
        return;
      }

      const documents = await this.paragraphIndex.getDocuments();
      if (sessionId !== this.voiceSessionId) {
        return;
      }

      const canUseAi =
        settings.geminiSearchEnabled && validateAiSettings(settings) === null;

      if (canUseAi) {
        const controller = this.resetAiAbortController();
        try {
          const outcome = await searchAndAnswerWithGemini(
            documents,
            cleanedTranscript,
            settings,
            obsidianHttpRequest,
            {
              pathFilter: this.buildPathFilter(),
              sortBy: this.sortBy,
              maxSnippetLength: MAX_SNIPPET_LENGTH,
              generateAnswer: false,
              signal: controller.signal,
              onStageChange: (label) => {
                if (sessionId !== this.voiceSessionId) {
                  return;
                }
                this.processingLabel = label;
                this.updateVoiceUi();
              },
            }
          );
          if (this.aiAbortController === controller) {
            this.aiAbortController = null;
          }
          if (sessionId !== this.voiceSessionId) {
            return;
          }

          await this.applyAiSearchOutcome(outcome, cleanedTranscript, {
            fromVoice: true,
          });
          this.processingLabel = null;
          this.voiceErrorBanner = null;
          this.spaceController.resetToIdle();
          this.updateVoiceUi();
          return;
        } catch (aiErr) {
          if (this.aiAbortController === controller) {
            this.aiAbortController = null;
          }
          if (sessionId !== this.voiceSessionId) {
            return;
          }
          if (aiErr instanceof VoiceError && aiErr.code === "cancelled") {
            return;
          }
          console.warn(
            "[obsidian-enhanced-search] AI search failed, falling back to local similarity search:",
            aiErr
          );
          if (aiErr instanceof VoiceError) {
            this.voiceErrorBanner = {
              message: `${aiErr.message}（ローカル類似検索で代用しました）`,
              needsSettings: aiErr.needsSettings,
            };
          } else {
            this.voiceErrorBanner = {
              message:
                "AI 検索に失敗したため、ローカル類似検索で結果を表示しました。",
              needsSettings: false,
            };
          }
        }
      }

      // ローカル抽出＋類似度検索フォールバック
      const extracted = extractKeywordsFromSpeech(cleanedTranscript, {
        documents,
        maxKeywords: settings.maxExtractedKeywords,
      });

      const keywords = extracted.keywords.map((k) => k.text);
      const queryText =
        extracted.queryString.length > 0
          ? extracted.queryString
          : cleanedTranscript;

      this.activeVoiceContext = {
        transcript: cleanedTranscript,
        keywords: keywords.length > 0 ? keywords : [cleanedTranscript],
      };
      this.activeAiSession = null;
      this.processingLabel = null;
      this.searchMode = "similar";
      this.spaceController.resetToIdle();
      this.updateControlStates();
      this.updateVoiceUi();
      this.renderVoiceContext();

      if (this.inputEl) {
        this.inputEl.value = queryText;
        this.updateClearButtonVisibility();
        this.clearTimers();
        this.inputEl.focus();
        const end = this.inputEl.value.length;
        try {
          this.inputEl.setSelectionRange(end, end);
        } catch {
          // ignore
        }
      }

      await this.executeSearch({ recordHistory: true });
    } catch (err) {
      if (sessionId !== this.voiceSessionId) {
        return;
      }
      this.voiceSessionId++;
      this.processingLabel = null;
      this.spaceController.resetToIdle();
      if (err instanceof VoiceError && err.code === "cancelled") {
        this.updateVoiceUi();
        return;
      }
      this.showVoiceError(err);
    }
  }

  private async runAiSearchForText(rawText: string): Promise<void> {
    const cleaned = rawText.replace(/\s+/g, " ").trim();
    if (cleaned.length === 0) {
      return;
    }

    const settings = this.voiceBridge.getSettings();
    const configError = validateAiSettings(settings);
    if (configError) {
      this.voiceErrorBanner = {
        message: configError.message,
        needsSettings: configError.needsSettings,
      };
      this.updateVoiceUi();
      return;
    }

    const sessionId = ++this.voiceSessionId;
    const controller = this.resetAiAbortController();
    const modelBadge = getAiBackendBadgeLabel(settings);
    this.clearTimers();
    this.currentSearchId++;
    this.voiceErrorBanner = null;
    this.isAiSearching = true;
    this.processingLabel = `${modelBadge} で関連文章を検索中...`;
    this.updateVoiceUi();

    try {
      const documents = await this.paragraphIndex.getDocuments();
      if (sessionId !== this.voiceSessionId) {
        return;
      }

      const outcome = await searchAndAnswerWithGemini(
        documents,
        cleaned,
        settings,
        obsidianHttpRequest,
        {
          pathFilter: this.buildPathFilter(),
          sortBy: this.sortBy,
          maxSnippetLength: MAX_SNIPPET_LENGTH,
          signal: controller.signal,
          onStageChange: (label) => {
            if (sessionId !== this.voiceSessionId) {
              return;
            }
            this.processingLabel = label;
            this.updateVoiceUi();
          },
        }
      );
      if (this.aiAbortController === controller) {
        this.aiAbortController = null;
      }
      if (sessionId !== this.voiceSessionId) {
        return;
      }

      await this.applyAiSearchOutcome(outcome, cleaned, { keepInputText: true });
      this.isAiSearching = false;
      this.processingLabel = null;
      this.updateVoiceUi();
    } catch (err) {
      if (this.aiAbortController === controller) {
        this.aiAbortController = null;
      }
      if (sessionId !== this.voiceSessionId) {
        return;
      }
      this.isAiSearching = false;
      this.processingLabel = null;
      if (err instanceof VoiceError && err.code === "cancelled") {
        this.updateVoiceUi();
        return;
      }
      this.showVoiceError(err);
    }
  }

  private async applyAiSearchOutcome(
    outcome: Awaited<ReturnType<typeof searchAndAnswerWithGemini>>,
    originalText: string,
    opts?: { keepInputText?: boolean; fromVoice?: boolean }
  ): Promise<void> {
    const settings = this.voiceBridge.getSettings();
    const searchId = ++this.currentSearchId;

    this.activeVoiceContext = {
      transcript: originalText,
      keywords: outcome.keywords.length > 0 ? outcome.keywords : [originalText],
      relatedTerms: outcome.relatedTerms,
    };
    this.activeAiSession = {
      model: formatUsedModelLabel(
        outcome.usedModel,
        getAiBackendBadgeLabel(settings),
        settings.aiBackend === "gemini-api"
      ),
      initialQuery: originalText,
      summaryAnswer: opts?.fromVoice ? "" : outcome.answer,
      passages: outcome.contextPassages,
      qaHistory: [],
      isAsking: false,
      error: null,
      collapsed: false,
    };
    this.searchMode = "similar";
    this.currentIncludeCount = Math.max(1, outcome.keywords.length);
    this.updateControlStates();
    this.renderVoiceContext();

    if (this.inputEl && !opts?.keepInputText) {
      this.inputEl.value = outcome.queryString;
      this.updateClearButtonVisibility();
      this.clearTimers();
      this.inputEl.focus();
      const end = this.inputEl.value.length;
      try {
        this.inputEl.setSelectionRange(end, end);
      } catch {
        // ignore
      }
    }

    void this.historyStore.addHistory(
      opts?.keepInputText ? originalText : outcome.queryString
    );

    if (this.responseContainsMath(outcome.response)) {
      await this.ensureMathJaxLoaded();
      if (searchId !== this.currentSearchId) {
        return;
      }
    }

    this.renderSearchResults(outcome.response, { aiPowered: true });
  }

  private cancelVoiceSession(showNotice: boolean): void {
    this.voiceSessionId++;
    this.qaRequestId++;
    this.abortActiveAiRequests();
    this.awaitingMicPermission = false;
    this.isAiSearching = false;
    this.processingLabel = null;
    this.setInputReadOnly(false);
    this.clearPreSpaceSnapshot();
    this.voiceRecorder.cancel();
    this.clearRecordingElapsedTimer();
    this.voiceErrorBanner = null;
    this.updateVoiceUi();
    if (showNotice) {
      new Notice("音声入力をキャンセルしました。", 1800);
    }
  }

  private showVoiceError(err: unknown): void {
    const voiceErr =
      err instanceof VoiceError
        ? err
        : new VoiceError(
            "api-error",
            `音声検索エラー: ${err instanceof Error ? err.message : String(err)}`
          );
    this.voiceErrorBanner = {
      message: voiceErr.message,
      needsSettings: voiceErr.needsSettings,
    };
    this.updateVoiceUi();
  }

  private startRecordingElapsedTimer(): void {
    this.clearRecordingElapsedTimer();
    this.recordingElapsedTimer = window.setInterval(() => {
      if (!this.voiceElapsedEl) {
        return;
      }
      const sec = Math.max(0, (Date.now() - this.recordingStartedAt) / 1000);
      this.voiceElapsedEl.setText(`${sec.toFixed(1)}s`);
    }, 100);
  }

  private clearRecordingElapsedTimer(): void {
    if (this.recordingElapsedTimer !== null) {
      window.clearInterval(this.recordingElapsedTimer);
      this.recordingElapsedTimer = null;
    }
  }

  private updateVoiceUi(recordingSource?: VoiceRecordingSource): void {
    const state = this.spaceController.getState();
    const activeSource =
      recordingSource ?? this.spaceController.getRecordingSource() ?? "space";
    const isRecording = state === "recording";
    const isProcessing = state === "processing" || this.isAiSearching;

    this.inputWrapperEl?.toggleClass("is-recording", isRecording);
    this.inputWrapperEl?.toggleClass("is-processing", isProcessing);

    if (this.aiSearchBtnEl) {
      this.aiSearchBtnEl.toggleClass("is-busy", this.isAiSearching);
    }

    if (this.voiceBtnEl) {
      this.voiceBtnEl.toggleClass("is-recording", isRecording);
      this.voiceBtnEl.toggleClass("is-processing", isProcessing);
      this.voiceBtnEl.empty();
      if (isRecording) {
        setIcon(this.voiceBtnEl, "square");
        this.voiceBtnEl.setAttribute("title", "録音を停止して検索");
        this.voiceBtnEl.setAttribute("aria-label", "録音を停止して検索");
      } else if (isProcessing) {
        setIcon(this.voiceBtnEl, "loader-2");
        this.voiceBtnEl.setAttribute("title", "音声を解析中（クリックで中止）");
        this.voiceBtnEl.setAttribute("aria-label", "音声解析を中止");
      } else {
        setIcon(this.voiceBtnEl, "mic");
        this.voiceBtnEl.setAttribute(
          "title",
          "音声検索（スペースキー長押し / クリックで開始・停止）"
        );
        this.voiceBtnEl.setAttribute(
          "aria-label",
          "音声検索（クリックまたはスペース長押し）"
        );
      }
    }

    if (!this.voiceBannerEl) {
      return;
    }
    this.voiceBannerEl.empty();
    this.voiceElapsedEl = null;
    this.voiceLevelFillEl = null;

    if (isRecording) {
      this.voiceBannerEl.removeClass("oes-is-hidden");
      this.voiceBannerEl.removeClass("is-error");
      this.voiceBannerEl.removeClass("is-processing");
      this.voiceBannerEl.addClass("is-recording");

      const topRow = this.voiceBannerEl.createDiv({
        cls: "oes-voice-banner-row",
      });
      topRow.createSpan({ cls: "oes-voice-dot" });
      topRow.createSpan({
        cls: "oes-voice-banner-label",
        text: "録音中",
      });
      this.voiceElapsedEl = topRow.createSpan({
        cls: "oes-voice-elapsed",
        text: "0.0s",
      });

      const meter = topRow.createDiv({ cls: "oes-voice-level-meter" });
      this.voiceLevelFillEl = meter.createDiv({ cls: "oes-voice-level-fill" });

      const cancelBtn = topRow.createEl("button", {
        cls: "oes-voice-inline-btn",
        text: "中止",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        this.spaceController.resetToIdle();
        this.cancelVoiceSession(false);
      });

      this.voiceBannerEl.createDiv({
        cls: "oes-voice-banner-hint",
        text:
          activeSource === "space"
            ? "スペースキーを離すと単語を抽出して近い文章を検索 / Escでキャンセル"
            : "話し終えたら停止ボタンをクリック / Escでキャンセル",
      });
      return;
    }

    if (isProcessing) {
      this.voiceBannerEl.removeClass("oes-is-hidden");
      this.voiceBannerEl.removeClass("is-error");
      this.voiceBannerEl.removeClass("is-recording");
      this.voiceBannerEl.addClass("is-processing");

      const row = this.voiceBannerEl.createDiv({ cls: "oes-voice-banner-row" });
      const spinEl = row.createSpan({ cls: "oes-voice-spinner" });
      setIcon(spinEl, "loader-2");
      row.createSpan({
        cls: "oes-voice-banner-label",
        text: this.processingLabel ?? "音声を認識して単語を抽出中...",
      });
      const cancelBtn = row.createEl("button", {
        cls: "oes-voice-inline-btn",
        text: "中止",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        this.spaceController.resetToIdle();
        this.cancelVoiceSession(false);
      });
      return;
    }

    if (this.voiceErrorBanner) {
      this.voiceBannerEl.removeClass("oes-is-hidden");
      this.voiceBannerEl.removeClass("is-recording");
      this.voiceBannerEl.removeClass("is-processing");
      this.voiceBannerEl.addClass("is-error");

      const row = this.voiceBannerEl.createDiv({ cls: "oes-voice-banner-row" });
      row.createSpan({
        cls: "oes-voice-error-text",
        text: this.voiceErrorBanner.message,
      });

      const actions = this.voiceBannerEl.createDiv({
        cls: "oes-voice-error-actions",
      });
      if (this.voiceErrorBanner.needsSettings) {
        const settingsBtn = actions.createEl("button", {
          cls: "oes-voice-settings-btn",
          text: "設定を開く",
          attr: { type: "button" },
        });
        settingsBtn.addEventListener("click", () => {
          this.voiceBridge.openSettings();
        });
      }
      const closeBtn = actions.createEl("button", {
        cls: "oes-voice-inline-btn",
        text: "閉じる",
        attr: { type: "button" },
      });
      closeBtn.addEventListener("click", () => {
        this.voiceErrorBanner = null;
        this.updateVoiceUi();
      });
      return;
    }

    this.voiceBannerEl.addClass("oes-is-hidden");
    this.voiceBannerEl.removeClass("is-recording");
    this.voiceBannerEl.removeClass("is-processing");
    this.voiceBannerEl.removeClass("is-error");
  }

  private renderVoiceContext(): void {
    if (!this.voiceContextEl) {
      return;
    }
    this.voiceContextEl.empty();
    this.voiceAiThreadEl = null;
    this.voiceDirectBtnEl = null;
    this.voiceQaInputEl = null;
    this.voiceQaSendBtnEl = null;

    if (!this.activeVoiceContext) {
      this.voiceContextEl.addClass("oes-is-hidden");
      return;
    }

    this.voiceContextEl.removeClass("oes-is-hidden");
    const settings = this.voiceBridge.getSettings();
    const modelName = getAiBackendBadgeLabel(settings);

    // 1. 入力された文（検索バーのすぐ下）
    const transcriptBlock = this.voiceContextEl.createDiv({
      cls: "oes-voice-transcript-block",
    });
    const topRow = transcriptBlock.createDiv({
      cls: "oes-voice-context-top",
    });
    const micIcon = topRow.createSpan({ cls: "oes-voice-context-icon" });
    setIcon(micIcon, "mic");
    topRow.createSpan({
      cls: "oes-voice-context-label",
      text: "入力された文",
    });

    const dismissBtn = topRow.createEl("button", {
      cls: "oes-voice-context-close",
      attr: {
        type: "button",
        "aria-label": "音声入力パネルを閉じる",
        title: "音声入力パネルを閉じる",
      },
    });
    setIcon(dismissBtn, "x");
    dismissBtn.addEventListener("click", () => {
      this.activeVoiceContext = null;
      this.activeAiSession = null;
      this.qaRequestId++;
      this.renderVoiceContext();
      if (this.lastSearchResponse) {
        this.renderSearchResults(this.lastSearchResponse);
      }
    });

    transcriptBlock.createDiv({
      cls: "oes-voice-transcript-full",
      text: this.activeVoiceContext.transcript,
    });

    if (this.activeVoiceContext.keywords.length > 0) {
      const chipsRow = transcriptBlock.createDiv({
        cls: "oes-voice-chips",
      });
      for (const kw of this.activeVoiceContext.keywords) {
        const chip = chipsRow.createEl("button", {
          cls: "oes-voice-chip",
          attr: {
            type: "button",
            title: `「${kw}」を検索語から外す`,
          },
        });
        chip.createSpan({ text: kw });
        chip.createSpan({ cls: "oes-voice-chip-x", text: "×" });
        chip.addEventListener("click", () => {
          this.removeVoiceKeyword(kw);
        });
      }
    }

    // 2. その文を直接 Gemini に聞くボタン ＋ その内容に対して聞く検索欄
    const askSection = this.voiceContextEl.createDiv({
      cls: "oes-voice-ask-section",
    });

    const directBtn = askSection.createEl("button", {
      cls: "oes-voice-direct-btn",
      attr: {
        type: "button",
        title: `「${this.activeVoiceContext.transcript}」をそのまま ${modelName} に質問する`,
      },
    });
    this.voiceDirectBtnEl = directBtn;
    const sparkIcon = directBtn.createSpan({ cls: "oes-voice-direct-icon" });
    setIcon(sparkIcon, "sparkles");
    directBtn.createSpan({
      cls: "oes-voice-direct-label",
      text: "この文を直接 AI に聞く",
    });
    directBtn.createSpan({
      cls: "oes-ai-model-badge",
      text: modelName,
    });
    directBtn.addEventListener("click", () => {
      void this.askDirectOnVoiceTranscript();
    });

    const qaRow = askSection.createDiv({ cls: "oes-voice-qa-row" });
    const qaInput = qaRow.createEl("input", {
      type: "text",
      cls: "oes-qa-input",
      attr: {
        placeholder: "この内容に対して聞く・質問する (Enter)",
        "aria-label": "音声入力された内容に対して質問する",
      },
    });
    this.voiceQaInputEl = qaInput;

    const qaSendBtn = qaRow.createEl("button", {
      cls: "oes-qa-send-btn",
      text: "聞く",
      attr: { type: "button" },
    });
    this.voiceQaSendBtnEl = qaSendBtn;

    let qaComposing = false;
    qaInput.addEventListener("compositionstart", () => {
      qaComposing = true;
    });
    qaInput.addEventListener("compositionend", () => {
      qaComposing = false;
    });

    const submit = () => {
      const q = qaInput.value.trim();
      if (!q || this.activeAiSession?.isAsking) {
        return;
      }
      qaInput.value = "";
      void this.submitFollowUpQuestion(q);
    };

    qaInput.addEventListener("keydown", (evt: KeyboardEvent) => {
      if (evt.key === "Enter" && !qaComposing && !evt.isComposing) {
        evt.preventDefault();
        submit();
      }
    });
    qaSendBtn.addEventListener("click", submit);

    // 3. Gemini の回答エリア（関連文の上）
    this.voiceAiThreadEl = this.voiceContextEl.createDiv({
      cls: "oes-voice-ai-thread oes-is-hidden",
    });
    this.renderVoiceAiThread();
  }

  private renderVoiceAiThread(): void {
    const host = this.voiceAiThreadEl;
    const session = this.activeAiSession;
    const isAsking = Boolean(session?.isAsking);

    if (this.voiceDirectBtnEl) {
      this.voiceDirectBtnEl.disabled = isAsking;
      this.voiceDirectBtnEl.toggleClass("is-busy", isAsking);
    }
    if (this.voiceQaInputEl) {
      this.voiceQaInputEl.disabled = isAsking;
    }
    if (this.voiceQaSendBtnEl) {
      this.voiceQaSendBtnEl.disabled = isAsking;
    }

    if (!host) {
      return;
    }
    host.empty();

    const hasContent = Boolean(
      session &&
        (session.summaryAnswer ||
          session.qaHistory.length > 0 ||
          session.isAsking ||
          session.error)
    );
    if (!session || !hasContent) {
      host.addClass("oes-is-hidden");
      return;
    }

    host.removeClass("oes-is-hidden");

    const header = host.createDiv({ cls: "oes-ai-panel-header" });
    const titleWrap = header.createDiv({ cls: "oes-ai-panel-title-wrap" });
    const iconEl = titleWrap.createSpan({ cls: "oes-ai-panel-icon" });
    setIcon(iconEl, "sparkles");
    titleWrap.createSpan({
      cls: "oes-ai-panel-title",
      text: "AI 回答",
    });
    titleWrap.createSpan({
      cls: "oes-ai-model-badge",
      text: session.model,
    });

    const headerActions = header.createDiv({ cls: "oes-ai-panel-actions" });
    const toggleBtn = headerActions.createEl("button", {
      cls: "oes-ai-panel-btn",
      attr: {
        type: "button",
        title: session.collapsed ? "展開" : "折りたたむ",
        "aria-label": session.collapsed ? "AI回答を展開" : "AI回答を折りたたむ",
      },
    });
    setIcon(toggleBtn, session.collapsed ? "chevron-down" : "chevron-up");
    toggleBtn.addEventListener("click", () => {
      session.collapsed = !session.collapsed;
      this.renderVoiceAiThread();
    });

    const clearBtn = headerActions.createEl("button", {
      cls: "oes-ai-panel-btn",
      attr: {
        type: "button",
        title: "回答を閉じる",
        "aria-label": "回答を閉じる",
      },
    });
    setIcon(clearBtn, "x");
    clearBtn.addEventListener("click", () => {
      this.qaRequestId++;
      session.summaryAnswer = "";
      session.qaHistory = [];
      session.error = null;
      session.isAsking = false;
      this.renderVoiceAiThread();
    });

    if (session.collapsed) {
      return;
    }

    const body = host.createDiv({ cls: "oes-voice-ai-body" });

    if (session.summaryAnswer) {
      const summaryEl = body.createDiv({ cls: "oes-ai-answer" });
      this.renderTextWithCitations(summaryEl, session.summaryAnswer, session.passages);
    }

    if (session.qaHistory.length > 0) {
      const thread = body.createDiv({
        cls: session.summaryAnswer ? "oes-qa-thread" : "oes-qa-thread is-no-top-border",
      });
      for (const turn of session.qaHistory) {
        const turnEl = thread.createDiv({ cls: "oes-qa-turn" });
        const qEl = turnEl.createDiv({ cls: "oes-qa-question" });
        qEl.createSpan({ cls: "oes-qa-role-q", text: "Q" });
        qEl.createSpan({ text: turn.question });

        const aEl = turnEl.createDiv({ cls: "oes-qa-answer" });
        this.renderTextWithCitations(aEl, turn.answer, session.passages);
      }
    }

    if (session.isAsking) {
      const loadingRow = body.createDiv({ cls: "oes-qa-loading" });
      const spinEl = loadingRow.createSpan({ cls: "oes-voice-spinner" });
      setIcon(spinEl, "loader-2");
      loadingRow.createSpan({
        text: `${session.model} が回答を生成中...`,
      });
    }

    if (session.error) {
      const errEl = body.createDiv({ cls: "oes-qa-error" });
      errEl.createSpan({ text: session.error });
    }
  }

  private removeVoiceKeyword(keywordToRemove: string): void {
    if (!this.inputEl) {
      return;
    }
    const targetNorm = normalizeText(keywordToRemove).normalized;
    const parsed = parseQuery(this.inputEl.value);
    const remainingTokens = parsed.tokens.filter(
      (token) => token.normalized !== targetNorm
    );

    const rebuilt = remainingTokens
      .map((token) => {
        if (token.type === "includePhrase") {
          return `"${token.raw}"`;
        }
        if (token.type === "excludePhrase") {
          return `-"${token.raw}"`;
        }
        if (token.type === "exclude") {
          return `-${token.raw}`;
        }
        return token.raw;
      })
      .join(" ");

    this.inputEl.value = rebuilt;
    this.updateClearButtonVisibility();

    if (this.activeVoiceContext) {
      this.activeVoiceContext = {
        ...this.activeVoiceContext,
        keywords: this.activeVoiceContext.keywords.filter(
          (kw) => normalizeText(kw).normalized !== targetNorm
        ),
      };
      if (rebuilt.trim().length === 0) {
        this.activeVoiceContext = null;
      }
      this.renderVoiceContext();
    }

    this.clearTimers();
    if (rebuilt.trim().length === 0) {
      this.currentSearchId++;
      this.renderInitialGuide();
    } else {
      void this.executeSearch();
    }
  }

  private syncVoiceChipsWithInput(): void {
    if (!this.activeVoiceContext || !this.inputEl) {
      return;
    }
    const raw = this.inputEl.value.trim();
    if (raw.length === 0) {
      this.activeVoiceContext = null;
      this.renderVoiceContext();
      return;
    }
    const parsed = parseQuery(raw);
    const activeSet = new Set(parsed.includes);
    const synced = this.activeVoiceContext.keywords.filter((kw) =>
      activeSet.has(normalizeText(kw).normalized)
    );
    if (synced.length !== this.activeVoiceContext.keywords.length) {
      this.activeVoiceContext = {
        ...this.activeVoiceContext,
        keywords: synced,
      };
      this.renderVoiceContext();
    }
  }

  private handleInputKeydown(evt: KeyboardEvent): void {
    const voiceResult = this.spaceController.handleKeyDown({
      key: evt.key,
      code: evt.code,
      repeat: evt.repeat,
      isComposing: this.isComposing || evt.isComposing,
      keyCode: evt.keyCode,
      ctrlKey: evt.ctrlKey,
      metaKey: evt.metaKey,
      altKey: evt.altKey,
      shiftKey: evt.shiftKey,
    });
    if (voiceResult.preventDefault) {
      evt.preventDefault();
    }
    if (voiceResult.handled) {
      return;
    }

    if (this.isComposing) {
      return;
    }

    if (evt.key === "ArrowDown") {
      if (this.getVisibleEntries().length > 0) {
        evt.preventDefault();
        this.moveSelection(1);
      }
      return;
    }

    if (evt.key === "ArrowUp") {
      if (this.selectedVisibleIndex >= 0) {
        evt.preventDefault();
        this.moveSelection(-1);
      }
      return;
    }

    if (evt.key === "Enter") {
      evt.preventDefault();
      if (evt.shiftKey) {
        const text = this.inputEl?.value.trim() ?? "";
        if (text.length > 0) {
          void this.runAiSearchForText(text);
        }
        return;
      }

      const visible = this.getVisibleEntries();
      const selected =
        this.selectedVisibleIndex >= 0
          ? visible[this.selectedVisibleIndex]
          : undefined;

      if (selected && this.debounceTimer === null) {
        void this.openMatch(selected.match, evt);
        return;
      }

      this.clearDebounceTimer();
      void this.executeSearch({ recordHistory: true });
      return;
    }

    if (evt.key === "Escape") {
      evt.preventDefault();
      if (this.isAiSearching) {
        this.cancelVoiceSession(false);
        return;
      }
      this.clearSearch();
    }
  }

  private getVisibleEntries(): RenderedMatchEntry[] {
    return this.renderedEntries.filter(
      (entry) => !this.collapsedFiles.has(entry.groupPath)
    );
  }

  private moveSelection(delta: 1 | -1): void {
    const visible = this.getVisibleEntries();
    if (visible.length === 0) {
      this.selectedVisibleIndex = -1;
      return;
    }

    const prevEntry =
      this.selectedVisibleIndex >= 0
        ? visible[this.selectedVisibleIndex]
        : undefined;
    prevEntry?.el.removeClass("is-selected");

    let nextIndex = this.selectedVisibleIndex + delta;
    if (nextIndex < -1) {
      nextIndex = -1;
    } else if (nextIndex >= visible.length) {
      nextIndex = visible.length - 1;
    }

    this.selectedVisibleIndex = nextIndex;
    if (nextIndex >= 0) {
      const nextEntry = visible[nextIndex];
      if (nextEntry) {
        nextEntry.el.addClass("is-selected");
        nextEntry.el.scrollIntoView({ block: "nearest" });
      }
    }
  }

  private clearSelectionHighlight(): void {
    for (const entry of this.renderedEntries) {
      entry.el.removeClass("is-selected");
    }
    this.selectedVisibleIndex = -1;
  }

  private handleActiveLeafChange(): void {
    const currentPath = this.app.workspace.getActiveFile()?.path ?? null;
    if (currentPath === this.lastActiveFilePath) {
      return;
    }
    this.lastActiveFilePath = currentPath;
    this.updateControlStates();

    const hasQuery = (this.inputEl?.value.trim().length ?? 0) > 0;
    if (!hasQuery) {
      return;
    }

    if (this.searchScope === "file" || this.searchScope === "folder") {
      this.clearTimers();
      void this.executeSearch();
    } else {
      this.updateActiveFileBadges(currentPath);
    }
  }

  private updateActiveFileBadges(activeFilePath: string | null): void {
    for (const group of this.renderedGroups) {
      const isActive = activeFilePath === group.filePath;
      group.groupEl.toggleClass("is-active-file", isActive);
      group.activeBadgeEl.toggleClass("oes-is-hidden", !isActive);
    }
  }

  private updateControlStates(): void {
    const activeFile = this.app.workspace.getActiveFile();
    const activeName = activeFile?.name ?? "未選択";
    const activeFolder = activeFile
      ? getFolderPathWithoutSlash(activeFile.path) || "ルート"
      : "未選択";

    for (const [mode, btn] of this.searchScopeButtons) {
      btn.toggleClass("is-active", this.searchScope === mode);
      btn.setAttribute("aria-pressed", String(this.searchScope === mode));
      if (mode === "vault") {
        btn.setAttribute("title", "Vault全体から検索");
      } else if (mode === "folder") {
        btn.setAttribute("title", `フォルダ内を検索 (${activeFolder})`);
      } else {
        btn.setAttribute("title", `開いているノート内を検索 (${activeName})`);
      }
    }

    for (const [mode, btn] of this.searchModeButtons) {
      btn.toggleClass("is-active", this.searchMode === mode);
      btn.setAttribute("aria-pressed", String(this.searchMode === mode));
    }

    if (this.sortLabelEl) {
      this.sortLabelEl.setText(
        this.sortBy === "relevance"
          ? this.searchMode === "similar"
            ? "類似度順"
            : "一致順"
          : "新着順"
      );
    }
    if (this.sortBtnEl) {
      this.sortBtnEl.setAttribute(
        "title",
        this.sortBy === "relevance"
          ? this.searchMode === "similar"
            ? "現在: 類似度スコア順（クリックで更新日時順へ切替）"
            : "現在: 一致件数順（クリックで更新日時順へ切替）"
          : this.searchMode === "similar"
            ? "現在: 更新日時が新しい順（クリックで類似度順へ切替）"
            : "現在: 更新日時が新しい順（クリックで一致件数順へ切替）"
      );
    }
  }

  private buildPathFilter(): PathFilterOptions {
    if (this.searchScope === "vault") {
      return { mode: "vault" };
    }
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile) {
      return { mode: this.searchScope };
    }
    if (this.searchScope === "file") {
      return { mode: "file", activeFilePath: activeFile.path };
    }
    return {
      mode: "folder",
      activeFolderPath: getFolderPathWithoutSlash(activeFile.path),
    };
  }

  private clearSearch(): void {
    if (this.inputEl) {
      this.inputEl.value = "";
    }
    this.activeVoiceContext = null;
    this.activeAiSession = null;
    this.voiceAiThreadEl = null;
    this.voiceDirectBtnEl = null;
    this.voiceQaInputEl = null;
    this.voiceQaSendBtnEl = null;
    this.aiPanelHostEl = null;
    this.lastSearchResponse = null;
    this.qaRequestId++;
    this.voiceErrorBanner = null;
    this.renderVoiceContext();
    this.updateVoiceUi();
    this.clearTimers();
    this.currentSearchId++;
    this.updateClearButtonVisibility();
    this.renderInitialGuide();
  }

  private updateClearButtonVisibility(): void {
    const hasText = (this.inputEl?.value.length ?? 0) > 0;
    this.clearBtnEl?.toggleClass("oes-is-hidden", !hasText);
  }

  private handleQueryChanged(): void {
    this.clearSelectionHighlight();
    const value = this.inputEl?.value ?? "";
    if (value.trim().length === 0) {
      this.clearTimers();
      this.currentSearchId++;
      this.renderInitialGuide();
      return;
    }
    this.scheduleSearch();
  }

  private scheduleSearch(): void {
    this.clearDebounceTimer();
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      void this.executeSearch();
    }, SEARCH_DEBOUNCE_MS);
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private clearLoadingTimer(): void {
    if (this.loadingTimer !== null) {
      window.clearTimeout(this.loadingTimer);
      this.loadingTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearDebounceTimer();
    this.clearLoadingTimer();
  }

  private async executeSearch(options?: {
    recordHistory?: boolean;
  }): Promise<void> {
    const rawQuery = this.inputEl?.value ?? "";
    const parsedQuery = parseQuery(rawQuery);
    const searchId = ++this.currentSearchId;
    this.currentIncludeCount = parsedQuery.includes.length;

    if (parsedQuery.status === "empty") {
      this.clearLoadingTimer();
      this.renderInitialGuide();
      return;
    }

    if (parsedQuery.status === "excludeOnly") {
      this.clearLoadingTimer();
      this.renderExcludeOnlyWarning();
      return;
    }

    if (options?.recordHistory) {
      void this.historyStore.addHistory(rawQuery);
    }

    this.clearLoadingTimer();
    this.loadingTimer = window.setTimeout(() => {
      if (searchId === this.currentSearchId && this.statusTextEl) {
        this.statusTextEl.setText("検索中...");
      }
    }, LOADING_INDICATOR_DELAY_MS);

    try {
      const documents = await this.paragraphIndex.getDocuments();
      if (searchId !== this.currentSearchId) {
        return;
      }

      const response = searchDocuments(documents, parsedQuery, {
        mode: this.searchMode,
        maxResults: MAX_DISPLAY_RESULTS,
        maxSnippetLength: MAX_SNIPPET_LENGTH,
        sortBy: this.sortBy,
        pathFilter: this.buildPathFilter(),
        originalSpeechText: this.activeVoiceContext?.transcript,
      });

      if (this.responseContainsMath(response)) {
        await this.ensureMathJaxLoaded();
        if (searchId !== this.currentSearchId) {
          return;
        }
      }

      this.clearLoadingTimer();
      if (this.activeVoiceContext) {
        if (this.activeAiSession) {
          if (
            !this.activeAiSession.summaryAnswer &&
            this.activeAiSession.qaHistory.length === 0
          ) {
            this.activeAiSession.passages =
              this.buildPassagesFromResponse(response);
          }
        }
      } else {
        this.activeAiSession = null;
        this.qaRequestId++;
      }
      this.renderSearchResults(response);
    } catch (error) {
      this.clearLoadingTimer();
      if (searchId !== this.currentSearchId) {
        return;
      }
      console.error("[obsidian-enhanced-search] Search failed:", error);
      this.renderErrorState();
    }
  }

  private async ensureMathJaxLoaded(): Promise<void> {
    if (this.mathJaxReady) {
      return;
    }
    if (!this.mathJaxLoadPromise) {
      this.mathJaxLoadPromise = loadMathJax()
        .then(() => {
          this.mathJaxReady = true;
        })
        .catch((err) => {
          this.mathJaxLoadPromise = null;
          console.warn(
            "[obsidian-enhanced-search] Failed to load MathJax:",
            err
          );
        });
    }
    await this.mathJaxLoadPromise;
  }

  private responseContainsMath(response: SearchResponse): boolean {
    for (const group of response.groups) {
      for (const match of group.matches) {
        if (findMathSpans(match.snippet).length > 0) {
          return true;
        }
        if (match.heading && findMathSpans(match.heading).length > 0) {
          return true;
        }
      }
    }
    return false;
  }

  private resetRenderedLists(): void {
    this.renderedEntries = [];
    this.renderedGroups = [];
    this.selectedVisibleIndex = -1;
  }

  private renderInitialGuide(): void {
    this.statusTextEl?.setText("");
    this.toggleAllBtnEl?.addClass("oes-is-hidden");
    this.resetRenderedLists();

    if (!this.resultsEl) {
      return;
    }
    this.resultsEl.empty();

    const history = this.historyStore.getHistory();
    if (history.length > 0) {
      const historyBox = this.resultsEl.createDiv({ cls: "oes-history-box" });
      const historyHeader = historyBox.createDiv({ cls: "oes-history-header" });
      historyHeader.createSpan({
        cls: "oes-history-title",
        text: "最近の検索",
      });
      const clearHistBtn = historyHeader.createEl("button", {
        cls: "oes-history-clear-btn",
        text: "消去",
        attr: { type: "button" },
      });
      clearHistBtn.addEventListener("click", () => {
        void this.historyStore.clearHistory().then(() => {
          this.renderInitialGuide();
        });
      });

      const chips = historyBox.createDiv({ cls: "oes-history-chips" });
      for (const query of history) {
        const chip = chips.createEl("button", {
          cls: "oes-history-chip",
          text: query,
          attr: { type: "button", title: `「${query}」で再検索` },
        });
        chip.addEventListener("click", () => {
          this.setQueryAndSearch(query);
        });
      }
    }

    const guide = this.resultsEl.createDiv({ cls: "oes-empty-state" });
    guide.createDiv({
      cls: "oes-empty-title",
      text: "同じ段落に含まれる複数単語・音声から近い内容を検索",
    });
    const list = guide.createEl("ul", { cls: "oes-guide-list" });
    list.createEl("li", {
      text: "スペース長押し / マイク : 音声文字起こし → AI 関連検索・質問（CLI または API）",
    });
    list.createEl("li", {
      text: "文章を入力して AI ボタン / Shift+Enter : AI で関連段落を検索して質問・追加質問",
    });
    list.createEl("li", {
      text: "単語A 単語B : 語順を問わず同じ段落に両方を含む",
    });
    list.createEl("li", {
      text: "-除外語 : 指定した単語を含む段落を除外",
    });
    list.createEl("li", {
      text: '"完全一致" : 空白を含むフレーズをそのまま検索',
    });
    list.createEl("li", {
      text: "↓ / ↑ + Enter : キーボード操作ですぐに該当行へ移動",
    });
  }

  private renderExcludeOnlyWarning(): void {
    this.statusTextEl?.setText("検索条件を確認してください");
    this.toggleAllBtnEl?.addClass("oes-is-hidden");
    this.resetRenderedLists();

    if (!this.resultsEl) {
      return;
    }
    this.resultsEl.empty();

    const box = this.resultsEl.createDiv({ cls: "oes-warning-state" });
    box.createDiv({
      cls: "oes-empty-title",
      text: "含めたい単語を1つ以上入力してください",
    });
    box.createDiv({
      cls: "oes-empty-desc",
      text: "除外条件（-単語）のみの検索は無効です。例: 検索 -モバイル",
    });
  }

  private renderErrorState(): void {
    this.statusTextEl?.setText("エラーが発生しました");
    this.toggleAllBtnEl?.addClass("oes-is-hidden");
    this.resetRenderedLists();

    if (!this.resultsEl) {
      return;
    }
    this.resultsEl.empty();

    const box = this.resultsEl.createDiv({ cls: "oes-warning-state" });
    box.createDiv({
      cls: "oes-empty-title",
      text: "検索処理中にエラーが発生しました",
    });
    box.createDiv({
      cls: "oes-empty-desc",
      text: "開発者コンソールで詳細を確認し、再度検索をお試しください。",
    });
  }

  private buildPassagesFromResponse(
    response: SearchResponse | null
  ): AiContextPassage[] {
    if (!response) {
      return [];
    }
    const passages: AiContextPassage[] = [];
    for (const group of response.groups) {
      for (const match of group.matches) {
        if (passages.length >= 16) {
          return passages;
        }
        passages.push({
          citationIndex: passages.length + 1,
          filePath: match.filePath,
          fileName: group.fileName,
          startLine: match.startLine,
          endLine: match.endLine,
          heading: match.heading,
          text: match.snippet,
          snippet: match.snippet,
          similarityScore: match.similarityScore ?? 70,
          aiReason: match.aiReason,
        });
      }
    }
    return passages;
  }

  private renderTextWithCitations(
    container: HTMLElement,
    text: string,
    passages: readonly AiContextPassage[]
  ): void {
    const passageByIndex = new Map<number, AiContextPassage>();
    for (const p of passages) {
      passageByIndex.set(p.citationIndex, p);
    }

    const citationRe = /\[(\d+)\]/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = citationRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        container.appendText(text.slice(lastIndex, match.index));
      }
      const num = Number.parseInt(match[1] ?? "", 10);
      const passage = passageByIndex.get(num);
      if (passage) {
        const citeBtn = container.createEl("button", {
          cls: "oes-citation-link",
          text: `[${num}]`,
          attr: {
            type: "button",
            title: `${passage.filePath} (L${passage.startLine + 1}) へ移動`,
          },
        });
        citeBtn.addEventListener("click", (evt: MouseEvent) => {
          void this.openMatch(
            {
              filePath: passage.filePath,
              startLine: passage.startLine,
              endLine: passage.endLine,
              snippet: passage.snippet,
              highlightRanges: [],
              heading: passage.heading,
            },
            evt
          );
        });
      } else {
        container.appendText(match[0]);
      }
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      container.appendText(text.slice(lastIndex));
    }
  }

  private renderAiAssistantPanel(parent: HTMLElement): void {
    const settings = this.voiceBridge.getSettings();
    const session = this.activeAiSession;

    // AI セッションがない場合でも、Gemini AI が有効なら表示中の検索結果へ即質問できるコンパクト入力欄を出す
    if (!session) {
      if (!settings.geminiSearchEnabled) {
        return;
      }
      const quickBar = parent.createDiv({ cls: "oes-qa-quick-bar" });
      const iconEl = quickBar.createSpan({ cls: "oes-qa-quick-icon" });
      setIcon(iconEl, "sparkles");
      const modelBadge = getAiBackendBadgeLabel(settings);
      const quickInput = quickBar.createEl("input", {
        type: "text",
        cls: "oes-qa-input",
        attr: {
          placeholder: `この結果について ${modelBadge} に質問する...`,
          "aria-label": "検索結果について AI に質問する",
        },
      });
      const sendBtn = quickBar.createEl("button", {
        cls: "oes-qa-send-btn",
        text: "質問",
        attr: { type: "button" },
      });

      let composing = false;
      quickInput.addEventListener("compositionstart", () => {
        composing = true;
      });
      quickInput.addEventListener("compositionend", () => {
        composing = false;
      });
      const triggerQuickAsk = () => {
        const q = quickInput.value.trim();
        if (!q) {
          return;
        }
        quickInput.value = "";
        void this.submitFollowUpQuestion(q);
      };
      quickInput.addEventListener("keydown", (evt: KeyboardEvent) => {
        if (evt.key === "Enter" && !composing && !evt.isComposing) {
          evt.preventDefault();
          triggerQuickAsk();
        }
      });
      sendBtn.addEventListener("click", triggerQuickAsk);
      return;
    }

    const panel = parent.createDiv({ cls: "oes-ai-panel" });

    const header = panel.createDiv({ cls: "oes-ai-panel-header" });
    const titleWrap = header.createDiv({ cls: "oes-ai-panel-title-wrap" });
    const iconEl = titleWrap.createSpan({ cls: "oes-ai-panel-icon" });
    setIcon(iconEl, "sparkles");
    titleWrap.createSpan({
      cls: "oes-ai-panel-title",
      text: "AI 関連回答・質問",
    });
    titleWrap.createSpan({
      cls: "oes-ai-model-badge",
      text: session.model,
    });

    const headerActions = header.createDiv({ cls: "oes-ai-panel-actions" });
    const toggleBtn = headerActions.createEl("button", {
      cls: "oes-ai-panel-btn",
      attr: {
        type: "button",
        title: session.collapsed ? "展開" : "折りたたむ",
        "aria-label": session.collapsed ? "AI回答を展開" : "AI回答を折りたたむ",
      },
    });
    setIcon(toggleBtn, session.collapsed ? "chevron-down" : "chevron-up");
    toggleBtn.addEventListener("click", () => {
      session.collapsed = !session.collapsed;
      this.refreshAiPanelHost();
    });

    const closeBtn = headerActions.createEl("button", {
      cls: "oes-ai-panel-btn",
      attr: {
        type: "button",
        title: "AIパネルを閉じる",
        "aria-label": "AIパネルを閉じる",
      },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => {
      this.activeAiSession = null;
      this.qaRequestId++;
      this.refreshAiPanelHost();
    });

    if (session.collapsed) {
      return;
    }

    const body = panel.createDiv({ cls: "oes-ai-panel-body" });

    if (session.summaryAnswer) {
      const summaryEl = body.createDiv({ cls: "oes-ai-answer" });
      this.renderTextWithCitations(
        summaryEl,
        session.summaryAnswer,
        session.passages
      );
    }

    if (session.qaHistory.length > 0) {
      const thread = body.createDiv({ cls: "oes-qa-thread" });
      for (const turn of session.qaHistory) {
        const turnEl = thread.createDiv({ cls: "oes-qa-turn" });
        const qEl = turnEl.createDiv({ cls: "oes-qa-question" });
        qEl.createSpan({ cls: "oes-qa-role-q", text: "Q" });
        qEl.createSpan({ text: turn.question });

        const aEl = turnEl.createDiv({ cls: "oes-qa-answer" });
        this.renderTextWithCitations(aEl, turn.answer, session.passages);
      }
    }

    if (session.isAsking) {
      const loadingRow = body.createDiv({ cls: "oes-qa-loading" });
      const spinEl = loadingRow.createSpan({ cls: "oes-voice-spinner" });
      setIcon(spinEl, "loader-2");
      loadingRow.createSpan({
        text: `${session.model} がノートを参照して回答中...`,
      });
    }

    if (session.error) {
      const errEl = body.createDiv({ cls: "oes-qa-error" });
      errEl.createSpan({ text: session.error });
    }

    const form = body.createDiv({ cls: "oes-qa-form" });
    const qaInput = form.createEl("input", {
      type: "text",
      cls: "oes-qa-input",
      attr: {
        placeholder: "追加で質問する (Enterで送信)",
        "aria-label": "追加の質問を入力",
      },
    });
    qaInput.disabled = session.isAsking;

    const sendBtn = form.createEl("button", {
      cls: "oes-qa-send-btn",
      text: "質問",
      attr: { type: "button" },
    });
    sendBtn.disabled = session.isAsking;

    let qaComposing = false;
    qaInput.addEventListener("compositionstart", () => {
      qaComposing = true;
    });
    qaInput.addEventListener("compositionend", () => {
      qaComposing = false;
    });

    const submit = () => {
      const q = qaInput.value.trim();
      if (!q || session.isAsking) {
        return;
      }
      qaInput.value = "";
      void this.submitFollowUpQuestion(q);
    };

    qaInput.addEventListener("keydown", (evt: KeyboardEvent) => {
      if (evt.key === "Enter" && !qaComposing && !evt.isComposing) {
        evt.preventDefault();
        submit();
      }
    });
    sendBtn.addEventListener("click", submit);
  }

  private refreshAiPanelHost(): void {
    if (this.activeVoiceContext && this.voiceAiThreadEl) {
      this.renderVoiceAiThread();
    }
    if (!this.aiPanelHostEl) {
      return;
    }
    this.aiPanelHostEl.empty();
    this.renderAiAssistantPanel(this.aiPanelHostEl);
  }

  private async askDirectOnVoiceTranscript(): Promise<void> {
    const transcript = this.activeVoiceContext?.transcript.trim() ?? "";
    if (!transcript) {
      return;
    }

    const settings = this.voiceBridge.getSettings();
    const configErr = validateAiSettings(settings);
    if (configErr) {
      this.voiceErrorBanner = {
        message: configErr.message,
        needsSettings: configErr.needsSettings,
      };
      this.updateVoiceUi();
      return;
    }

    const configuredLabel = getAiBackendBadgeLabel(settings);
    if (!this.activeAiSession) {
      this.activeAiSession = {
        model: configuredLabel,
        initialQuery: transcript,
        summaryAnswer: "",
        passages: this.buildPassagesFromResponse(this.lastSearchResponse),
        qaHistory: [],
        isAsking: false,
        error: null,
        collapsed: false,
      };
    }

    const session = this.activeAiSession;
    const reqId = ++this.qaRequestId;
    const controller = this.resetAiAbortController();
    session.model = configuredLabel;
    session.isAsking = true;
    session.error = null;
    session.collapsed = false;
    this.refreshAiPanelHost();

    try {
      const documents = await this.paragraphIndex.getDocuments();
      if (reqId !== this.qaRequestId || this.activeAiSession !== session) {
        return;
      }

      const outcome = await askDirectQuestionWithGemini(
        transcript,
        session.passages,
        documents,
        settings,
        obsidianHttpRequest,
        {
          pathFilter: this.buildPathFilter(),
          signal: controller.signal,
        }
      );
      if (this.aiAbortController === controller) {
        this.aiAbortController = null;
      }
      if (reqId !== this.qaRequestId || this.activeAiSession !== session) {
        return;
      }

      session.model = formatUsedModelLabel(
        outcome.usedModel,
        configuredLabel,
        settings.aiBackend === "gemini-api"
      );
      session.passages = outcome.contextPassages;
      session.summaryAnswer = outcome.answer;
      session.isAsking = false;
      session.error = null;
      this.refreshAiPanelHost();
    } catch (err) {
      if (this.aiAbortController === controller) {
        this.aiAbortController = null;
      }
      if (reqId !== this.qaRequestId || this.activeAiSession !== session) {
        return;
      }
      session.isAsking = false;
      if (err instanceof VoiceError && err.code === "cancelled") {
        session.error = null;
        this.refreshAiPanelHost();
        return;
      }
      if (err instanceof VoiceError && err.needsSettings) {
        this.voiceErrorBanner = {
          message: err.message,
          needsSettings: true,
        };
        this.updateVoiceUi();
      }
      session.error =
        err instanceof Error ? err.message : "AI への質問に失敗しました。";
      this.refreshAiPanelHost();
    }
  }

  private async submitFollowUpQuestion(question: string): Promise<void> {
    const cleaned = question.replace(/\s+/g, " ").trim();
    if (!cleaned) {
      return;
    }

    const settings = this.voiceBridge.getSettings();
    const configErr = validateAiSettings(settings);
    if (configErr) {
      this.voiceErrorBanner = {
        message: configErr.message,
        needsSettings: configErr.needsSettings,
      };
      this.updateVoiceUi();
      return;
    }

    const configuredLabel = getAiBackendBadgeLabel(settings);
    if (!this.activeAiSession) {
      const initialPassages = this.buildPassagesFromResponse(
        this.lastSearchResponse
      );
      this.activeAiSession = {
        model: configuredLabel,
        initialQuery:
          this.activeVoiceContext?.transcript ??
          this.inputEl?.value.trim() ??
          "",
        summaryAnswer: "",
        passages: initialPassages,
        qaHistory: [],
        isAsking: false,
        error: null,
        collapsed: false,
      };
    }

    const session = this.activeAiSession;
    const reqId = ++this.qaRequestId;
    const controller = this.resetAiAbortController();
    session.isAsking = true;
    session.error = null;
    session.collapsed = false;
    this.refreshAiPanelHost();

    try {
      const documents = await this.paragraphIndex.getDocuments();
      if (reqId !== this.qaRequestId || this.activeAiSession !== session) {
        return;
      }

      const outcome = await askFollowUpQuestionWithGemini(
        cleaned,
        session.passages,
        session.qaHistory,
        documents,
        settings,
        obsidianHttpRequest,
        {
          pathFilter: this.buildPathFilter(),
          initialContextText:
            this.activeVoiceContext?.transcript ?? session.initialQuery,
          signal: controller.signal,
        }
      );
      if (this.aiAbortController === controller) {
        this.aiAbortController = null;
      }
      if (reqId !== this.qaRequestId || this.activeAiSession !== session) {
        return;
      }

      session.model = formatUsedModelLabel(
        outcome.usedModel,
        configuredLabel,
        settings.aiBackend === "gemini-api"
      );
      session.passages = outcome.contextPassages;
      session.qaHistory.push({ question: cleaned, answer: outcome.answer });
      session.isAsking = false;
      session.error = null;
      this.refreshAiPanelHost();
    } catch (err) {
      if (this.aiAbortController === controller) {
        this.aiAbortController = null;
      }
      if (reqId !== this.qaRequestId || this.activeAiSession !== session) {
        return;
      }
      session.isAsking = false;
      if (err instanceof VoiceError && err.code === "cancelled") {
        session.error = null;
        this.refreshAiPanelHost();
        return;
      }
      if (err instanceof VoiceError && err.needsSettings) {
        this.voiceErrorBanner = {
          message: err.message,
          needsSettings: true,
        };
        this.updateVoiceUi();
      }
      session.error =
        err instanceof Error ? err.message : "質問の処理に失敗しました。";
      this.refreshAiPanelHost();
    }
  }

  private renderSearchResults(
    response: SearchResponse,
    opts?: { aiPowered?: boolean }
  ): void {
    if (!this.resultsEl || !this.statusTextEl) {
      return;
    }

    this.lastSearchResponse = response;
    this.resetRenderedLists();
    this.resultsEl.empty();

    if (response.totalMatchingParagraphs === 0) {
      this.statusTextEl.setText(
        this.activeVoiceContext ? "関連文: 0件ヒット" : "0件ヒット"
      );
      this.toggleAllBtnEl?.addClass("oes-is-hidden");

      if (this.activeAiSession && !this.activeVoiceContext) {
        this.aiPanelHostEl = this.resultsEl.createDiv({
          cls: "oes-ai-panel-host",
        });
        this.renderAiAssistantPanel(this.aiPanelHostEl);
      } else {
        this.aiPanelHostEl = null;
      }

      const empty = this.resultsEl.createDiv({ cls: "oes-empty-state" });
      if (this.searchScope !== "vault" && !this.app.workspace.getActiveFile()) {
        empty.createDiv({
          cls: "oes-empty-title",
          text: "対象のアクティブなノートがありません",
        });
        empty.createDiv({
          cls: "oes-empty-desc",
          text: "ノートを開くか、検索範囲を「すべて」に切り替えてください。",
        });
        return;
      }

      empty.createDiv({
        cls: "oes-empty-title",
        text: this.activeVoiceContext
          ? "関連文が見つかりませんでした"
          : "一致する段落が見つかりませんでした",
      });
      empty.createDiv({
        cls: "oes-empty-desc",
        text:
          this.searchMode === "exact" && this.currentIncludeCount >= 2
            ? "すべての語を含む段落がありません。類似検索や AI 検索に切り替えると、近い内容の段落を探せます。"
            : "上の「この文を直接 AI に聞く」を使うか、キーワード・検索範囲を見直してみてください。",
      });

      const emptyActions = empty.createDiv({ cls: "oes-empty-actions" });
      if (this.searchMode === "exact" && this.currentIncludeCount >= 2) {
        const switchBtn = emptyActions.createEl("button", {
          cls: "oes-fallback-similar-btn",
          text: "類似検索で探す",
          attr: { type: "button" },
        });
        switchBtn.addEventListener("click", () => {
          this.searchMode = "similar";
          this.updateControlStates();
          void this.executeSearch();
        });
      }

      const settings = this.voiceBridge.getSettings();
      const rawQuery = this.inputEl?.value.trim() ?? "";
      if (
        settings.geminiSearchEnabled &&
        rawQuery.length > 0 &&
        !opts?.aiPowered &&
        !this.activeVoiceContext
      ) {
        const aiBtn = emptyActions.createEl("button", {
          cls: "oes-fallback-ai-btn",
          text: `AI (${getAiBackendBadgeLabel(settings)}) で関連文章を探す`,
          attr: { type: "button" },
        });
        aiBtn.addEventListener("click", () => {
          void this.runAiSearchForText(rawQuery);
        });
      }
      return;
    }

    const prefix = this.activeVoiceContext
      ? "関連文: "
      : opts?.aiPowered
        ? "AI検索: "
        : response.mode === "similar"
          ? "類似検索: "
          : "";
    const baseSummary = `${prefix}${response.totalMatchingFiles}ノート / ${response.totalMatchingParagraphs}段落ヒット`;
    this.statusTextEl.setText(
      response.isTruncated
        ? `${baseSummary}（上位${response.displayedParagraphs}件表示）`
        : baseSummary
    );
    this.toggleAllBtnEl?.removeClass("oes-is-hidden");

    if (this.activeVoiceContext) {
      this.aiPanelHostEl = null;
    } else {
      this.aiPanelHostEl = this.resultsEl.createDiv({ cls: "oes-ai-panel-host" });
      this.renderAiAssistantPanel(this.aiPanelHostEl);
    }

    const activeFilePath = this.app.workspace.getActiveFile()?.path ?? null;
    let renderedMath = false;
    for (const group of response.groups) {
      if (this.renderFileGroup(this.resultsEl, group, activeFilePath)) {
        renderedMath = true;
      }
    }
    if (renderedMath && this.mathJaxReady) {
      void finishRenderMath();
    }
  }

  private renderFileGroup(
    parent: HTMLElement,
    group: FileSearchGroup,
    activeFilePath: string | null
  ): boolean {
    const isCollapsed = this.collapsedFiles.has(group.filePath);
    const isActiveFile = activeFilePath === group.filePath;
    const groupEl = parent.createDiv({
      cls: `oes-file-group${isCollapsed ? " is-collapsed" : ""}${
        isActiveFile ? " is-active-file" : ""
      }`,
    });

    const headerBtn = groupEl.createEl("button", {
      cls: "oes-file-header",
      attr: {
        type: "button",
        "aria-expanded": String(!isCollapsed),
      },
    });

    const chevronEl = headerBtn.createSpan({ cls: "oes-chevron" });
    setIcon(chevronEl, isCollapsed ? "chevron-right" : "chevron-down");

    const titleWrap = headerBtn.createSpan({ cls: "oes-file-title-wrap" });
    titleWrap.createSpan({ cls: "oes-file-name", text: group.fileName });
    const activeBadgeEl = titleWrap.createSpan({
      cls: `oes-active-badge${isActiveFile ? "" : " oes-is-hidden"}`,
      text: "表示中",
    });
    const folder = getParentFolder(group.filePath);
    if (folder.length > 0) {
      titleWrap.createSpan({ cls: "oes-file-folder", text: folder });
    }

    headerBtn.createSpan({
      cls: "oes-file-count",
      text: String(group.totalMatchesInFile),
    });

    const groupEntry: RenderedGroupEntry = {
      filePath: group.filePath,
      groupEl,
      headerBtn,
      chevronEl,
      activeBadgeEl,
    };
    this.renderedGroups.push(groupEntry);

    const matchesEl = groupEl.createDiv({ cls: "oes-match-list" });
    let renderedMath = false;
    for (const match of group.matches) {
      if (this.renderMatchItem(matchesEl, match, group.filePath)) {
        renderedMath = true;
      }
    }

    headerBtn.addEventListener("click", () => {
      const nextCollapsed = !this.collapsedFiles.has(group.filePath);
      this.applyGroupCollapsedState(groupEntry, nextCollapsed);
      this.clearSelectionHighlight();
    });

    return renderedMath;
  }

  private applyGroupCollapsedState(
    entry: RenderedGroupEntry,
    collapsed: boolean
  ): void {
    if (collapsed) {
      this.collapsedFiles.add(entry.filePath);
    } else {
      this.collapsedFiles.delete(entry.filePath);
    }
    entry.groupEl.toggleClass("is-collapsed", collapsed);
    entry.headerBtn.setAttribute("aria-expanded", String(!collapsed));
    entry.chevronEl.empty();
    setIcon(entry.chevronEl, collapsed ? "chevron-right" : "chevron-down");
  }

  private renderMatchItem(
    parent: HTMLElement,
    match: ParagraphMatch,
    groupPath: string
  ): boolean {
    const itemEl = parent.createDiv({
      cls: "oes-match-item",
      attr: {
        role: "button",
        tabindex: "0",
        title: `${match.filePath} (${match.startLine + 1}行目)`,
      },
    });

    let renderedMath = false;

    if (match.heading || match.similarityScore !== undefined) {
      const metaRow = itemEl.createDiv({ cls: "oes-match-meta" });

      if (match.heading) {
        const headingEl = metaRow.createSpan({ cls: "oes-heading-badge" });
        headingEl.appendText("§ ");
        if (
          renderRichText(
            headingEl,
            match.heading,
            match.headingHighlightRanges ?? [],
            this.mathJaxReady
          )
        ) {
          renderedMath = true;
        }
      }

      if (match.similarityScore !== undefined) {
        const scoreWrap = metaRow.createSpan({ cls: "oes-similarity-badges" });
        scoreWrap.createSpan({
          cls: `oes-score-badge${
            match.similarityScore >= 70 ? " is-high" : ""
          }`,
          text: `関連度 ${match.similarityScore}%`,
        });
        if (
          match.matchedKeywords &&
          match.matchedKeywords.length > 0 &&
          this.currentIncludeCount > 1
        ) {
          scoreWrap.createSpan({
            cls: "oes-matched-count-badge",
            text: `${match.matchedKeywords.length}/${this.currentIncludeCount}語`,
            attr: {
              title: `一致語: ${match.matchedKeywords.join(", ")}`,
            },
          });
        }
      }
    }

    if (match.aiReason) {
      itemEl.createDiv({
        cls: "oes-ai-reason",
        text: match.aiReason,
      });
    }

    const contentRow = itemEl.createDiv({ cls: "oes-match-row" });
    if (match.citationIndex !== undefined) {
      contentRow.createSpan({
        cls: "oes-citation-badge",
        text: `[${match.citationIndex}]`,
      });
    }
    contentRow.createSpan({
      cls: "oes-line-badge",
      text: `L${match.startLine + 1}`,
    });

    const snippetEl = contentRow.createSpan({ cls: "oes-match-snippet" });
    if (
      renderRichText(
        snippetEl,
        match.snippet,
        match.highlightRanges,
        this.mathJaxReady
      )
    ) {
      renderedMath = true;
    }

    this.renderedEntries.push({ el: itemEl, match, groupPath });

    itemEl.addEventListener("click", (evt: MouseEvent) => {
      this.selectRenderedEntry(itemEl);
      void this.openMatch(match, evt);
    });

    itemEl.addEventListener("auxclick", (evt: MouseEvent) => {
      if (evt.button === 1) {
        evt.preventDefault();
        this.selectRenderedEntry(itemEl);
        void this.openMatch(match, evt);
      }
    });

    itemEl.addEventListener("keydown", (evt: KeyboardEvent) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
        this.selectRenderedEntry(itemEl);
        void this.openMatch(match, evt);
      }
    });

    return renderedMath;
  }

  private selectRenderedEntry(targetEl: HTMLElement): void {
    this.clearSelectionHighlight();
    const visible = this.getVisibleEntries();
    const idx = visible.findIndex((entry) => entry.el === targetEl);
    if (idx !== -1) {
      this.selectedVisibleIndex = idx;
      targetEl.addClass("is-selected");
    }
  }

  private toggleCollapseAll(): void {
    if (this.renderedGroups.length === 0) {
      return;
    }
    const allCollapsed = this.renderedGroups.every((g) =>
      this.collapsedFiles.has(g.filePath)
    );
    const nextCollapsed = !allCollapsed;
    for (const group of this.renderedGroups) {
      this.applyGroupCollapsedState(group, nextCollapsed);
    }
    this.clearSelectionHighlight();
  }

  private async openMatch(
    match: ParagraphMatch,
    evt: MouseEvent | KeyboardEvent
  ): Promise<void> {
    const rawQuery = this.inputEl?.value ?? "";
    if (rawQuery.trim().length > 0) {
      void this.historyStore.addHistory(rawQuery);
    }

    const target = this.app.vault.getAbstractFileByPath(match.filePath);
    if (!(target instanceof TFile)) {
      new Notice("対象ファイルが見つかりませんでした。");
      return;
    }

    const mod = Keymap.isModEvent(evt);
    let leaf: WorkspaceLeaf | null = mod
      ? this.app.workspace.getLeaf(mod)
      : this.app.workspace.getLeaf(false);

    if (!leaf || leaf === this.leaf) {
      leaf =
        this.app.workspace.getMostRecentLeaf() ??
        this.app.workspace.getLeaf("tab");
    }

    await leaf.openFile(target, {
      active: true,
      eState: { line: match.startLine },
    });

    const view = leaf.view;
    if (view instanceof MarkdownView) {
      view.editor.setCursor({ line: match.startLine, ch: 0 });
      view.editor.scrollIntoView(
        {
          from: { line: match.startLine, ch: 0 },
          to: { line: match.startLine, ch: 0 },
        },
        true
      );
    }
  }
}
