import { beforeEach, describe, expect, it } from "vitest";
import { MassDeleteError, parseState, PlainCodec, serializeState, utf8, VaultResetError } from "../../src/core/index.ts";
import { Device, FakeRemote, MemoryFs } from "./support.ts";

let remote: FakeRemote;
let a: Device;
let b: Device;
beforeEach(() => {
  remote = new FakeRemote();
  a = new Device("A", remote);
  b = new Device("B", remote);
});

async function shared(path: string, text: string) {
  a.fs.put(path, text);
  await a.sync();
  await b.sync();
}

describe("basic sync", () => {
  it("copies new, edited and deleted files between devices", async () => {
    for (let i = 0; i < 8; i++) a.fs.put(`dir/${i}.md`, `note ${i}`);
    expect((await a.sync()).uploaded).toBe(8);
    expect((await b.sync()).downloaded).toBe(8);
    expect(b.fs.snapshot()).toEqual(a.fs.snapshot());

    b.fs.put("dir/1.md", "edited");
    b.fs.files.delete("dir/2.md");
    await b.sync();
    const report = await a.sync();
    expect(report).toMatchObject({ downloaded: 1, deletedLocally: 1, problems: [], incomplete: false });
    expect(a.fs.trash).toEqual(["dir/2.md"]);
    expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
  });

  it("does nothing when nothing changed", async () => {
    await shared("a.md", "x");
    const seq = remote.seq;
    expect(await a.sync()).toMatchObject({ uploaded: 0, downloaded: 0 });
    expect(remote.seq).toBe(seq);
  });

  it("does not upload a file that was only touched", async () => {
    await shared("a.md", "x");
    a.fs.put("a.md", "x");
    expect((await a.sync()).uploaded).toBe(0);
  });

  it("reuses the stored content when a file is renamed", async () => {
    await shared("old.md", "content");
    a.fs.files.delete("old.md");
    a.fs.put("new.md", "content");
    await a.sync();
    await b.sync();
    expect(remote.uploads).toBe(1);
    expect(b.fs.snapshot()).toEqual({ "new.md": "content" });
  });

  it("recreates a file that was deleted earlier", async () => {
    await shared("a.md", "one");
    a.fs.files.delete("a.md");
    await a.sync();
    await b.sync();
    a.fs.put("a.md", "two");
    expect((await a.sync()).incomplete).toBe(false);
    await b.sync();
    expect(b.fs.text("a.md")).toBe("two");
  });

  it("adopts identical files on first connect", async () => {
    a.fs.put("a.md", "same");
    b.fs.put("a.md", "same");
    await a.sync();
    expect(await b.sync()).toMatchObject({ uploaded: 0, downloaded: 0, conflicts: [] });
  });

  it("handles a case-only rename on a case-insensitive file system", async () => {
    const mac = new Device("Mac", remote, "epoch-1", new PlainCodec(), new MemoryFs(true));
    a.fs.put("note.md", "x");
    await a.sync();
    await mac.sync();
    a.fs.files.delete("note.md");
    a.fs.put("Note.md", "x");
    await a.sync();
    expect((await mac.sync()).problems).toEqual([]);
    expect(mac.fs.snapshot()).toEqual({ "Note.md": "x" });
  });
});

