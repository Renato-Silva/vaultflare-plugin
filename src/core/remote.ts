import type { Bytes } from "./bytes.ts";
import {
  type ChangesResponse, type CommitRequest, type CommitResponse, type EncryptionParams, PROTOCOL_HEADER, PROTOCOL_VERSION,
  type VaultInfo,
} from "./protocol.ts";

export interface Remote {
  /** Returns null if the vault does not exist. */
  info(): Promise<VaultInfo | null>;
  changes(since: number): Promise<ChangesResponse>;
  commit(request: CommitRequest): Promise<CommitResponse>;
  missingBlobs(blobIds: string[]): Promise<string[]>;
  putBlob(blobId: string, data: Bytes): Promise<void>;
  /** Returns null if the server no longer has the blob. */
  getBlob(blobId: string): Promise<Bytes | null>;
}

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Bytes;
}
export interface HttpResponse {
  status: number;
  body: ArrayBuffer;
}
/** Injected because Obsidian needs `requestUrl` to avoid CORS, while tests call the Worker directly. */
export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

/** Any failure talking to the server. Status 0 means no response was received. */
export class HttpError extends Error {
  override name = "HttpError";
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Requires https, except for local development. */
export function normalizeServerUrl(input: string): string {
  const url = new URL(input.trim());
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("The server URL must start with https://");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export class HttpRemote implements Remote {
  private readonly base: string;

  constructor(private readonly http: HttpClient, serverUrl: string, private readonly token: string, vaultId: string) {
    this.base = `${normalizeServerUrl(serverUrl)}/v1/vaults/${encodeURIComponent(vaultId)}`;
  }

  private async send(method: string, path: string, body?: unknown): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    };
    let payload: string | Bytes | undefined;
    if (body instanceof Uint8Array) {
      headers["Content-Type"] = "application/octet-stream";
      payload = body as Bytes;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    try {
      return await this.http({ url: this.base + path, method, headers, body: payload });
    } catch (error) {
      throw new HttpError(0, `Could not reach the server: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private static check(response: HttpResponse): HttpResponse {
    if (response.status >= 200 && response.status < 300) return response;
    let message = `Server returned HTTP ${response.status}`;
    if (response.status === 401) message = "The server rejected the access token.";
    else {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(response.body)) as { error?: unknown };
        if (typeof parsed.error === "string") message = parsed.error;
      } catch {
        // Not a JSON error; keep the generic message.
      }
    }
    throw new HttpError(response.status, message);
  }

  private static json<T>(response: HttpResponse): T {
    return JSON.parse(new TextDecoder().decode(HttpRemote.check(response).body)) as T;
  }

  async info(): Promise<VaultInfo | null> {
    const response = await this.send("GET", "");
    return response.status === 404 ? null : HttpRemote.json<VaultInfo>(response);
  }
  async create(encryption: EncryptionParams): Promise<VaultInfo> {
    return HttpRemote.json(await this.send("PUT", "", { encryption }));
  }
  /** Permanently deletes the remote vault and its history. */
  async destroy(epoch: string): Promise<void> {
    HttpRemote.check(await this.send("DELETE", `?epoch=${encodeURIComponent(epoch)}`));
  }
  async changes(since: number): Promise<ChangesResponse> {
    return HttpRemote.json(await this.send("GET", `/changes?since=${since}`));
  }
  async commit(request: CommitRequest): Promise<CommitResponse> {
    return HttpRemote.json(await this.send("POST", "/commit", request));
  }
  async missingBlobs(blobIds: string[]): Promise<string[]> {
    return HttpRemote.json<{ missing: string[] }>(await this.send("POST", "/blobs/missing", { blobIds })).missing;
  }
  async putBlob(blobId: string, data: Bytes): Promise<void> {
    HttpRemote.check(await this.send("PUT", `/blobs/${blobId}`, data));
  }
  async getBlob(blobId: string): Promise<Bytes | null> {
    const response = await this.send("GET", `/blobs/${blobId}`);
    return response.status === 404 ? null : new Uint8Array(HttpRemote.check(response).body);
  }
}
