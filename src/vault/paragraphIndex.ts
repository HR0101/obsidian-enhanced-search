import { parseParagraphs } from "../core/paragraphParser";
import type { IndexedDocument } from "../core/types";

export interface VaultFileLike {
  path: string;
  name: string;
  extension?: string;
  stat: { mtime: number };
}

export interface VaultLike<T extends VaultFileLike = VaultFileLike> {
  getMarkdownFiles(): T[];
  cachedRead(file: T): Promise<string>;
  getAbstractFileByPath(path: string): { path: string } | null;
}

export interface ParagraphIndexOptions {
  chunkSize?: number;
}

const DEFAULT_CHUNK_SIZE = 30;

function isMarkdownFile(file: unknown): file is VaultFileLike {
  if (typeof file !== "object" || file === null) {
    return false;
  }
  const candidate = file as Partial<VaultFileLike>;
  return (
    typeof candidate.path === "string" &&
    typeof candidate.name === "string" &&
    candidate.extension === "md" &&
    typeof candidate.stat?.mtime === "number"
  );
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Vault内のMarkdownファイルをインメモリで段落キャッシュし、
 * ファイルの変更・作成・削除・リネームに応じて差分更新するインデックス管理クラス。
 */
export class ParagraphIndex<T extends VaultFileLike = VaultFileLike> {
  private readonly vault: VaultLike<T>;
  private readonly chunkSize: number;
  private readonly docsByPath = new Map<string, IndexedDocument>();
  private readonly dirtyPaths = new Set<string>();
  private initialized = false;
  private buildingPromise: Promise<void> | null = null;

  constructor(vault: VaultLike<T>, options?: ParagraphIndexOptions) {
    this.vault = vault;
    this.chunkSize = options?.chunkSize ?? DEFAULT_CHUNK_SIZE;
  }

  /**
   * 最新のインデックス済みドキュメント一覧を返す。
   * 未構築の場合はチャンク読込で構築し、構築後は変更のあったファイルのみ差分再読込する。
   */
  async getDocuments(): Promise<IndexedDocument[]> {
    await this.ensureInitialized();
    await this.flushDirtyPaths();
    return Array.from(this.docsByPath.values());
  }

  handleCreate(file: { path: string }): void {
    if ((!this.initialized && !this.buildingPromise) || !isMarkdownFile(file)) {
      return;
    }
    this.dirtyPaths.add(file.path);
  }

  handleModify(file: { path: string }): void {
    if ((!this.initialized && !this.buildingPromise) || !isMarkdownFile(file)) {
      return;
    }
    this.dirtyPaths.add(file.path);
  }

  handleDelete(file: { path: string }): void {
    this.dirtyPaths.delete(file.path);
    this.docsByPath.delete(file.path);
  }

  handleRename(file: { path: string }, oldPath: string): void {
    const wasDirty = this.dirtyPaths.delete(oldPath);
    const existing = this.docsByPath.get(oldPath);
    this.docsByPath.delete(oldPath);

    if ((!this.initialized && !this.buildingPromise) || !isMarkdownFile(file)) {
      return;
    }

    if (existing && !wasDirty) {
      this.docsByPath.set(file.path, {
        ...existing,
        filePath: file.path,
        fileName: file.name,
      });
    } else {
      this.dirtyPaths.add(file.path);
    }
  }

  clear(): void {
    this.docsByPath.clear();
    this.dirtyPaths.clear();
    this.initialized = false;
    this.buildingPromise = null;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (!this.buildingPromise) {
      this.buildingPromise = this.buildInitialIndex().finally(() => {
        this.buildingPromise = null;
      });
    }
    await this.buildingPromise;
  }

  private async buildInitialIndex(): Promise<void> {
    const files = this.vault.getMarkdownFiles();
    for (let i = 0; i < files.length; i += this.chunkSize) {
      const chunk = files.slice(i, i + this.chunkSize);
      await Promise.all(chunk.map((file) => this.indexSingleFile(file)));
      if (i + this.chunkSize < files.length) {
        await yieldToEventLoop();
      }
    }
    this.initialized = true;
  }

  private async flushDirtyPaths(): Promise<void> {
    if (this.dirtyPaths.size === 0) {
      return;
    }
    const paths = Array.from(this.dirtyPaths);
    for (let i = 0; i < paths.length; i += this.chunkSize) {
      const chunkPaths = paths.slice(i, i + this.chunkSize);
      await Promise.all(
        chunkPaths.map(async (path) => {
          this.dirtyPaths.delete(path);
          const abstractFile = this.vault.getAbstractFileByPath(path);
          if (!abstractFile || !isMarkdownFile(abstractFile)) {
            this.docsByPath.delete(path);
            return;
          }
          await this.indexSingleFile(abstractFile as T);
        })
      );
      if (i + this.chunkSize < paths.length) {
        await yieldToEventLoop();
      }
    }
  }

  private async indexSingleFile(file: T): Promise<void> {
    try {
      const content = await this.vault.cachedRead(file);
      this.docsByPath.set(file.path, {
        filePath: file.path,
        fileName: file.name,
        mtime: file.stat.mtime,
        paragraphs: parseParagraphs(content),
      });
    } catch (error) {
      console.warn(
        `[obsidian-enhanced-search] Failed to read "${file.path}", skipping.`,
        error
      );
    }
  }
}