describe("concurrent edits", () => {
  it("merges edits to different lines", async () => {
    await shared("a.md", "1\n2\n3\n4\n5\n");
    a.fs.put("a.md", "one\n2\n3\n4\n5\n");
    b.fs.put("a.md", "1\n2\n3\n4\nfive\n");
    await a.sync();
    expect(await b.sync()).toMatchObject({ merged: 1, conflicts: [] });
    await a.sync();
    expect(a.fs.text("a.md")).toBe("one\n2\n3\n4\nfive\n");
    expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
  });

  it.each([["a.md", "overlapping text"], ["a.png", "files that are not text"]])("keeps both versions of %s (%s)", async (path) => {
    await shared(path, "base");
    a.fs.put(path, "from A");
    b.fs.put(path, "from B");
    await a.sync();
    const report = await b.sync();
    await a.sync();
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]).toMatch(/^a \(conflict 2026-01-02 1504 B\)\./);
    expect(a.fs.text(path)).toBe("from A");
    expect(a.fs.text(report.conflicts[0]!)).toBe("from B");
    expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
  });

  it("keeps both versions when a device joins with a different file", async () => {
    a.fs.put("a.md", "from A");
    b.fs.put("a.md", "from B");
    await a.sync();
    const { conflicts } = await b.sync();
    expect(b.fs.text("a.md")).toBe("from A");
    expect(b.fs.text(conflicts[0]!)).toBe("from B");
  });

  it("falls back to a conflict copy when the base version has expired", async () => {
    await shared("a.md", "1\n2\n3\n");
    const base = b.state.files.get("a.md")!.hash;
    a.fs.put("a.md", "one\n2\n3\n");
    b.fs.put("a.md", "1\n2\nthree\n");
    await a.sync();
    remote.blobs.delete(base);
    expect((await b.sync()).conflicts).toHaveLength(1);
  });

  it.each([["deleted remotely", true], ["deleted locally", false]])("an edit beats a deletion (%s)", async (_, remotely) => {
    await shared("a.md", "base");
    const [deleter, editor] = remotely ? [a, b] : [b, a];
    deleter.fs.files.delete("a.md");
    editor.fs.put("a.md", "edited");
    await a.sync();
    await b.sync();
    await a.sync();
    expect(a.fs.snapshot()).toEqual({ "a.md": "edited" });
    expect(b.fs.snapshot()).toEqual({ "a.md": "edited" });
  });

  it("recovers when another device commits first", async () => {
    await shared("a.md", "1\n2\n3\n");
    a.fs.put("a.md", "one\n2\n3\n");
    b.fs.put("a.md", "1\n2\nthree\n");
    remote.beforeCommit = async () => void (await b.sync());
    expect(await a.sync()).toMatchObject({ merged: 1, incomplete: false });
    expect(a.fs.text("a.md")).toBe("one\n2\nthree\n");
  });

  it("never overwrites an edit made during the sync", async () => {
    await shared("a.md", "base");
    a.fs.put("a.md", "from A");
    await a.sync();
    b.fs.onStat = () => {
      b.fs.onStat = undefined;
      b.fs.put("a.md", "typed during sync");
    };
    const { conflicts } = await b.sync();
    expect(b.fs.text("a.md")).toBe("from A");
    expect(b.fs.text(conflicts[0]!)).toBe("typed during sync");
  });
});

describe("safety", () => {
  it("retries a file that cannot be written without losing it", async () => {
    a.fs.put("bad.md", "x");
    a.fs.put("good.md", "y");
    await a.sync();
    b.fs.failWrites.add("bad.md");
    expect((await b.sync()).problems).toEqual([{ path: "bad.md", message: "Illegal file name" }]);
    expect(b.fs.snapshot()).toEqual({ "good.md": "y" });
    b.fs.failWrites.clear();
    await b.sync();
    expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
  });

  it("does not treat an unreadable file as deleted", async () => {
    await shared("a.md", "x");
    a.fs.put("a.md", "xy");
    a.fs.put("b.md", "z");
    a.fs.failReads.add("a.md");
    expect(await a.sync()).toMatchObject({ uploaded: 1, deletedRemotely: 0, problems: [{ path: "a.md" }] });
  });

  it("pauses when most files disappear", async () => {
    for (let i = 0; i < 12; i++) a.fs.put(`${i}.md`, "x");
    await a.sync();
    a.fs.files.clear();
    await expect(a.sync()).rejects.toThrow(MassDeleteError);
    expect((await b.sync()).downloaded).toBe(12);
    expect((await a.sync({ allowMassDelete: true })).deletedRemotely).toBe(12);
  });

  it("stops when the remote vault was recreated", async () => {
    await shared("a.md", "x");
    remote.epoch = "epoch-2";
    remote.entries.clear();
    await expect(a.sync()).rejects.toThrow(VaultResetError);
    expect(a.fs.text("a.md")).toBe("x");
  });

  it.each(["../evil.md", ".obsidian/plugins/x/main.js", "/etc/x", "a/../../b.md", "C:/x", "a\\b.md", "a\0b.md"])(
    "refuses the remote path %s", async (path) => {
      const codec = new PlainCodec();
      const content = utf8("evil");
      const [fileId, blobId] = [await codec.fileId(path), await codec.blobId(content)];
      remote.blobs.set(blobId, content);
      remote.seq = 1;
      remote.entries.set(fileId, { fileId, blobId, seq: 1, meta: JSON.stringify({ path, mtime: 1, size: 4 }) });
      expect((await a.sync()).problems).toHaveLength(1);
      expect(a.fs.files.size).toBe(0);
    });

  it("rejects content that does not match its hash", async () => {
    a.fs.put("a.md", "x");
    await a.sync();
    for (const id of remote.blobs.keys()) remote.blobs.set(id, utf8("tampered"));
    expect((await b.sync()).problems).toHaveLength(1);
    expect(b.fs.files.size).toBe(0);
  });

  it("skips excluded and oversized files without deleting them elsewhere", async () => {
    await shared("private/a.md", "x");
    b = new Device("B", remote, "epoch-1", b.codec, b.fs, { excludedFolders: ["private"], maxFileBytes: 10 });
    b.fs.files.clear();
    b.fs.put("big.md", "x".repeat(11));
    expect(await b.sync()).toMatchObject({ uploaded: 0, deletedRemotely: 0, problems: [{ path: "big.md" }] });
    await a.sync();
    expect(a.fs.text("private/a.md")).toBe("x");
  });

  it("treats a commit whose response was lost as its own", async () => {
    a.fs.put("a.md", "x");
    remote.afterCommit = () => {
      remote.afterCommit = undefined;
      throw new Error("connection lost");
    };
    await expect(a.sync()).rejects.toThrow("connection lost");
    expect(await a.sync()).toMatchObject({ conflicts: [], incomplete: false });
    expect(a.fs.snapshot()).toEqual({ "a.md": "x" });
  });
});

