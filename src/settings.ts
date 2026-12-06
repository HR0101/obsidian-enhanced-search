import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import {
  DEFAULT_VOICE_SETTINGS,
  GEMINI_SEARCH_MODEL_PRESETS,
  GEMINI_TRANSCRIBE_MODEL_PRESETS,
  type ModelPreset,
  type VoiceProvider,
  type VoiceSearchSettings,
} from "./voice/voiceConfig";

export {
  DEFAULT_VOICE_SETTINGS,
  GEMINI_SEARCH_MODEL_PRESETS,
  GEMINI_TRANSCRIBE_MODEL_PRESETS,
  sanitizeVoiceSettings,
  type ModelPreset,
  type VoiceProvider,
  type VoiceSearchSettings,
} from "./voice/voiceConfig";

const CUSTOM_MODEL_OPTION = "__custom__";

export interface VoiceSettingsHost extends Plugin {
  getVoiceSettings(): VoiceSearchSettings;
  updateVoiceSettings(partial: Partial<VoiceSearchSettings>): Promise<void>;
}

export class EnhancedSearchSettingTab extends PluginSettingTab {
  private readonly host: VoiceSettingsHost;

  constructor(app: App, plugin: VoiceSettingsHost) {
    super(app, plugin);
    this.host = plugin;
  }

  private renderModelSelector(
    containerEl: HTMLElement,
    options: {
      name: string;
      desc: string;
      presets: readonly ModelPreset[];
      currentValue: string;
      defaultValue: string;
      onSave: (model: string) => Promise<void>;
    }
  ): void {
    const isPreset = options.presets.some((p) => p.id === options.currentValue);
    const showCustom = !isPreset || this.customModeKeys.has(options.name);

    new Setting(containerEl)
      .setName(options.name)
      .setDesc(options.desc)
      .addDropdown((dropdown) => {
        for (const preset of options.presets) {
          dropdown.addOption(preset.id, preset.label);
        }
        dropdown.addOption(CUSTOM_MODEL_OPTION, "カスタム（自由入力）");
        dropdown
          .setValue(showCustom ? CUSTOM_MODEL_OPTION : options.currentValue)
          .onChange(async (value) => {
            if (value === CUSTOM_MODEL_OPTION) {
              this.customModeKeys.add(options.name);
              this.display();
              return;
            }
            this.customModeKeys.delete(options.name);
            await options.onSave(value);
            this.display();
          });
      });

    if (showCustom) {
      new Setting(containerEl)
        .setName(`${options.name}（カスタム ID）`)
        .setDesc("任意のモデル ID を直接指定できます。")
        .addText((text) => {
          text
            .setPlaceholder(options.defaultValue)
            .setValue(options.currentValue)
            .onChange(async (value) => {
              await options.onSave(value.trim() || options.defaultValue);
            });
        });
    }
  }

  private readonly customModeKeys = new Set<string>();

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const settings = this.host.getVoiceSettings();

