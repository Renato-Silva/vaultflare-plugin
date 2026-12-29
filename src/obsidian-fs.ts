import type { App, TFile } from "obsidian";
import type { Bytes, LocalFs, LocalStat } from "./core/index.ts";

const toStat = (file: TFile): LocalStat => ({ path: file.path, mtime: file.stat.mtime, size: file.stat.size });

/** Uses the vault index, which leaves out dotfiles and so also `.obsidian`. */
export class ObsidianFs implements LocalFs {
  constructor(private readonly app: App) {}

  async list(): Promise<LocalStat[]> {
    return this.app.vault.getFiles().map(toStat);
  }

  async stat(path: string): Promise<LocalStat | null> {
    const file = this.app.vault.getFileByPath(path);
    return file && toStat(file);
  }

  async read(path: string): Promise<Bytes> {
    const file = this.app.vault.getFileByPath(path);
    if (!file) throw new Error("File not found");
    return new Uint8Array(await this.app.vault.readBinary(file));
  }

  async write(path: string, data: Bytes, mtime: number): Promise<void> {
    const { vault } = this.app;
    const buffer = toArrayBuffer(data);
    const file = vault.getFileByPath(path);
    if (file) {
      await vault.modifyBinary(file, buffer, { mtime });
      return;
    }
    await this.ensureFolder(path.slice(0, Math.max(0, path.lastIndexOf("/"))));
    await vault.createBinary(path, buffer, { mtime });
  }

  async remove(path: string): Promise<void> {
    const file = this.app.vault.getFileByPath(path);
    if (file) await this.app.fileManager.trashFile(file);
  }

  private async ensureFolder(folder: string): Promise<void> {
    const { vault } = this.app;
    if (folder === "" || vault.getFolderByPath(folder)) return;
    await this.ensureFolder(folder.slice(0, Math.max(0, folder.lastIndexOf("/"))));
    try {
      await vault.createFolder(folder);
    } catch (error) {
      // A parallel write may have created it first.
      if (!vault.getFolderByPath(folder)) throw error;
    }
  }
}

export function toArrayBuffer(data: Bytes): ArrayBuffer {
  return data.byteLength === data.buffer.byteLength ? data.buffer : data.slice().buffer;
}
