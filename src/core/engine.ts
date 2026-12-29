import type { Bytes } from "./bytes.ts";
import type { Codec, FileMeta } from "./codec.ts";
import { isMergeable, mergeText } from "./merge.ts";
import { conflictPath, isExcluded, isSafePath } from "./paths.ts";
import { type CommitChange, MAX_CHANGES_PER_COMMIT, MAX_FILE_BYTES, type RemoteEntry } from "./protocol.ts";
import { HttpError, type Remote } from "./remote.ts";

export interface LocalStat {
  path: string;
  mtime: number;
  size: number;
}

export interface LocalFs {
  list(): Promise<LocalStat[]>;
  stat(path: string): Promise<LocalStat | null>;
  read(path: string): Promise<Bytes>;
  /** Creates or overwrites a file, along with any missing parent folders. */
  write(path: string, data: Bytes, mtime: number): Promise<void>;
  /** Should move the file to a trash rather than erase it. */
  remove(path: string): Promise<void>;
}

/** The version of a file that this device and the server last agreed on. */
export interface SyncedFile {
  hash: string;
  seq: number;
  mtime: number;
  size: number;
}

export interface SyncState {
  epoch: string;
  cursor: number;
  files: Map<string, SyncedFile>;
  /**
   * Remote entries, by file ID, that were pulled but not applied yet. Saved together with the
   * cursor, so a crash or a file that cannot be written never loses a remote change.
   */
  pending: Map<string, RemoteEntry>;
}

export function emptyState(epoch: string): SyncState {
  return { epoch, cursor: 0, files: new Map(), pending: new Map() };
}

export function serializeState(state: SyncState): string {
  return JSON.stringify({ ...state, version: 1, files: [...state.files], pending: [...state.pending] });
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function isSyncedFile(v: unknown): v is SyncedFile {
  return isObject(v) && typeof v.hash === "string" && [v.seq, v.mtime, v.size].every((n) => typeof n === "number");
}
function isRemoteEntry(v: unknown): v is RemoteEntry {
  return isObject(v) && typeof v.fileId === "string" && typeof v.seq === "number" && typeof v.meta === "string"
    && (v.blobId === null || typeof v.blobId === "string");
}

/** Reads what `[...map]` wrote. Returns null if any entry is invalid. */
function parseMap<T>(value: unknown, isValue: (v: unknown) => v is T): Map<string, T> | null {
  if (!Array.isArray(value)) return null;
  const map = new Map<string, T>();
  for (const pair of value as unknown[]) {
    if (!Array.isArray(pair)) return null;
    const [key, item] = pair as unknown[];
    if (typeof key !== "string" || !isValue(item)) return null;
    map.set(key, item);
  }
  return map;
}

/** Returns null for unreadable state. Starting over is safe: files are compared, never assumed deleted. */
export function parseState(text: string): SyncState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.version !== 1 || typeof raw.epoch !== "string" || typeof raw.cursor !== "number") return null;
  const files = parseMap(raw.files, isSyncedFile);
  const pending = parseMap(raw.pending, isRemoteEntry);
  return files && pending && { epoch: raw.epoch, cursor: raw.cursor, files, pending };
}

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  deletedLocally: number;
  deletedRemotely: number;
  merged: number;
  /** Paths of conflict copies created during this sync. */
  conflicts: string[];
  /** Files that could not be synced. They are retried on the next sync. */
  problems: { path: string; message: string }[];
  /** True if files kept changing and another sync is needed. */
  incomplete: boolean;
}

export interface EngineOptions {
  fs: LocalFs;
  remote: Remote;
  codec: Codec;
  state: SyncState;
  saveState(state: SyncState): Promise<void>;
  deviceId: string;
  deviceName: string;
  excludedFolders?: readonly string[];
  maxFileBytes?: number;
  now?: () => Date;
  onProgress?: (done: number, total: number) => void;
}

export class VaultResetError extends Error {
  override name = "VaultResetError";
  constructor() {
    super("The remote vault was deleted or recreated. Reconnect this device to continue.");
  }
}
export class MassDeleteError extends Error {
  override name = "MassDeleteError";
  constructor(readonly missing: number, readonly known: number) {
    super(`${missing} of ${known} synced files are missing on this device. Sync is paused so they are not deleted everywhere.`);
  }
}
export class SyncAbortedError extends Error {
  override name = "SyncAbortedError";
}

const MAX_ROUNDS = 5;
const CONCURRENCY = 4;
const UPLOAD_CHUNK = 50;
const SAVE_EVERY = 25;
const MASS_DELETE_MIN = 10;

