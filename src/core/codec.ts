import { type Bytes, decodeUtf8, fromBase64, toBase64, toHex, utf8 } from "./bytes.ts";
import type { EncryptionParams, RemoteEntry } from "./protocol.ts";

export interface FileMeta {
  path: string;
  mtime: number;
  size: number;
}

/** Translates between local files and what the server stores. */
export interface Codec {
  fileId(path: string): Promise<string>;
  /** Content address. Keyed in E2E mode, so the server cannot test guesses at the content. */
  blobId(content: Bytes): Promise<string>;
  sealMeta(fileId: string, blobId: string | null, meta: FileMeta): Promise<string>;
  /** Throws if the entry was tampered with or was written with another key. */
  openMeta(entry: Pick<RemoteEntry, "fileId" | "blobId" | "meta">): Promise<FileMeta>;
  sealBlob(blobId: string, content: Bytes): Promise<Bytes>;
  /** Throws if the content does not match `blobId`. */
  openBlob(blobId: string, data: Bytes): Promise<Bytes>;
}

export class IntegrityError extends Error {
  override name = "IntegrityError";
}
export class WrongPassphraseError extends Error {
  override name = "WrongPassphraseError";
  constructor() {
    super("The passphrase does not match this vault.");
  }
}

export const MIN_KDF_ITERATIONS = 600_000;
const MAX_KDF_ITERATIONS = 10_000_000;
const CHECK_TEXT = "vaultflare-key-check-v1";
const IV_BYTES = 12;

function parseMeta(json: string): FileMeta {
  const value = JSON.parse(json) as Partial<FileMeta>;
  if (typeof value.path !== "string" || typeof value.mtime !== "number" || typeof value.size !== "number") {
    throw new IntegrityError("Malformed file metadata");
  }
  return { path: value.path, mtime: value.mtime, size: value.size };
}

abstract class BaseCodec implements Codec {
  abstract fileId(path: string): Promise<string>;
  abstract blobId(content: Bytes): Promise<string>;
  abstract sealBlob(blobId: string, content: Bytes): Promise<Bytes>;
  abstract sealMeta(fileId: string, blobId: string | null, meta: FileMeta): Promise<string>;
  protected abstract decodeMeta(entry: Pick<RemoteEntry, "fileId" | "blobId" | "meta">): Promise<string>;
  protected abstract decodeBlob(blobId: string, data: Bytes): Promise<Bytes>;

  async openMeta(entry: Pick<RemoteEntry, "fileId" | "blobId" | "meta">): Promise<FileMeta> {
    const meta = parseMeta(await this.decodeMeta(entry));
    if ((await this.fileId(meta.path)) !== entry.fileId) throw new IntegrityError("File ID does not match its path");
    return meta;
  }

  async openBlob(blobId: string, data: Bytes): Promise<Bytes> {
    const content = await this.decodeBlob(blobId, data);
    if ((await this.blobId(content)) !== blobId) throw new IntegrityError("Downloaded content failed verification");
    return content;
  }
}

export class PlainCodec extends BaseCodec {
  async fileId(path: string): Promise<string> {
    return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(`path:${path}`))));
  }
  async blobId(content: Bytes): Promise<string> {
    return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", content)));
  }
  async sealMeta(_fileId: string, _blobId: string | null, meta: FileMeta): Promise<string> {
    return JSON.stringify(meta);
  }
  protected async decodeMeta(entry: Pick<RemoteEntry, "meta">): Promise<string> {
    return entry.meta;
  }
  async sealBlob(_blobId: string, content: Bytes): Promise<Bytes> {
    return content;
  }
  protected async decodeBlob(_blobId: string, data: Bytes): Promise<Bytes> {
    return data;
  }
}

interface Keys {
  metaKey: CryptoKey;
  blobKey: CryptoKey;
  pathMac: CryptoKey;
  contentMac: CryptoKey;
}

