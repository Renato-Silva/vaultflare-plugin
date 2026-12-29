import { Notice, Platform, Plugin, requestUrl } from "obsidian";
import {
  type Codec, E2ECodec, type EncryptionParams, HttpError, HttpRemote, type HttpClient, MassDeleteError, PlainCodec,
  SyncAbortedError, SyncEngine, type SyncReport, type SyncState, type VaultInfo, VaultResetError,
} from "./core/index.ts";
import { LiveUpdates } from "./live.ts";
import { ConfirmModal } from "./modals.ts";
import { ObsidianFs, toArrayBuffer } from "./obsidian-fs.ts";
import { SyncScheduler } from "./scheduler.ts";
import { VaultflareSettingTab } from "./settings.ts";
import { StateStore } from "./state-store.ts";

const EDIT_DELAY_MS = 3_000;
const REMOTE_DELAY_MS = 300;
const POLL_MS = 5 * 60_000;
const DEVICE_ID_KEY = "vaultflare-device-id";
const DEVICE_NAME_KEY = "vaultflare-device-name";

interface Settings {
  serverUrl: string;
  vaultId: string;
  /**
   * Set while connected. The encryption mode is remembered here and never re-read from the server,
   * so a hostile server cannot switch an encrypted vault to plaintext.
   */
  connection: { epoch: string; encryption: EncryptionParams } | null;
  autoSync: boolean;
  excludedFolders: string[];
}

export interface Credentials {
  serverUrl: string;
  vaultId: string;
  token: string;
}

interface Session {
  remote: HttpRemote;
  codec: Codec;
  state: SyncState;
  live: LiveUpdates;
}

export type Status =
  | { kind: "disconnected" | "idle" }
  | { kind: "syncing"; done: number; total: number }
  | { kind: "synced"; at: Date }
  /** Will retry without help. */
  | { kind: "waiting"; message: string }
  /** Needs the user. */
  | { kind: "paused"; message: string };

const http: HttpClient = async ({ url, method, headers, body }) => {
  const response = await requestUrl({
    url, method, headers, throw: false,
    contentType: headers["Content-Type"],
    body: body instanceof Uint8Array ? toArrayBuffer(body) : body,
  });
  return { status: response.status, body: response.arrayBuffer };
};

export default class VaultflarePlugin extends Plugin {
  declare settings: Settings;
  status: Status = { kind: "disconnected" };
  problems: SyncReport["problems"] = [];
  onStatusChange: (() => void) | null = null;

  private deviceId = "";
  private store!: StateStore;
  private session: Session | null = null;
  private engine: SyncEngine | null = null;
  private scheduler!: SyncScheduler;
  private statusBar: HTMLElement | null = null;
  private allowMassDelete = false;

  override async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<Settings> | null;
    this.settings = { serverUrl: "", vaultId: "", connection: null, autoSync: true, excludedFolders: [], ...saved };
    this.deviceId = (this.app.loadLocalStorage(DEVICE_ID_KEY) as string | null) ?? crypto.randomUUID();
    this.app.saveLocalStorage(DEVICE_ID_KEY, this.deviceId);
    const folder = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.store = new StateStore(this.app.vault.adapter, `${folder}/sync-state.json`, this.deviceId);
    this.scheduler = new SyncScheduler(() => this.runSync());

