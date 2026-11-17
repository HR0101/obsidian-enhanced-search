import { describe, expect, it, vi } from "vitest";
import { ParagraphIndex, type VaultFileLike, type VaultLike } from "../src/vault/paragraphIndex";

class MockVault implements VaultLike<VaultFileLike> {
  private files = new Map<string, { file: VaultFileLike; content: string; failRead?: boolean }>();

  setFile(path: string, content: string, mtime = 100, failRead = false): VaultFileLike {
    const parts = path.split("/");
    const name = parts[parts.length - 1] ?? path;
    const extIdx = name.lastIndexOf(".");
    const extension = extIdx >= 0 ? name.slice(extIdx + 1) : "";
    const file: VaultFileLike = { path, name, extension, stat: { mtime } };
    this.files.set(path, { file, content, failRead });
    return file;
  }

  deleteFile(path: string): void {
    this.files.delete(path);
  }

  getMarkdownFiles(): VaultFileLike[] {
    return Array.from(this.files.values())
      .map((v) => v.file)
      .filter((f) => f.extension === "md");
  }

  async cachedRead(file: VaultFileLike): Promise<string> {
    const entry = this.files.get(file.path);
    if (!entry || entry.failRead) {
      throw new Error(`Cannot read ${file.path}`);
    }
    return entry.content;
  }

  getAbstractFileByPath(path: string): VaultFileLike | null {
    return this.files.get(path)?.file ?? null;
  }
}

describe("ParagraphIndex", () => {
  it("初回呼び出し時に全Markdownファイルをチャンク読み込みしてキャッシュする", async () => {
    const vault = new MockVault();
    for (let i = 0; i < 45; i++) {
      vault.setFile(`note-${i}.md`, `段落テスト ${i}`, i);
    }
    vault.setFile("image.png", "binary", 1);

    const readSpy = vi.spyOn(vault, "cachedRead");
    const index = new ParagraphIndex(vault, { chunkSize: 20 });

    const docs1 = await index.getDocuments();
    expect(docs1).toHaveLength(45);
    expect(readSpy).toHaveBeenCalledTimes(45);

    // 2回目はキャッシュヒットし、cachedRead が増えない
    const docs2 = await index.getDocuments();
    expect(docs2).toHaveLength(45);
    expect(readSpy).toHaveBeenCalledTimes(45);
  });

  it("create / modify / delete / rename イベントで対象ファイルのみ差分更新する", async () => {
    const vault = new MockVault();
    const f1 = vault.setFile("a.md", "初期内容", 100);
    const f2 = vault.setFile("b.md", "残る内容", 100);

    const index = new ParagraphIndex(vault);
    await index.getDocuments();

    // modify
    vault.setFile("a.md", "更新された段落", 200);
    index.handleModify(f1);
    let docs = await index.getDocuments();
    expect(docs.find((d) => d.filePath === "a.md")?.paragraphs[0]?.rawText).toBe("更新された段落");

    // rename
    vault.deleteFile("a.md");
    const f1Renamed = vault.setFile("renamed.md", "更新された段落", 200);
    index.handleRename(f1Renamed, "a.md");
    docs = await index.getDocuments();
    expect(docs.find((d) => d.filePath === "a.md")).toBeUndefined();
    expect(docs.find((d) => d.filePath === "renamed.md")).toBeDefined();

    // delete
    vault.deleteFile("b.md");
    index.handleDelete(f2);
    docs = await index.getDocuments();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.filePath).toBe("renamed.md");

    // create
    const f3 = vault.setFile("c.md", "新規ノート", 300);
    index.handleCreate(f3);
    docs = await index.getDocuments();
    expect(docs).toHaveLength(2);
  });

  it("一部ファイルの読み込みに失敗しても警告のみでスキップし検索全体を壊さない", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const vault = new MockVault();
    vault.setFile("ok.md", "正常な段落", 100, false);
    vault.setFile("broken.md", "壊れたファイル", 100, true);

    const index = new ParagraphIndex(vault);
    const docs = await index.getDocuments();

    expect(docs).toHaveLength(1);
    expect(docs[0]?.filePath).toBe("ok.md");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });
});
