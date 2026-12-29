import { describe, expect, it } from "vitest";
import {
  conflictPath, E2ECodec, IntegrityError, isExcluded, mergeText, normalizeServerUrl, decodeUtf8, utf8, WrongPassphraseError,
} from "../../src/core/index.ts";
import { Device, FakeRemote } from "./support.ts";

const FAST = 1000; // Real vaults use 600,000 iterations.

describe("E2ECodec", () => {
  it("round-trips data between devices sharing a passphrase", async () => {
    const { codec, encryption } = await E2ECodec.create("correct horse", FAST);
    const other = await E2ECodec.unlock("correct horse", encryption, FAST);
    const content = utf8("secret");
    const blobId = await codec.blobId(content);
    expect(await other.openBlob(blobId, await codec.sealBlob(blobId, content))).toEqual(content);
    const fileId = await codec.fileId("a.md");
    const meta = { path: "a.md", mtime: 5, size: 6 };
    expect(await other.openMeta({ fileId, blobId, meta: await codec.sealMeta(fileId, blobId, meta) })).toEqual(meta);
  });

  it("rejects a wrong passphrase and weakened parameters", async () => {
    const { encryption } = await E2ECodec.create("right", FAST);
    await expect(E2ECodec.unlock("wrong", encryption, FAST)).rejects.toThrow(WrongPassphraseError);
    await expect(E2ECodec.unlock("right", encryption)).rejects.toThrow(IntegrityError);
  });

  it("detects metadata paired with other content", async () => {
    const { codec } = await E2ECodec.create("p", FAST);
    const fileId = await codec.fileId("a.md");
    const meta = await codec.sealMeta(fileId, "11".repeat(32), { path: "a.md", mtime: 1, size: 1 });
    await expect(codec.openMeta({ fileId, blobId: "22".repeat(32), meta })).rejects.toThrow(IntegrityError);
    await expect(codec.openMeta({ fileId, blobId: null, meta })).rejects.toThrow(IntegrityError);
  });

  it("syncs without exposing paths or content to the server", async () => {
    const { codec, encryption } = await E2ECodec.create("p", FAST);
    const remote = new FakeRemote();
    const a = new Device("A", remote, "epoch-1", codec);
    const b = new Device("B", remote, "epoch-1", await E2ECodec.unlock("p", encryption, FAST));
    a.fs.put("Diary.md", "dear diary");
    await a.sync();
    await b.sync();
    expect(b.fs.snapshot()).toEqual({ "Diary.md": "dear diary" });
    const stored = JSON.stringify([...remote.entries]) + [...remote.blobs.values()].map((x) => String.fromCharCode(...x)).join();
    expect(stored).not.toMatch(/diary/i);
  });
});

describe("helpers", () => {
  it("merges text and preserves line endings", () => {
    const merged = mergeText(utf8("a\r\nb\r\nc\r\n"), utf8("A\r\nb\r\nc\r\n"), utf8("a\r\nb\r\nC\r\n"));
    expect(decodeUtf8(merged!)).toBe("A\r\nb\r\nC\r\n");
    expect(mergeText(utf8("a"), utf8("b"), utf8("c"))).toBeNull();
    expect(mergeText(utf8("a"), new Uint8Array([0xff]), utf8("c"))).toBeNull();
  });
  it("names conflict copies", () => {
    const at = new Date(2026, 0, 2, 3, 4);
    expect(conflictPath("a.b/note.md", "My: \u0007Phone\n", at)).toBe("a.b/note (conflict 2026-01-02 0304 My Phone).md");
    expect(conflictPath("a.b/README", "", at, 1)).toBe("a.b/README (conflict 2026-01-02 0304 device 2)");
  });
  it("matches excluded folders by whole segment", () => {
    expect(isExcluded("private/a.md", ["private/"])).toBe(true);
    expect(isExcluded("private2/a.md", ["private", ""])).toBe(false);
  });
  it("requires https except on localhost", () => {
    expect(normalizeServerUrl(" https://x.workers.dev/ ")).toBe("https://x.workers.dev");
    expect(normalizeServerUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(() => normalizeServerUrl("http://x.dev")).toThrow("https");
  });
});
