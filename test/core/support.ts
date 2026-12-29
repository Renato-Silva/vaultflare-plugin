import {
  type Bytes, type ChangesResponse, type Codec, type CommitRequest, type CommitResponse, decodeUtf8, emptyState,
  type EngineOptions, type LocalFs, type LocalStat, parseState, PlainCodec, type Remote, type RemoteEntry,
  serializeState, SyncEngine, type SyncReport, type SyncState, utf8, type VaultInfo,
} from "../../src/core/index.ts";

export class MemoryFs implements LocalFs {
  files = new Map<string, { data: Bytes; mtime: number }>();
  trash: string[] = [];
  failWrites = new Set<string>();
  failReads = new Set<string>();
  /** Runs before each write, to simulate edits made while a sync is in progress. */
  onStat?: (path: string) => void;
  /** Shared, so two devices never produce the same mtime, as with real clocks. */
  private static clock = 1000;

  constructor(private readonly caseInsensitive = false) {}

  put(path: string, text: string): void {
    this.files.set(path, { data: utf8(text), mtime: ++MemoryFs.clock });
  }
  text(path: string): string | null {
    const file = this.files.get(path);
    return file ? decodeUtf8(file.data) : null;
  }
  snapshot(): Record<string, string | null> {
    return Object.fromEntries([...this.files.keys()].sort().map((p) => [p, this.text(p)]));
  }

  async list(): Promise<LocalStat[]> {
    return [...this.files].map(([path, f]) => ({ path, mtime: f.mtime, size: f.data.length }));
  }
  async stat(path: string): Promise<LocalStat | null> {
    this.onStat?.(path);
    const f = this.files.get(path);
    return f ? { path, mtime: f.mtime, size: f.data.length } : null;
  }
  async read(path: string): Promise<Bytes> {
    const f = this.files.get(path);
    if (!f || this.failReads.has(path)) throw new Error(`Cannot read ${path}`);
    return f.data.slice();
  }
  async write(path: string, data: Bytes, mtime: number): Promise<void> {
    if (this.failWrites.has(path)) throw new Error("Illegal file name");
    if (this.caseInsensitive && !this.files.has(path)) {
      for (const p of this.files.keys()) if (p.toLowerCase() === path.toLowerCase()) throw new Error("File already exists");
    }
    this.files.set(path, { data: data.slice(), mtime });
  }
  async remove(path: string): Promise<void> {
    this.trash.push(path);
    this.files.delete(path);
  }
}

/** In-memory server with the same commit rules as the Worker. */
export class FakeRemote implements Remote {
  epoch = "epoch-1";
  seq = 0;
  entries = new Map<string, RemoteEntry>();
  blobs = new Map<string, Bytes>();
  uploads = 0;
  pageSize = 3;
  beforeCommit?: () => Promise<void>;
  afterCommit?: () => void;

  async info(): Promise<VaultInfo> {
    return { epoch: this.epoch, seq: this.seq, encryption: { mode: "none" } };
  }
  async changes(since: number): Promise<ChangesResponse> {
    const all = [...this.entries.values()].filter((e) => e.seq > since).sort((a, b) => a.seq - b.seq);
    const entries = all.slice(0, this.pageSize);
    return { epoch: this.epoch, entries, cursor: entries.at(-1)?.seq ?? since, more: all.length > entries.length };
  }
  async commit({ changes }: CommitRequest): Promise<CommitResponse> {
    const hook = this.beforeCommit;
    this.beforeCommit = undefined;
    await hook?.();
    const results = changes.map((c): CommitResponse["results"][number] => {
      const current = this.entries.get(c.fileId) ?? null;
      const expected = current && (current.blobId !== null || c.baseSeq !== 0) ? current.seq : 0;
      if (expected !== c.baseSeq) return { fileId: c.fileId, status: "conflict", current };
      if (c.blobId !== null && !this.blobs.has(c.blobId)) return { fileId: c.fileId, status: "missing-blob" };
      const seq = ++this.seq;
      this.entries.set(c.fileId, { fileId: c.fileId, seq, meta: c.meta, blobId: c.blobId });
      return { fileId: c.fileId, status: "ok", seq };
    });
    this.afterCommit?.();
    return { results };
  }
  async missingBlobs(ids: string[]): Promise<string[]> {
    return ids.filter((id) => !this.blobs.has(id));
  }
  async putBlob(id: string, data: Bytes): Promise<void> {
    this.uploads++;
    this.blobs.set(id, data);
  }
  async getBlob(id: string): Promise<Bytes | null> {
    return this.blobs.get(id) ?? null;
  }
}

export class Device {
  state: SyncState;
  constructor(
    readonly name: string, readonly remote: Remote, epoch = "epoch-1", readonly codec: Codec = new PlainCodec(),
    readonly fs = new MemoryFs(), readonly extra: Partial<EngineOptions> = {},
  ) {
    this.state = emptyState(epoch);
  }
  async sync(options?: { allowMassDelete?: boolean }): Promise<SyncReport> {
    // Reload saved state every time, as after an app restart.
    let saved = serializeState(this.state);
    try {
      return await new SyncEngine({
        fs: this.fs, remote: this.remote, codec: this.codec, state: parseState(saved)!,
        saveState: async (s) => void (saved = serializeState(s)),
        deviceId: this.name, deviceName: this.name, now: () => new Date(2026, 0, 2, 15, 4), ...this.extra,
      }).sync(options);
    } finally {
      this.state = parseState(saved)!;
    }
  }
}
