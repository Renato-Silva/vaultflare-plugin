import type { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyState, utf8 } from "../src/core/index.ts";
import { LiveUpdates } from "../src/live.ts";
import { ObsidianFs } from "../src/obsidian-fs.ts";
import { SyncScheduler } from "../src/scheduler.ts";
import { StateStore } from "../src/state-store.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
});
afterEach(() => void vi.useRealTimers());

describe("SyncScheduler", () => {
  it("waits for a pause in edits, but not when a sync is already due", async () => {
    const run = vi.fn(async () => true);
    const s = new SyncScheduler(run);
    for (let i = 0; i < 5; i++) {
      s.request(3000, true);
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(run).not.toHaveBeenCalled();
    s.request(300);
    s.request(3000, true);
    await vi.advanceTimersByTimeAsync(300);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never runs two syncs at once and runs again if asked meanwhile", async () => {
    let active = 0;
    let runs = 0;
    const s = new SyncScheduler(async () => {
      expect(++active).toBe(1);
      runs++;
      await new Promise((r) => setTimeout(r, 1000));
      active--;
      return true;
    });
    void s.now();
    void s.now();
    s.request(0);
    const task = s.exclusive(async () => expect(active).toBe(0));
    await vi.advanceTimersByTimeAsync(10_000);
    await task;
    expect(runs).toBeGreaterThanOrEqual(2);
  });

  it("backs off after failures and stops when told to", async () => {
    const run = vi.fn(async () => false);
    const s = new SyncScheduler(run);
    void s.now();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("passes on errors from exclusive tasks and keeps working", async () => {
    const run = vi.fn(async () => true);
    const s = new SyncScheduler(run);
    await expect(s.exclusive(async () => { throw new Error("nope"); })).rejects.toThrow("nope");
    await s.now();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("LiveUpdates", () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (e: { data: string }) => void;
    sent: string[] = [];
    closed = false;
    constructor(readonly url: string, readonly protocols: string[]) {
      FakeSocket.all.push(this);
    }
    send(text: string) { this.sent.push(text); }
    close() { this.closed = true; }
  }
  const changed = vi.fn();
  const open = () => {
    const live = new LiveUpdates("https://x.dev", "v", "token", "me", changed, (u, p) => new FakeSocket(u, p) as unknown as WebSocket);
    live.start();
    return live;
  };
  beforeEach(() => {
    FakeSocket.all = [];
    changed.mockClear();
  });

  it("reports changes from other devices only", () => {
    open();
    const socket = FakeSocket.all[0]!;
    expect(socket.url).toBe("wss://x.dev/v1/vaults/v/ws");
    expect(socket.url + socket.protocols[0]).not.toContain("token");
    socket.onopen!();
    expect(changed).toHaveBeenCalledTimes(1); // Catches up on connect.
    for (const deviceId of ["me", "other"]) socket.onmessage!({ data: JSON.stringify({ type: "changed", seq: 1, deviceId }) });
    socket.onmessage!({ data: "garbage" });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("replaces a connection that stops answering", async () => {
    const live = open();
    const socket = FakeSocket.all[0]!;
    socket.onopen!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.sent).toEqual(["ping"]);
    socket.onmessage!({ data: "pong" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(32_000);
    expect(socket.closed).toBe(true);
    expect(FakeSocket.all).toHaveLength(2);
    live.stop();
    live.connect();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(FakeSocket.all).toHaveLength(2);
  });
});

describe("StateStore", () => {
  it("ignores state from another device, another vault or a damaged file", async () => {
    let file: string | null = null;
    const adapter = {
      read: async () => { if (file === null) throw new Error("missing"); return file; },
      write: async (_: string, text: string) => void (file = text),
      exists: async () => file !== null,
      remove: async () => void (file = null),
    };
    const store = new StateStore(adapter, "p", "device-1");
    const state = { ...emptyState("e1"), cursor: 7 };
    expect((await store.load("e1")).cursor).toBe(0);
    await store.save(state);
    expect((await store.load("e1")).cursor).toBe(7);
    expect((await store.load("e2")).cursor).toBe(0);
    expect((await new StateStore(adapter, "p", "device-2").load("e1")).cursor).toBe(0);
    file = file!.slice(0, 20);
    expect((await store.load("e1")).cursor).toBe(0);
    await store.clear();
    expect(file).toBeNull();
  });
});

describe("ObsidianFs", () => {
  it("creates parent folders once when writing in parallel, and keeps mtimes", async () => {
    const files = new Map<string, { path: string; stat: { mtime: number; size: number } }>();
    const folders = new Set<string>();
    const write = (path: string, data: ArrayBuffer, options: { mtime: number }) => {
      const parent = path.split("/").slice(0, -1).join("/");
      if (parent && !folders.has(parent)) throw new Error("ENOENT");
      files.set(path, { path, stat: { mtime: options.mtime, size: data.byteLength } });
    };
    const app = {
      vault: {
        getFiles: () => [...files.values()],
        getFileByPath: (p: string) => files.get(p) ?? null,
        getFolderByPath: (p: string) => (folders.has(p) ? {} : null),
        createFolder: async (p: string) => {
          if (folders.has(p)) throw new Error("Folder already exists.");
          folders.add(p);
        },
        createBinary: async (p: string, d: ArrayBuffer, o: { mtime: number }) => write(p, d, o),
        modifyBinary: async (f: { path: string }, d: ArrayBuffer, o: { mtime: number }) => write(f.path, d, o),
      },
    } as unknown as App;
    const fs = new ObsidianFs(app);
    await Promise.all(["a/b/1.md", "a/b/2.md", "3.md"].map((p) => fs.write(p, utf8("xyz").subarray(1), 42)));
    await fs.write("3.md", utf8("longer"), 43);
    expect([...folders]).toEqual(["a", "a/b"]);
    expect(await fs.list()).toContainEqual({ path: "a/b/1.md", mtime: 42, size: 2 });
    expect(await fs.stat("3.md")).toEqual({ path: "3.md", mtime: 43, size: 6 });
  });
});