    this.statusBar = this.addStatusBarItem();
    this.addSettingTab(new VaultflareSettingTab(this.app, this));
    this.addRibbonIcon("refresh-cw", "Sync vault now", () => void this.syncNow());
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.syncNow() });
    this.setStatus({ kind: "disconnected" });

    // Before the layout is ready the file list is incomplete, which would look like deletions.
    this.app.workspace.onLayoutReady(() => void this.start());
  }

  override onunload(): void {
    this.scheduler.stop();
    this.engine?.abort();
    this.session?.live.stop();
  }

  private async start(): Promise<void> {
    const edited = () => this.auto(EDIT_DELAY_MS, true);
    this.registerEvent(this.app.vault.on("create", edited));
    this.registerEvent(this.app.vault.on("modify", edited));
    this.registerEvent(this.app.vault.on("delete", edited));
    this.registerEvent(this.app.vault.on("rename", edited));
    // Always the main window, even if a popout window has focus.
    const mainDocument = this.app.workspace.containerEl.ownerDocument;
    const resumed = () => {
      if (mainDocument.visibilityState !== "visible") return;
      if (this.settings.autoSync) this.session?.live.connect();
      this.auto(REMOTE_DELAY_MS);
    };
    this.registerDomEvent(mainDocument, "visibilitychange", resumed);
    this.registerDomEvent(window, "online", resumed);
    this.registerInterval(window.setInterval(() => this.auto(0), POLL_MS));
    await this.openSession();
  }

  /** Restores the saved connection. */
  private async openSession(): Promise<void> {
    const { connection } = this.settings;
    if (!connection) return;
    try {
      const token = this.secret("token");
      if (!token) throw new Error("The access token is missing on this device. Disconnect, then connect again.");
      const codec = connection.encryption.mode === "e2e"
        ? await E2ECodec.unlock(this.secret("passphrase"), connection.encryption)
        : new PlainCodec();
      await this.useSession(token, codec, connection.epoch);
    } catch (error) {
      this.setStatus({ kind: "paused", message: messageOf(error) });
    }
  }

  private async useSession(token: string, codec: Codec, epoch: string): Promise<void> {
    const { serverUrl, vaultId } = this.settings;
    this.session?.live.stop();
    const live = new LiveUpdates(serverUrl, vaultId, token, this.deviceId, () => this.auto(REMOTE_DELAY_MS));
    this.session = { remote: new HttpRemote(http, serverUrl, token, vaultId), codec, state: await this.store.load(epoch), live };
    this.setStatus({ kind: "idle" });
    if (this.settings.autoSync) live.start();
    this.auto(0);
  }

  // Connection management, called from the settings tab.

  lookUp({ serverUrl, vaultId, token }: Credentials): Promise<VaultInfo | null> {
    return new HttpRemote(http, serverUrl, token, vaultId).info();
  }

  /** Connects to an existing vault, or creates it when `existing` is null. */
  async connect(credentials: Credentials, existing: VaultInfo | null, passphrase: string | null): Promise<void> {
    await this.scheduler.exclusive(async () => {
      const remote = new HttpRemote(http, credentials.serverUrl, credentials.token, credentials.vaultId);
      let codec: Codec = new PlainCodec();
      let info = existing;
      if (info) {
        if (info.encryption.mode === "e2e") codec = await E2ECodec.unlock(passphrase ?? "", info.encryption);
      } else {
        const created = passphrase === null ? null : await E2ECodec.create(passphrase);
        if (created) codec = created.codec;
        info = await remote.create(created?.encryption ?? { mode: "none" });
      }
      this.settings.serverUrl = credentials.serverUrl;
      this.settings.vaultId = credentials.vaultId;
      await this.adopt(credentials.token, passphrase, codec, info);
    });
    void this.syncNow();
  }

  /** Keeps local files and the remote vault. */
  async disconnect(): Promise<void> {
    this.engine?.abort();
    await this.scheduler.exclusive(() => this.forget());
  }

  async deleteRemoteVault(): Promise<void> {
    const { session, settings: { connection } } = this;
    if (!session || !connection) throw new Error("Not connected.");
    this.engine?.abort();
    await this.scheduler.exclusive(async () => {
      await session.remote.destroy(connection.epoch);
      await this.forget();
    });
  }

  /** Replaces the remote vault with an encrypted copy of this device's files. */
  async enableEncryption(passphrase: string): Promise<void> {
    if (this.settings.excludedFolders.length > 0) {
      throw new Error("Clear the excluded folders and sync first. Otherwise their remote files would be lost.");
    }
    const created = await E2ECodec.create(passphrase);
    await this.scheduler.now();
    if (this.status.kind !== "synced" || this.problems.length > 0) {
      throw new Error("This device must be fully synced first. Resolve the sync problems, then try again.");
    }
    await this.scheduler.exclusive(async () => {
      const { session, settings: { connection } } = this;
      if (!session || !connection) throw new Error("Not connected.");
      const token = this.secret("token");
      await session.remote.destroy(connection.epoch);
      const info = await session.remote.create(created.encryption);
      await this.adopt(token, passphrase, created.codec, info);
    });
    void this.syncNow();
  }

  private async adopt(token: string, passphrase: string | null, codec: Codec, info: VaultInfo): Promise<void> {
    this.app.secretStorage.setSecret(this.secretId("token"), token);
    this.app.secretStorage.setSecret(this.secretId("passphrase"), info.encryption.mode === "e2e" ? (passphrase ?? "") : "");
    this.settings.connection = { epoch: info.epoch, encryption: info.encryption };
    await this.saveSettings();
    await this.useSession(token, codec, info.epoch);
  }

  private async forget(): Promise<void> {
    this.session?.live.stop();
    this.session = null;
    this.problems = [];
    for (const name of ["token", "passphrase"] as const) this.app.secretStorage.setSecret(this.secretId(name), "");
    this.settings.connection = null;
    await this.saveSettings();
    await this.store.clear();
    this.setStatus({ kind: "disconnected" });
  }

  private secretId(name: "token" | "passphrase"): string {
    return `vaultflare-${name}-${this.settings.vaultId}`;
  }
  private secret(name: "token" | "passphrase"): string {
    return this.app.secretStorage.getSecret(this.secretId(name)) ?? "";
  }

  // Settings.

  get deviceName(): string {
    const fallback = Platform.isMobile ? "Mobile" : "Desktop";
    return (this.app.loadLocalStorage(DEVICE_NAME_KEY) as string | null) || fallback;
  }
  set deviceName(name: string) {
    this.app.saveLocalStorage(DEVICE_NAME_KEY, name.trim() || null);
  }

  saveSettings(): Promise<void> {
    return this.saveData(this.settings);
  }

  async setAutoSync(enabled: boolean): Promise<void> {
    this.settings.autoSync = enabled;
    await this.saveSettings();
    const { session } = this;
    if (!session) return;
    if (enabled) {
      session.live.start();
      this.auto(0);
    } else session.live.stop();
  }

  async setExcludedFolders(folders: string[]): Promise<void> {
    await this.scheduler.exclusive(async () => {
      this.settings.excludedFolders = folders;
      await this.saveSettings();
      // Pull everything again, because changes in excluded folders were skipped.
      if (this.session) this.session.state.cursor = 0;
    });
    this.auto(EDIT_DELAY_MS);
  }

  // Syncing.

  private auto(delayMs: number, postpone = false): void {
    if (this.session && this.settings.autoSync && this.status.kind !== "paused") this.scheduler.request(delayMs, postpone);
  }

  async syncNow(): Promise<void> {
    if (!this.session) {
      new Notice(this.status.kind === "paused" ? this.status.message : "Vaultflare is not connected. Open its settings to connect.");
      return;
    }
    await this.scheduler.now();
    const { status, problems } = this;
    if (status.kind === "synced") {
      new Notice(problems.length > 0 ? `Synced, but ${problems.length} file(s) had problems. See Vaultflare settings.` : "Vault synced.");
    } else if (status.kind === "waiting") new Notice(`Sync failed: ${status.message}`);
  }

  /** Returns false if the sync should be retried automatically. */
  private async runSync(): Promise<boolean> {
    const { session } = this;
    if (!session) return true;
    const allowMassDelete = this.allowMassDelete;
    this.allowMassDelete = false;
    this.setStatus({ kind: "syncing", done: 0, total: 0 });
    this.engine = new SyncEngine({
      fs: new ObsidianFs(this.app),
      remote: session.remote,
      codec: session.codec,
      state: session.state,
      saveState: (state) => this.store.save(state),
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      excludedFolders: this.settings.excludedFolders,
      onProgress: (done, total) => this.setStatus({ kind: "syncing", done, total }),
    });
    try {
      const report = await this.engine.sync({ allowMassDelete });
      this.problems = report.problems;
      if (report.conflicts.length > 0) {
        new Notice(`Both versions were kept because of conflicting edits:\n${report.conflicts.join("\n")}`, 15_000);
      }
      if (report.incomplete) {
        this.setStatus({ kind: "waiting", message: "Files kept changing during sync" });
        return !this.settings.autoSync;
      }
      this.setStatus({ kind: "synced", at: new Date() });
      return true;
    } catch (error) {
      return this.syncFailed(error);
    } finally {
      this.engine = null;
    }
  }

  private syncFailed(error: unknown): boolean {
    if (error instanceof SyncAbortedError) {
      this.setStatus({ kind: "idle" });
      return true;
    }
    if (error instanceof MassDeleteError) {
      this.pause(error.message);
      new ConfirmModal(this.app, {
        title: "Delete files everywhere?",
        text: `${error.missing} of ${error.known} synced files are missing on this device. If you did not delete them, cancel and check the vault folder first.`,
        action: `Delete ${error.missing} files on all devices`,
        onConfirm: async () => {
          this.allowMassDelete = true;
          void this.syncNow();
        },
      }).open();
      return true;
    }
    // Retrying cannot fix a rejected token (401), a vault that is gone (404, 409) or a version mismatch (426).
    if (error instanceof VaultResetError || (error instanceof HttpError && [401, 404, 409, 426].includes(error.status))) {
      this.pause(error.message);
      return true;
    }
    if (!(error instanceof HttpError)) console.error("Vaultflare sync failed", error);
    this.setStatus({ kind: "waiting", message: messageOf(error) });
    return !this.settings.autoSync;
  }

  private pause(message: string): void {
    this.setStatus({ kind: "paused", message });
    new Notice(`Vaultflare paused: ${message}`, 15_000);
  }

  private setStatus(status: Status): void {
    this.status = status;
    this.statusBar?.setText(statusText(status));
    this.onStatusChange?.();
  }
}

export function statusText(status: Status): string {
  switch (status.kind) {
    case "disconnected": return "Sync: not connected";
    case "idle": return "Sync: ready";
    case "syncing": return status.total > 0 ? `Syncing ${status.done}/${status.total}` : "Syncing…";
    case "synced": return `Synced ${status.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    case "waiting": return `Sync will retry: ${status.message}`;
    case "paused": return `Sync paused: ${status.message}`;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
