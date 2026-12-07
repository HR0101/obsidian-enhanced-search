import { MarkdownView, Plugin, TFile } from "obsidian";
import {
  DEFAULT_VOICE_SETTINGS,
  EnhancedSearchSettingTab,
  sanitizeVoiceSettings,
  type VoiceSearchSettings,
  type VoiceSettingsHost,
} from "./settings";
import {
  EnhancedSearchView,
  VIEW_TYPE_ENHANCED_SEARCH,
  type SearchHistoryStore,
  type VoiceSearchBridge,
} from "./ui/searchView";
import {
  EnhancedTerminalView,
  VIEW_TYPE_ENHANCED_TERMINAL,
} from "./ui/terminalView";
import { ParagraphIndex } from "./vault/paragraphIndex";

interface EnhancedSearchPluginData {
  searchHistory?: string[];
  voiceSettings?: Partial<VoiceSearchSettings>;
}

const MAX_HISTORY_ITEMS = 6;
const MAX_HISTORY_QUERY_LENGTH = 120;

export default class EnhancedSearchPlugin
  extends Plugin
  implements VoiceSettingsHost
{
  private paragraphIndex!: ParagraphIndex<TFile>;
  private searchHistory: string[] = [];
  private voiceSettings: VoiceSearchSettings = { ...DEFAULT_VOICE_SETTINGS };

  private readonly historyStore: SearchHistoryStore = {
    getHistory: () => this.searchHistory,
    addHistory: async (query: string) => {
      const trimmed = query.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_HISTORY_QUERY_LENGTH
      ) {
        return;
      }
      const next = [
        trimmed,
        ...this.searchHistory.filter((item) => item !== trimmed),
      ].slice(0, MAX_HISTORY_ITEMS);
      if (
        next.length === this.searchHistory.length &&
        next.every((v, i) => v === this.searchHistory[i])
      ) {
        return;
      }
      this.searchHistory = next;
      await this.persistData();
    },
    clearHistory: async () => {
      if (this.searchHistory.length === 0) {
        return;
      }
      this.searchHistory = [];
      await this.persistData();
    },
  };

  private readonly voiceBridge: VoiceSearchBridge = {
    getSettings: () => this.getVoiceSettings(),
    openSettings: () => this.openPluginSettings(),
    openTerminal: (initialCommand?: string) => {
      void this.activateTerminalView({ initialCommand });
    },
  };

  getVoiceSettings(): VoiceSearchSettings {
    return this.voiceSettings;
  }

  async updateVoiceSettings(
    partial: Partial<VoiceSearchSettings>
  ): Promise<void> {
    this.voiceSettings = sanitizeVoiceSettings({
      ...this.voiceSettings,
      ...partial,
    });
    await this.persistData();
  }

  async onload(): Promise<void> {
    await this.loadPluginData();
    this.paragraphIndex = new ParagraphIndex<TFile>(this.app.vault);

    this.registerView(
      VIEW_TYPE_ENHANCED_SEARCH,
      (leaf) =>
        new EnhancedSearchView(
          leaf,
          this.paragraphIndex,
          this.historyStore,
          this.voiceBridge
        )
    );

    this.registerView(
      VIEW_TYPE_ENHANCED_TERMINAL,
      (leaf) => new EnhancedTerminalView(leaf)
    );

    this.addSettingTab(new EnhancedSearchSettingTab(this.app, this));

    this.addRibbonIcon("search", "Enhanced Paragraph Search", () => {
      void this.activateView();
    });

    this.addRibbonIcon("terminal", "Open Terminal", () => {
      void this.activateTerminalView();
    });

    this.addCommand({
      id: "open-enhanced-paragraph-search",
      name: "Open Enhanced Paragraph Search",
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: "open-obsidian-terminal",
      name: "Open Terminal",
      callback: () => {
        void this.activateTerminalView();
      },
    });

    this.addCommand({
      id: "open-obsidian-terminal-new",
      name: "Open New Terminal Tab",
      callback: () => {
        void this.activateTerminalView({ forceNew: true });
      },
    });

    this.addCommand({
      id: "open-claude-code-terminal",
      name: "Open Claude Code in Terminal",
      callback: () => {
        void this.activateTerminalView({ initialCommand: "claude" });
      },
    });

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        this.paragraphIndex.handleCreate(file);
      })
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        this.paragraphIndex.handleModify(file);
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.paragraphIndex.handleDelete(file);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.paragraphIndex.handleRename(file, oldPath);
      })
    );
  }

  onunload(): void {
    this.paragraphIndex.clear();
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    const selectedText = this.getActiveEditorSelection();

    let leaf = workspace.getLeavesOfType(VIEW_TYPE_ENHANCED_SEARCH)[0] ?? null;
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      leaf = rightLeaf ?? workspace.getLeaf("split");
      await leaf.setViewState({
        type: VIEW_TYPE_ENHANCED_SEARCH,
        active: true,
      });
    }

    await workspace.revealLeaf(leaf);
    if (leaf.view instanceof EnhancedSearchView) {
      if (selectedText.length > 0) {
        leaf.view.setQueryAndSearch(selectedText);
      } else {
        leaf.view.focusInput();
      }
    }
  }

  async activateTerminalView(options?: {
    forceNew?: boolean;
    initialCommand?: string;
  }): Promise<void> {
    const { workspace } = this.app;

    const existingLeaves = workspace.getLeavesOfType(
      VIEW_TYPE_ENHANCED_TERMINAL
    );
    let leaf = !options?.forceNew
      ? existingLeaves.find((item) => {
          const root = item.getRoot();
          return root === workspace.rightSplit || root === workspace.leftSplit;
        }) ?? null
      : null;

    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      leaf = rightLeaf ?? workspace.getLeaf("split");
      await leaf.setViewState({
        type: VIEW_TYPE_ENHANCED_TERMINAL,
        active: true,
      });
    }

    await workspace.revealLeaf(leaf);
    if (leaf.view instanceof EnhancedTerminalView) {
      if (options?.initialCommand) {
        leaf.view.runCommand(options.initialCommand);
      } else {
        leaf.view.focusTerminal();
      }
    }
  }

  private openPluginSettings(): void {
    const settingManager = (
      this.app as unknown as {
        setting?: {
          open?: () => void;
          openTabById?: (id: string) => void;
        };
      }
    ).setting;
    settingManager?.open?.();
    settingManager?.openTabById?.(this.manifest.id);
  }

  private getActiveEditorSelection(): string {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const raw = activeView?.editor.getSelection() ?? "";
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (
      normalized.length === 0 ||
      normalized.length > MAX_HISTORY_QUERY_LENGTH
    ) {
      return "";
    }
    return normalized;
  }

  private async loadPluginData(): Promise<void> {
    const data = (await this.loadData()) as EnhancedSearchPluginData | null;
    if (Array.isArray(data?.searchHistory)) {
      this.searchHistory = data.searchHistory
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(
          (item) =>
            item.length > 0 && item.length <= MAX_HISTORY_QUERY_LENGTH
        )
        .slice(0, MAX_HISTORY_ITEMS);
    }
    this.voiceSettings = sanitizeVoiceSettings(data?.voiceSettings);
  }

  private async persistData(): Promise<void> {
    const payload: EnhancedSearchPluginData = {
      searchHistory: this.searchHistory,
      voiceSettings: this.voiceSettings,
    };
    await this.saveData(payload);
  }
}
