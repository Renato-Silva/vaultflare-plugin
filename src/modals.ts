import { type App, type ButtonComponent, Modal, Setting } from "obsidian";
import { normalizeServerUrl, VAULT_ID_RE, type VaultInfo } from "./core/index.ts";
import type VaultflarePlugin from "./main.ts";
import type { Credentials } from "./main.ts";

const MIN_PASSPHRASE = 12;
const LOST_PASSPHRASE = "It cannot be reset. If you lose it, the remote copy is unreadable.";

/** A modal with an error line and an action button that is disabled while it works. */
abstract class FormModal extends Modal {
  private errorEl: HTMLElement | null = null;

  protected addAction(label: string, run: () => Promise<void>, destructive = false): ButtonComponent {
    this.errorEl = this.contentEl.createEl("p", { cls: "mod-warning" });
    let action!: ButtonComponent;
    new Setting(this.contentEl)
      .addButton((button) => {
        action = button.setButtonText(label).onClick(async () => {
          button.setDisabled(true);
          this.showError("");
          try {
            await run();
          } catch (error) {
            this.showError(error instanceof Error ? error.message : String(error));
          } finally {
            button.setDisabled(false);
          }
        });
        if (destructive) button.buttonEl.addClass("mod-warning");
        else button.setCta();
      })
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
    return action;
  }

  protected showError(message: string): void {
    this.errorEl?.setText(message);
  }

  protected addSecret(name: string, desc: string, onChange: (value: string) => void, parent = this.contentEl): void {
    new Setting(parent).setName(name).setDesc(desc).addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "off";
      text.onChange(onChange);
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

function checkNewPassphrase(passphrase: string, repeated: string): void {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use at least ${MIN_PASSPHRASE} characters.`);
  if (passphrase !== repeated) throw new Error("The passphrases do not match.");
}

export interface ConfirmOptions {
  title: string;
  text: string;
  action: string;
  /** If set, the user has to type this to continue. */
  typeToConfirm?: string;
  onConfirm: () => Promise<void>;
}

export class ConfirmModal extends FormModal {
  constructor(app: App, private readonly options: ConfirmOptions) {
    super(app);
  }

  override onOpen(): void {
    const { title, text, action, typeToConfirm, onConfirm } = this.options;
    let typed = "";
    this.setTitle(title);
    this.contentEl.createEl("p", { text });
    if (typeToConfirm) {
      new Setting(this.contentEl).setName(`Type "${typeToConfirm}" to confirm`).addText((t) => t.onChange((v) => (typed = v)));
    }
    this.addAction(action, async () => {
      if (typeToConfirm && typed !== typeToConfirm) throw new Error("The name does not match.");
      await onConfirm();
      this.close();
    }, true);
  }
}

export class ConnectModal extends FormModal {
  private readonly credentials: Credentials;

  constructor(private readonly plugin: VaultflarePlugin) {
    super(plugin.app);
    const { serverUrl, vaultId } = plugin.settings;
    const suggested = plugin.app.vault.getName().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    this.credentials = { serverUrl, vaultId: vaultId || suggested || "main", token: "" };
  }

  override onOpen(): void {
    const { credentials, contentEl } = this;
    contentEl.empty();
    this.setTitle("Connect to your server");
    new Setting(contentEl).setName("Server URL").setDesc("The address of your deployed Worker.").addText((text) =>
      text.setPlaceholder("https://vaultflare.example.workers.dev").setValue(credentials.serverUrl).onChange((v) => (credentials.serverUrl = v)),
    );
    this.addSecret("Access token", "The AUTH_TOKEN secret you set on the Worker.", (v) => (credentials.token = v.trim()));
    new Setting(contentEl).setName("Vault name").setDesc("Use the same name on every device that shares this vault.").addText((text) =>
      text.setValue(credentials.vaultId).onChange((v) => (credentials.vaultId = v.trim())),
    );
    this.addAction("Continue", async () => {
      credentials.serverUrl = normalizeServerUrl(credentials.serverUrl);
      if (!VAULT_ID_RE.test(credentials.vaultId)) throw new Error("The vault name can have up to 40 lowercase letters, numbers and dashes.");
      if (!credentials.token) throw new Error("Enter the access token.");
      const info = await this.plugin.lookUp(credentials);
      if (info) this.showJoin(info);
      else this.showCreate();
    });
  }

  private showJoin(info: VaultInfo): void {
    const encrypted = info.encryption.mode === "e2e";
    let passphrase = "";
    this.contentEl.empty();
    this.setTitle(`Join "${this.credentials.vaultId}"`);
    this.contentEl.createEl("p", {
      text: `This vault already exists and is ${encrypted ? "end-to-end encrypted" : "not end-to-end encrypted"}. The ${this.app.vault.getFiles().length} files on this device will be combined with it. Where a file differs, both versions are kept.`,
    });
    if (encrypted) this.addSecret("Passphrase", "The passphrase chosen when this vault was created.", (v) => (passphrase = v));
    this.addAction("Connect and sync", () => this.finish(info, encrypted ? passphrase : null));
  }

  private showCreate(): void {
    let encrypt = false;
    let passphrase = "";
    let repeated = "";
    this.contentEl.empty();
    this.setTitle(`Create "${this.credentials.vaultId}"`);
    this.contentEl.createEl("p", { text: "There is no vault with this name yet. It will be created from the files on this device." });
    new Setting(this.contentEl)
      .setName("End-to-end encryption")
      .setDesc("Encrypts file names and contents on your devices. Without it, anyone with access to your Cloudflare account can read your notes.")
      .addToggle((toggle) => toggle.setValue(false).onChange((value) => {
        encrypt = value;
        fields.toggle(value);
      }));
    const fields = this.contentEl.createDiv();
    this.addSecret("Passphrase", LOST_PASSPHRASE, (v) => (passphrase = v), fields);
    this.addSecret("Repeat passphrase", "", (v) => (repeated = v), fields);
    fields.toggle(false);
    this.addAction("Create and sync", async () => {
      if (encrypt) checkNewPassphrase(passphrase, repeated);
      await this.finish(null, encrypt ? passphrase : null);
    });
  }

  private async finish(info: VaultInfo | null, passphrase: string | null): Promise<void> {
    await this.plugin.connect(this.credentials, info, passphrase);
    this.close();
  }
}

export class EnableEncryptionModal extends FormModal {
  constructor(private readonly plugin: VaultflarePlugin) {
    super(plugin.app);
  }

  override onOpen(): void {
    let passphrase = "";
    let repeated = "";
    this.setTitle("Turn on end-to-end encryption");
    this.contentEl.createEl("p", {
      text: "This deletes the remote vault, including its version history, and uploads an encrypted copy from this device. Sync your other devices first. Afterwards, disconnect and reconnect each of them with the passphrase.",
    });
    this.addSecret("Passphrase", LOST_PASSPHRASE, (v) => (passphrase = v));
    this.addSecret("Repeat passphrase", "", (v) => (repeated = v));
    this.addAction("Replace remote vault", async () => {
      checkNewPassphrase(passphrase, repeated);
      await this.plugin.enableEncryption(passphrase);
      this.close();
    }, true);
  }
}