interface RemoteFile {
  entry: RemoteEntry;
  meta: FileMeta;
}
interface Upload {
  path: string;
  hash: string;
  stat: LocalStat;
  baseSeq: number;
}
interface Plan {
  removeLocal: { path: string; stat: LocalStat; remote: RemoteFile }[];
  download: { path: string; stat: LocalStat | null; remote: RemoteFile }[];
  merge: { path: string; stat: LocalStat; hash: string; remote: RemoteFile }[];
  upload: Upload[];
  removeRemote: { path: string; baseSeq: number }[];
}

const sameStat = (a: { mtime: number; size: number } | null, b: { mtime: number; size: number } | null) =>
  a === b || (a !== null && b !== null && a.mtime === b.mtime && a.size === b.size);

/**
 * Two-way file sync. Each round pulls remote changes, compares local, remote and last-synced
 * versions of every file, applies remote changes, then commits local ones. Commits name the version
 * they replace, so losing a race with another device shows up as a conflict and starts a new round.
 */
export class SyncEngine {
  private aborted = false;
  private retry = false;
  private readonly problems = new Map<string, string>();
  private report!: SyncReport;

  constructor(private readonly o: EngineOptions) {}

  /** Stops at the next file boundary. Progress is kept. */
  abort(): void {
    this.aborted = true;
  }

  /** Must not run concurrently with itself. */
  async sync(options: { allowMassDelete?: boolean } = {}): Promise<SyncReport> {
    this.report = {
      uploaded: 0, downloaded: 0, deletedLocally: 0, deletedRemotely: 0, merged: 0,
      conflicts: [], problems: [], incomplete: false,
    };
    try {
      for (let round = 0; ; round++) {
        this.retry = false;
        this.problems.clear();
        await this.pull();
        await this.apply(await this.plan(options.allowMassDelete ?? false));
        if (!this.retry) break;
        if (round === MAX_ROUNDS - 1) {
          this.report.incomplete = true;
          break;
        }
      }
    } finally {
      await this.save();
    }
    this.report.problems = [...this.problems].map(([path, message]) => ({ path, message }));
    return this.report;
  }

  private save(): Promise<void> {
    return this.o.saveState(this.o.state);
  }

  private async pull(): Promise<void> {
    const { state, remote } = this.o;
    for (let more = true; more; ) {
      this.checkAborted();
      const page = await remote.changes(state.cursor);
      if (page.epoch !== state.epoch) throw new VaultResetError();
      for (const entry of page.entries) state.pending.set(entry.fileId, entry);
      const changed = page.cursor !== state.cursor;
      state.cursor = page.cursor;
      more = page.more;
      if (changed) await this.save();
    }
  }

  private async openPending(): Promise<Map<string, RemoteFile>> {
    const { state, codec } = this.o;
    const files = new Map<string, RemoteFile>();
    for (const [fileId, entry] of [...state.pending]) {
      let meta: FileMeta;
      try {
        meta = await codec.openMeta(entry);
      } catch (error) {
        this.problems.set(`(remote file ${fileId.slice(0, 8)})`, messageOf(error));
        continue;
      }
      const { path } = meta;
      const known = state.files.get(path);
      if (isExcluded(path, this.o.excludedFolders ?? []) || (known && known.seq >= entry.seq)) {
        state.pending.delete(fileId);
      } else if (!isSafePath(path)) {
        this.problems.set(path, "The server sent a file path that is not allowed");
      } else {
        files.set(path, { entry, meta });
      }
    }
    return files;
  }

