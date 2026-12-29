import { type App, PluginSettingTab, Setting } from "obsidian";
import type VaultflarePlugin from "./main.ts";
import { statusText } from "./main.ts";
import { ConfirmModal, ConnectModal, EnableEncryptionModal } from "./modals.ts";

export class VaultflareSettingTab extends PluginSettingTab {
  private folders: string | null = null;

  constructor(app: App, private readonly plugin: VaultflarePlugin) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl, plugin } = this;
    const { settings } = plugin;
    const { connection } = settings;
    containerEl.empty();

    const status = new Setting(containerEl).setName(connection ? `Connected to "${settings.vaultId}"` : "Not connected");
    const problems = containerEl.createEl("ul");
    const refresh = () => {
      status.setDesc(statusText(plugin.status));
      problems.empty();
      for (const { path, message } of plugin.problems) problems.createEl("li", { text: `${path}: ${message}` });
      if (plugin.settings.connection !== connection) this.display();
    };
    plugin.onStatusChange = refresh;
    refresh();
    if (connection) {
      status.addButton((b) => b.setButtonText("Sync now").setCta().onClick(() => void plugin.syncNow()));
      status.addButton((b) => b.setButtonText("Disconnect").onClick(() => void plugin.disconnect()));
    } else {
      status.addButton((b) => b.setButtonText("Connect").setCta().onClick(() => new ConnectModal(plugin).open()));
    }

    new Setting(containerEl)
      .setName("Sync automatically")
      .setDesc("Sync shortly after changes on any device. When off, use the ribbon button or the command.")
      .addToggle((t) => t.setValue(settings.autoSync).onChange((v) => void plugin.setAutoSync(v)));
    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Added to the file name when conflicting edits are kept.")
      .addText((t) => t.setValue(plugin.deviceName).onChange((v) => (plugin.deviceName = v)));
    new Setting(containerEl)
      .setName("Excluded folders")
      .setDesc("Folders this device does not sync, one per line. Applied when you close the settings.")
      .addTextArea((t) => t.setValue(settings.excludedFolders.join("\n")).onChange((v) => (this.folders = v)));

    if (!connection) return;
    const encrypted = connection.encryption.mode === "e2e";
    const encryption = new Setting(containerEl)
      .setName("End-to-end encryption")
      .setDesc(encrypted
        ? "On. File names and contents are encrypted on your devices."
        : "Off. Anyone with access to your Cloudflare account can read your notes.");
    if (!encrypted) encryption.addButton((b) => b.setButtonText("Turn on").onClick(() => new EnableEncryptionModal(plugin).open()));
    new Setting(containerEl)
      .setName("Delete remote vault")
      .setDesc("Removes all files and version history from the server. Files on your devices are kept.")
      .addButton((b) => {
        b.setButtonText("Delete").onClick(() =>
          new ConfirmModal(this.app, {
            title: "Delete remote vault?",
            text: "This cannot be undone. Changes that other devices have not synced yet stay on those devices.",
            action: "Delete remote vault",
            typeToConfirm: settings.vaultId,
            onConfirm: () => plugin.deleteRemoteVault(),
          }).open(),
        );
        b.buttonEl.addClass("mod-warning");
      });
  }

  override hide(): void {
    this.plugin.onStatusChange = null;
    if (this.folders === null) return;
    const folders = this.folders.split("\n").map((f) => f.trim()).filter((f) => f !== "");
    this.folders = null;
    if (folders.join("\n") !== this.plugin.settings.excludedFolders.join("\n")) void this.plugin.setExcludedFolders(folders);
  }
}