    containerEl.createEl("h2", {
      text: `Enhanced Paragraph Search 設定 (v${this.host.manifest.version})`,
    });
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "通常のテキスト検索（完全AND / 類似）はローカルで完結します。音声検索または AI 関連検索・質問を実行した場合のみ、選択したプロバイダへデータを送信します。",
    });

    containerEl.createEl("h3", { text: "音声文字起こし設定" });

    new Setting(containerEl)
      .setName("音声認識プロバイダ")
      .setDesc("録音した音声をテキスト化するバックエンドを選択します。")
      .addDropdown((dropdown) => {
        dropdown
          .addOption("gemini", "Google Gemini API（推奨）")
          .addOption("openai", "OpenAI (Whisper / GPT-4o Transcribe)")
          .addOption("groq", "Groq (Whisper Large v3 Turbo)")
          .addOption(
            "local-whisper",
            "ローカルWhisperサーバー (OpenAI互換・オフライン可)"
          )
          .setValue(settings.provider)
          .onChange(async (value) => {
            await this.host.updateVoiceSettings({
              provider: value as VoiceProvider,
            });
            this.display();
          });
      });

    if (settings.provider === "gemini") {
      new Setting(containerEl)
        .setName("Gemini API キー")
        .setDesc(
          "Google AI Studio で発行した Gemini API キー（文字起こし・AI関連検索・質問応答で共用します）。"
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("AIza...")
            .setValue(settings.geminiApiKey)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({
                geminiApiKey: value.trim(),
              });
            });
        });

      this.renderModelSelector(containerEl, {
        name: "Gemini 音声文字起こしモデル",
        desc: "録音音声をテキスト化するモデルです。gemini-3.5-transcribe は Interactions API で高精度に文字起こしします。",
        presets: GEMINI_TRANSCRIBE_MODEL_PRESETS,
        currentValue: settings.geminiModel,
        defaultValue: DEFAULT_VOICE_SETTINGS.geminiModel,
        onSave: (model) => this.host.updateVoiceSettings({ geminiModel: model }),
      });
    } else if (settings.provider === "openai") {
      new Setting(containerEl)
        .setName("OpenAI API キー")
        .setDesc("OpenAI の API キー（sk-...）を入力します。")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("sk-...")
            .setValue(settings.openaiApiKey)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({
                openaiApiKey: value.trim(),
              });
            });
        });

      new Setting(containerEl)
        .setName("OpenAI 文字起こしモデル")
        .setDesc("例: gpt-4o-mini-transcribe, gpt-4o-transcribe, whisper-1")
        .addText((text) => {
          text
            .setPlaceholder(DEFAULT_VOICE_SETTINGS.openaiModel)
            .setValue(settings.openaiModel)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({
                openaiModel: value.trim() || DEFAULT_VOICE_SETTINGS.openaiModel,
              });
            });
        });
    } else if (settings.provider === "groq") {
      new Setting(containerEl)
        .setName("Groq API キー")
        .setDesc("Groq の API キー（gsk_...）を入力します。")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("gsk_...")
            .setValue(settings.groqApiKey)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({ groqApiKey: value.trim() });
            });
        });

      new Setting(containerEl)
        .setName("Groq 文字起こしモデル")
        .setDesc("例: whisper-large-v3-turbo, whisper-large-v3")
        .addText((text) => {
          text
            .setPlaceholder(DEFAULT_VOICE_SETTINGS.groqModel)
            .setValue(settings.groqModel)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({
                groqModel: value.trim() || DEFAULT_VOICE_SETTINGS.groqModel,
              });
            });
        });
    } else if (settings.provider === "local-whisper") {
      new Setting(containerEl)
        .setName("ローカルサーバー URL")
        .setDesc(
          "OpenAI互換の /v1/audio/transcriptions エンドポイント（whisper.cpp server / faster-whisper-server / mlx-whisper 等）。"
        )
        .addText((text) => {
          text
            .setPlaceholder(DEFAULT_VOICE_SETTINGS.localWhisperEndpoint)
            .setValue(settings.localWhisperEndpoint)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({
                localWhisperEndpoint:
                  value.trim() || DEFAULT_VOICE_SETTINGS.localWhisperEndpoint,
              });
            });
        });

      new Setting(containerEl)
        .setName("モデル名（任意）")
        .setDesc("サーバー側でモデル指定が必要な場合のみ入力します。")
        .addText((text) => {
          text
            .setPlaceholder(DEFAULT_VOICE_SETTINGS.localWhisperModel)
            .setValue(settings.localWhisperModel)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({
                localWhisperModel: value.trim(),
              });
            });
        });

      new Setting(containerEl)
        .setName("認証APIキー（任意）")
        .setDesc("ローカルサーバーが Bearer 認証を要求する場合のみ入力します。")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("不要なら空欄")
            .setValue(settings.localWhisperApiKey)
            .onChange(async (value) => {
              await this.host.updateVoiceSettings({
                localWhisperApiKey: value.trim(),
              });
            });
        });
    }

    containerEl.createEl("h3", { text: "AI 関連文章検索・質問応答設定" });

    new Setting(containerEl)
      .setName("Gemini による AI 関連文章検索・質問応答を有効化")
      .setDesc(
        "オンにすると、文字起こし後や AI 検索時に Gemini が同義語展開・意味的な段落ランキング・ノートに基づく質問応答を行います。"
      )
      .addToggle((toggle) => {
        toggle
          .setValue(settings.geminiSearchEnabled)
          .onChange(async (value) => {
            await this.host.updateVoiceSettings({
              geminiSearchEnabled: value,
            });
            this.display();
          });
      });

    if (settings.geminiSearchEnabled) {
      if (settings.provider !== "gemini") {
        new Setting(containerEl)
          .setName("Gemini API キー（AI 検索・質問用）")
          .setDesc("関連文章検索および追加質問に使用する Gemini API キーです。")
          .addText((text) => {
            text.inputEl.type = "password";
            text
              .setPlaceholder("AIza...")
              .setValue(settings.geminiApiKey)
              .onChange(async (value) => {
                await this.host.updateVoiceSettings({
                  geminiApiKey: value.trim(),
                });
              });
          });
      }

      this.renderModelSelector(containerEl, {
        name: "AI 関連検索・質問応答モデル",
        desc: "関連する段落の探索・ランキングおよび追加質問への回答に使うモデルです（推奨: gemini-4-hydrogen）。",
        presets: GEMINI_SEARCH_MODEL_PRESETS,
        currentValue: settings.geminiSearchModel,
        defaultValue: DEFAULT_VOICE_SETTINGS.geminiSearchModel,
        onSave: (model) =>
          this.host.updateVoiceSettings({ geminiSearchModel: model }),
      });
    }

    containerEl.createEl("h3", { text: "操作・抽出オプション" });

    new Setting(containerEl)
      .setName("認識言語")
      .setDesc("音声認識の優先言語を指定します。")
      .addDropdown((dropdown) => {
        dropdown
          .addOption("ja", "日本語 (ja)")
          .addOption("en", "英語 (en)")
          .addOption("", "自動判定")
          .setValue(settings.language)
          .onChange(async (value) => {
            await this.host.updateVoiceSettings({ language: value });
          });
      });

    new Setting(containerEl)
      .setName("スペース長押しの判定時間 (ms)")
      .setDesc(
        "検索欄でスペースキーを押し続けて録音が始まるまでの時間（既定: 350ms）。短押しは通常のスペース入力になります。"
      )
      .addSlider((slider) => {
        slider
          .setLimits(200, 800, 50)
          .setValue(settings.longPressMs)
          .setDynamicTooltip()
          .onChange(async (value) => {
            await this.host.updateVoiceSettings({ longPressMs: value });
          });
      });

    new Setting(containerEl)
      .setName("抽出する最大単語数")
      .setDesc(
        "音声テキストから抽出して検索に使う最大キーワード数（既定: 8語）。"
      )
      .addSlider((slider) => {
        slider
          .setLimits(3, 12, 1)
          .setValue(settings.maxExtractedKeywords)
          .setDynamicTooltip()
          .onChange(async (value) => {
            await this.host.updateVoiceSettings({
              maxExtractedKeywords: value,
            });
          });
      });
  }
}