  private async plan(allowMassDelete: boolean): Promise<Plan> {
    const { state, fs } = this.o;
    const excluded = this.o.excludedFolders ?? [];
    const maxBytes = this.o.maxFileBytes ?? MAX_FILE_BYTES;
    const remotes = await this.openPending();

    const locals = new Map<string, LocalStat>();
    const skipped = new Set<string>();
    for (const stat of await fs.list()) {
      if (isExcluded(stat.path, excluded)) continue;
      if (!isSafePath(stat.path)) {
        skipped.add(stat.path);
        this.problems.set(stat.path, "This file name cannot be synced");
      } else if (stat.size > maxBytes) {
        skipped.add(stat.path);
        this.problems.set(stat.path, `Larger than the ${Math.floor(maxBytes / 1024 / 1024)} MB limit`);
      } else {
        locals.set(stat.path, stat);
      }
    }
    // Forget excluded files rather than treating them as deleted.
    for (const path of [...state.files.keys()]) if (isExcluded(path, excluded)) state.files.delete(path);

    const missing = [...state.files.keys()].filter(
      (path) => !locals.has(path) && !skipped.has(path) && remotes.get(path)?.entry.blobId !== null,
    ).length;
    if (!allowMassDelete && missing >= MASS_DELETE_MIN && missing * 2 > state.files.size) {
      throw new MassDeleteError(missing, state.files.size);
    }

    const plan: Plan = { removeLocal: [], download: [], merge: [], upload: [], removeRemote: [] };
    const paths = [...new Set([...state.files.keys(), ...locals.keys(), ...remotes.keys()])].filter((p) => !skipped.has(p));
    const planFile = async (path: string) => {
      const base = state.files.get(path);
      const stat = locals.get(path) ?? null;
      const remote = remotes.get(path);
      const baseHash = base?.hash ?? null;
      const localHash = stat === null ? null : base && sameStat(stat, base) ? base.hash : await this.hash(path);
      const remoteHash = remote ? remote.entry.blobId : baseHash;
      const remoteSeq = remote?.entry.seq ?? base?.seq ?? 0;

      if (localHash === remoteHash) {
        if (stat && localHash !== null) {
          state.files.set(path, { hash: localHash, seq: remoteSeq, mtime: stat.mtime, size: stat.size });
        } else state.files.delete(path);
        if (remote) state.pending.delete(remote.entry.fileId);
      } else if (remote && localHash === baseHash) {
        if (remoteHash === null) plan.removeLocal.push({ path, stat: stat!, remote });
        else plan.download.push({ path, stat, remote });
      } else if (remote && remoteHash !== baseHash && remoteHash !== null) {
        // Both sides changed. An edit beats a deletion.
        if (stat === null || localHash === null) plan.download.push({ path, stat: null, remote });
        else plan.merge.push({ path, stat, hash: localHash, remote });
      } else if (stat && localHash !== null) {
        plan.upload.push({ path, hash: localHash, stat, baseSeq: remoteSeq });
      } else {
        plan.removeRemote.push({ path, baseSeq: remoteSeq });
      }
    };
    await this.pool(paths, (path) => this.perFile(path, () => planFile(path)));
    return plan;
  }

  private async apply(plan: Plan): Promise<void> {
    const total = plan.removeLocal.length + plan.download.length + plan.merge.length + plan.upload.length + plan.removeRemote.length;
    let done = 0;
    let unsaved = 0;
    const step = async () => {
      this.o.onProgress?.(++done, total);
      if (++unsaved >= SAVE_EVERY) {
        unsaved = 0;
        await this.save();
      }
    };

    // Deletions go first so a case-only rename works on case-insensitive file systems.
    for (const item of plan.removeLocal) {
      this.checkAborted();
      await this.perFile(item.path, () => this.removeLocal(item));
      await step();
    }
    await this.pool(plan.download, async (item) => {
      await this.perFile(item.path, () => this.download(item));
      await step();
    });
    await this.pool(plan.merge, async (item) => {
      await this.perFile(item.path, () => this.merge(item));
      await step();
    });
    for (const chunk of chunks(plan.upload, UPLOAD_CHUNK)) {
      await this.upload(chunk);
      for (let i = 0; i < chunk.length; i++) await step();
    }
    // Remote deletions go last, so other devices see a renamed file's new path before losing the old one.
    for (const chunk of chunks(plan.removeRemote, MAX_CHANGES_PER_COMMIT)) {
      await this.removeRemote(chunk);
      for (let i = 0; i < chunk.length; i++) await step();
    }
  }

  private async removeLocal({ path, stat, remote }: Plan["removeLocal"][number]): Promise<void> {
    if (!(await this.unchanged(path, stat))) return;
    await this.o.fs.remove(path);
    this.o.state.files.delete(path);
    this.o.state.pending.delete(remote.entry.fileId);
    this.report.deletedLocally++;
  }

  private async download({ path, stat, remote }: Plan["download"][number]): Promise<void> {
    const content = await this.fetchBlob(remote.entry.blobId!);
    if (content === null) throw new Error("The server no longer has this version of the file");
    if (!(await this.unchanged(path, stat))) return;
    await this.replaceLocal(path, content, remote);
    this.report.downloaded++;
  }

  private async replaceLocal(path: string, content: Bytes, { entry, meta }: RemoteFile): Promise<void> {
    const { fs, state } = this.o;
    await fs.write(path, content, meta.mtime);
    const after = await fs.stat(path);
    // A size mismatch means the file was edited right after the write, so force a rescan.
    const mtime = after?.size === content.length ? after.mtime : -1;
    state.files.set(path, { hash: entry.blobId!, seq: entry.seq, mtime, size: content.length });
    state.pending.delete(entry.fileId);
  }