async function deriveKeys(passphrase: string, salt: Bytes, iterations: number): Promise<Keys> {
  const base = await crypto.subtle.importKey("raw", utf8(passphrase.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const master = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, 256);
  const hkdf = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveKey"]);
  const params = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(`vaultflare/v1/${info}`) });
  const aes = (info: string) =>
    crypto.subtle.deriveKey(params(info), hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const mac = (info: string) =>
    crypto.subtle.deriveKey(params(info), hkdf, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  const [metaKey, blobKey, pathMac, contentMac] = await Promise.all([aes("meta"), aes("blob"), mac("path"), mac("content")]);
  return { metaKey, blobKey, pathMac, contentMac };
}

async function seal(key: CryptoKey, aad: string, plain: Bytes): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, key, plain);
  const out = new Uint8Array(IV_BYTES + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), IV_BYTES);
  return out;
}

async function open(key: CryptoKey, aad: string, data: Bytes): Promise<Bytes> {
  try {
    const iv = data.subarray(0, IV_BYTES);
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, key, data.subarray(IV_BYTES)),
    );
  } catch {
    throw new IntegrityError("Could not decrypt data from the server");
  }
}

export class E2ECodec extends BaseCodec {
  private constructor(private readonly keys: Keys) {
    super();
  }

  /** Generates parameters for a new encrypted vault. */
  static async create(
    passphrase: string,
    iterations = MIN_KDF_ITERATIONS,
  ): Promise<{ codec: E2ECodec; encryption: EncryptionParams }> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const keys = await deriveKeys(passphrase, salt, iterations);
    const check = toBase64(await seal(keys.metaKey, "check", utf8(CHECK_TEXT)));
    return {
      codec: new E2ECodec(keys),
      encryption: { mode: "e2e", kdf: "PBKDF2-SHA256", iterations, salt: toBase64(salt), check },
    };
  }

  /** `minIterations` stops a hostile server from weakening the key derivation. */
  static async unlock(passphrase: string, params: EncryptionParams, minIterations = MIN_KDF_ITERATIONS): Promise<E2ECodec> {
    if (params.mode !== "e2e") throw new Error("This vault is not encrypted.");
    if (params.kdf !== "PBKDF2-SHA256" || params.iterations < minIterations || params.iterations > MAX_KDF_ITERATIONS) {
      throw new IntegrityError("The server sent unsafe encryption parameters");
    }
    const keys = await deriveKeys(passphrase, fromBase64(params.salt), params.iterations);
    try {
      const text = decodeUtf8(await open(keys.metaKey, "check", fromBase64(params.check)));
      if (text !== CHECK_TEXT) throw new WrongPassphraseError();
    } catch {
      throw new WrongPassphraseError();
    }
    return new E2ECodec(keys);
  }

  async fileId(path: string): Promise<string> {
    return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", this.keys.pathMac, utf8(path))));
  }
  async blobId(content: Bytes): Promise<string> {
    return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", this.keys.contentMac, content)));
  }
  // Binding the blob ID stops the server from pairing one version's metadata with another's content.
  async sealMeta(fileId: string, blobId: string | null, meta: FileMeta): Promise<string> {
    return toBase64(await seal(this.keys.metaKey, `meta:${fileId}:${blobId ?? "deleted"}`, utf8(JSON.stringify(meta))));
  }
  protected async decodeMeta(entry: Pick<RemoteEntry, "fileId" | "blobId" | "meta">): Promise<string> {
    const aad = `meta:${entry.fileId}:${entry.blobId ?? "deleted"}`;
    const text = decodeUtf8(await open(this.keys.metaKey, aad, fromBase64(entry.meta)));
    if (text === null) throw new IntegrityError("Malformed file metadata");
    return text;
  }
  sealBlob(blobId: string, content: Bytes): Promise<Bytes> {
    return seal(this.keys.blobKey, `blob:${blobId}`, content);
  }
  protected decodeBlob(blobId: string, data: Bytes): Promise<Bytes> {
    return open(this.keys.blobKey, `blob:${blobId}`, data);
  }
}