describe("saved state", () => {
  it("round-trips, and rejects damaged data", async () => {
    await shared("a.md", "x");
    a.state.pending.set("f", { fileId: "f", seq: 9, meta: "m", blobId: null });
    const text = serializeState(a.state);
    expect(parseState(text)).toEqual(a.state);
    const raw = JSON.parse(text) as Record<string, unknown>;
    const damaged = [
      { version: 2 }, { cursor: "1" }, { files: null }, { files: [["a.md"]] }, { files: [["a.md", { hash: 1 }]] },
      { pending: [["f", { fileId: "f" }]] }, { pending: ["f"] },
    ];
    for (const change of damaged) expect(parseState(JSON.stringify({ ...raw, ...change })), JSON.stringify(change)).toBeNull();
    for (const bad of ["", "null", "[]", text.slice(0, -5)]) expect(parseState(bad)).toBeNull();
  });
});

describe("random operations", () => {
  function random(seed: number) {
    return () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
  }

  it("converges on three devices and never loses an edit", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const rand = random(seed);
      const pick = <T>(items: T[]) => items[Math.floor(rand() * items.length)]!;
      const server = new FakeRemote();
      const devices = ["A", "B", "C"].map((n) => new Device(n, server));
      // Every write adds a unique token. A token may only disappear if a device that had it removed it.
      const live = new Set<string>();
      let token = 0;
      const tokensIn = (text: string) => text.match(/t\d+/g) ?? [];
      for (let step = 0; step < 60; step++) {
        const device = pick(devices);
        const paths = [...device.fs.files.keys()];
        const roll = rand();
        if (roll < 0.45) {
          const path = rand() < 0.5 && paths.length ? pick(paths) : `${pick(["x", "y", "z", "d/x"])}.${pick(["md", "png"])}`;
          const lines = (device.fs.text(path) ?? "").split("\n");
          const id = `t${++token}`;
          live.add(id);
          lines.splice(Math.floor(rand() * (lines.length + 1)), 0, id);
          device.fs.put(path, lines.join("\n"));
        } else if (roll < 0.55 && paths.length) {
          const path = pick(paths);
          for (const id of tokensIn(device.fs.text(path)!)) live.delete(id);
          device.fs.files.delete(path);
        } else await device.sync();
      }
      for (let i = 0; i < 3; i++) for (const d of devices) await d.sync({ allowMassDelete: true });

      const [first, ...rest] = devices;
      for (const d of rest) expect(d.fs.snapshot(), `seed ${seed}`).toEqual(first!.fs.snapshot());
      const found = new Set(Object.values(first!.fs.snapshot()).flatMap((t) => tokensIn(t ?? "")));
      for (const id of live) expect(found.has(id), `seed ${seed} lost ${id}`).toBe(true);
    }
  });
});