  private async merge({ path, stat, hash, remote }: Plan["merge"][number]): Promise<void> {
    const { fs, state, codec } = this.o;
    const theirs = await this.fetchBlob(remote.entry.blobId!);
    if (theirs === null) throw new Error("The server no longer has this version of the file");
    const ours = await fs.read(path);
    if ((await codec.blobId(ours)) !== hash) {
      this.retry = true;
      return;
    }

    const baseHash = state.files.get(path)?.hash;
    const base = baseHash && isMergeable(path) ? await this.fetchBlob(baseHash) : null;
    const merged = base && mergeText(base, ours, theirs);
    if (!(await this.unchanged(path, stat))) return;
    this.retry = true; // The merged file or the conflict copy still has to be uploaded.

    if (merged) {
      await fs.write(path, merged, this.now().getTime());
      // The remote version is now the base, and the bogus mtime makes the next round upload the merge.
      state.files.set(path, { hash: remote.entry.blobId!, seq: remote.entry.seq, mtime: -1, size: -1 });
      state.pending.delete(remote.entry.fileId);
      this.report.merged++;
      return;
    }
    // Save the local version under another name before overwriting it.
    for (let attempt = 0; ; attempt++) {
      const copy = conflictPath(path, this.o.deviceName, this.now(), attempt);
      if (await fs.stat(copy)) continue;
      await fs.write(copy, ours, stat.mtime);
      this.report.conflicts.push(copy);
      break;
    }
    if (await this.unchanged(path, stat)) await this.replaceLocal(path, theirs, remote);
  }

  private async upload(chunk: Upload[]): Promise<void> {
    const { fs, state, codec, remote } = this.o;
    this.checkAborted();
    const missing = new Set(await remote.missingBlobs([...new Set(chunk.map((u) => u.hash))]));
    const ready: Upload[] = [];
    await this.pool(chunk, async (item) => {
      await this.perFile(item.path, async () => {
        if (missing.has(item.hash)) {
          const content = await fs.read(item.path);
          if ((await codec.blobId(content)) !== item.hash) {
            this.retry = true;
            return;
          }
          await remote.putBlob(item.hash, await codec.sealBlob(item.hash, content));
        }
        ready.push(item);
      });
    });

    const changes = await Promise.all(
      ready.map(async ({ path, hash, stat, baseSeq }): Promise<CommitChange> => {
        const fileId = await codec.fileId(path);
        const meta = await codec.sealMeta(fileId, hash, { path, mtime: stat.mtime, size: stat.size });
        return { fileId, meta, blobId: hash, baseSeq };
      }),
    );
    await this.commit(changes, ready, ({ path, hash, stat }, seq) => {
      state.files.set(path, { hash, seq, mtime: stat.mtime, size: stat.size });
      this.report.uploaded++;
    });
  }

  private async removeRemote(chunk: Plan["removeRemote"]): Promise<void> {
    const { codec, state } = this.o;
    const mtime = this.now().getTime();
    const changes = await Promise.all(
      chunk.map(async ({ path, baseSeq }): Promise<CommitChange> => {
        const fileId = await codec.fileId(path);
        return { fileId, meta: await codec.sealMeta(fileId, null, { path, mtime, size: 0 }), blobId: null, baseSeq };
      }),
    );
    await this.commit(changes, chunk, ({ path }) => {
      state.files.delete(path);
      this.report.deletedRemotely++;
    });
  }

  private async commit<T extends { path: string }>(
    changes: CommitChange[], items: T[], accepted: (item: T, seq: number) => void,
  ): Promise<void> {
    if (changes.length === 0) return;
    const { state, remote, deviceId } = this.o;
    this.checkAborted();
    const { results } = await remote.commit({ epoch: state.epoch, deviceId, changes });
    results.forEach((result, i) => {
      const item = items[i]!;
      if (result.status === "ok") {
        accepted(item, result.seq);
        state.pending.delete(result.fileId);
        return;
      }
      this.retry = true;
      if (result.status === "conflict") {
        if (result.current) state.pending.set(result.fileId, result.current);
        else state.files.delete(item.path);
      }
    });
    await this.save();
  }

  private async hash(path: string): Promise<string | null> {
    try {
      return await this.o.codec.blobId(await this.o.fs.read(path));
    } catch (error) {
      if (await this.o.fs.stat(path)) throw error;
      return null; // Deleted since it was listed.
    }
  }

  private async fetchBlob(blobId: string): Promise<Bytes | null> {
    const data = await this.o.remote.getBlob(blobId);
    return data && this.o.codec.openBlob(blobId, data);
  }

  /** Guards against overwriting edits made since the scan. */
  private async unchanged(path: string, expected: LocalStat | null): Promise<boolean> {
    if (sameStat(await this.o.fs.stat(path), expected)) return true;
    this.retry = true;
    return false;
  }

  /** Keeps one bad file from blocking the rest. Server errors still stop the sync. */
  private async perFile(path: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      if (error instanceof HttpError || error instanceof SyncAbortedError) throw error;
      this.problems.set(path, messageOf(error));
    }
  }

  private async pool<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < items.length) {
        this.checkAborted();
        try {
          await run(items[next++]!);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    // Wait for every worker, so nothing is still touching files after sync() rejects.
    const results = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  private checkAborted(): void {
    if (this.aborted) throw new SyncAbortedError("Sync was stopped");
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
