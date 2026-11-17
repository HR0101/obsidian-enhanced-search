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
  setIcon,
} from "obsidian";
import { findMathSpans, splitSnippetWithMath } from "../core/mathSegments";
import { parseQuery } from "../core/queryParser";
import { searchDocuments } from "../core/searchEngine";
import type {
  FileSearchGroup,
  ParagraphMatch,
  PathFilterOptions,
  SearchResponse,
  SearchScope,
  SearchSortMode,
  TextRange,
} from "../core/types";
import type { ParagraphIndex } from "../vault/paragraphIndex";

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

  private inputEl: HTMLInputElement | null = null;
  private clearBtnEl: HTMLButtonElement | null = null;
  private searchScopeButtons = new Map<SearchScope, HTMLButtonElement>();
  private sortBtnEl: HTMLButtonElement | null = null;
  private sortLabelEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private toggleAllBtnEl: HTMLButtonElement | null = null;
  private resultsEl: HTMLElement | null = null;

  private debounceTimer: number | null = null;
  private loadingTimer: number | null = null;
  private currentSearchId = 0;
  private isComposing = false;
  private mathJaxReady = false;
  private mathJaxLoadPromise: Promise<void> | null = null;

  private searchScope: SearchScope = "vault";
  private sortBy: SearchSortMode = "relevance";
  private lastActiveFilePath: string | null = null;
  private readonly collapsedFiles = new Set<string>();

  private renderedEntries: RenderedMatchEntry[] = [];
  private renderedGroups: RenderedGroupEntry[] = [];
  private selectedVisibleIndex = -1;

  constructor(
    leaf: WorkspaceLeaf,
    paragraphIndex: ParagraphIndex<TFile>,
    historyStore: SearchHistoryStore
  ) {
    super(leaf);
    this.paragraphIndex = paragraphIndex;
    this.historyStore = historyStore;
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

  setQueryAndSearch(query: string): void {
    if (!this.inputEl) {
      return;
    }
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
    const inputWrapper = headerEl.createDiv({ cls: "oes-input-wrapper" });

    const searchIconEl = inputWrapper.createSpan({ cls: "oes-input-icon" });
    setIcon(searchIconEl, "search");

    this.inputEl = inputWrapper.createEl("input", {
      type: "text",
      cls: "oes-search-input",
      attr: {
        placeholder: '単語をスペース区切りで入力 (-除外 / "フレーズ")',
        "aria-label": "段落検索キーワード",
      },
    });

    this.clearBtnEl = inputWrapper.createEl("button", {
      cls: "oes-clear-btn oes-is-hidden",
      attr: {
        type: "button",
        "aria-label": "検索をクリア",
        title: "クリア (Esc)",
      },
    });
    setIcon(this.clearBtnEl, "x");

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

    this.sortBtnEl = controlsBar.createEl("button", {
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

    this.registerDomEvent(this.inputEl, "compositionstart", () => {
      this.isComposing = true;
    });

    this.registerDomEvent(this.inputEl, "compositionend", () => {
      this.isComposing = false;
      this.handleQueryChanged();
    });

    this.registerDomEvent(this.inputEl, "input", () => {
      this.updateClearButtonVisibility();
      if (!this.isComposing) {
        this.handleQueryChanged();
      }
    });

    this.registerDomEvent(this.inputEl, "keydown", (evt: KeyboardEvent) => {
      this.handleInputKeydown(evt);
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
    this.renderInitialGuide();
  }

  async onClose(): Promise<void> {
    this.clearTimers();
    this.currentSearchId++;
    this.renderedEntries = [];
    this.renderedGroups = [];
    this.searchScopeButtons.clear();
    this.contentEl.empty();
  }

  private handleInputKeydown(evt: KeyboardEvent): void {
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

    if (this.sortLabelEl) {
      this.sortLabelEl.setText(
        this.sortBy === "relevance" ? "一致順" : "新着順"
      );
    }
    if (this.sortBtnEl) {
      this.sortBtnEl.setAttribute(
        "title",
        this.sortBy === "relevance"
          ? "現在: 一致件数順（クリックで更新日時順へ切替）"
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
        maxResults: MAX_DISPLAY_RESULTS,
        maxSnippetLength: MAX_SNIPPET_LENGTH,
        sortBy: this.sortBy,
        pathFilter: this.buildPathFilter(),
      });

      if (this.responseContainsMath(response)) {
        await this.ensureMathJaxLoaded();
        if (searchId !== this.currentSearchId) {
          return;
        }
      }

      this.clearLoadingTimer();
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
      text: "同じ段落に含まれる複数単語を検索",
    });
    const list = guide.createEl("ul", { cls: "oes-guide-list" });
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

  private renderSearchResults(response: SearchResponse): void {
    if (!this.resultsEl || !this.statusTextEl) {
      return;
    }

    this.resetRenderedLists();

    if (response.totalMatchingParagraphs === 0) {
      this.statusTextEl.setText("0件ヒット");
      this.toggleAllBtnEl?.addClass("oes-is-hidden");
      this.resultsEl.empty();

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
        text: "一致する段落が見つかりませんでした",
      });
      empty.createDiv({
        cls: "oes-empty-desc",
        text: "単語数を減らすか、検索範囲・除外条件（-）を見直してみてください。",
      });
      return;
    }

    const baseSummary = `${response.totalMatchingFiles}ノート / ${response.totalMatchingParagraphs}段落ヒット`;
    this.statusTextEl.setText(
      response.isTruncated
        ? `${baseSummary}（上位${response.displayedParagraphs}件表示）`
        : baseSummary
    );
    this.toggleAllBtnEl?.removeClass("oes-is-hidden");

    const activeFilePath = this.app.workspace.getActiveFile()?.path ?? null;
    this.resultsEl.empty();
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

    if (match.heading) {
      const headingEl = itemEl.createDiv({ cls: "oes-heading-badge" });
      headingEl.appendText("§ ");
      if (renderRichText(headingEl, match.heading, [], this.mathJaxReady)) {
        renderedMath = true;
      }
    }

    const contentRow = itemEl.createDiv({ cls: "oes-match-row" });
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
