import { type App, PluginSettingTab, requireApiVersion, Setting } from "obsidian";
import type VaultflarePlugin from "./main.ts";
import { statusText } from "./main.ts";
import { ConfirmModal, ConnectModal, EnableEncryptionModal } from "./modals.ts";

interface Definition {
  name: string;
  desc?: string;
  render: (setting: Setting) => void;
}

export class VaultflareSettingTab extends PluginSettingTab {
  private folders: string | null = null;

  constructor(app: App, private readonly plugin: VaultflarePlugin) {
    super(app, plugin);
  }

  /** Obsidian 1.13 and later render these and include them in settings search. */
  override getSettingDefinitions(): Definition[] {
    const { plugin } = this;
    const { settings } = plugin;
    const { connection } = settings;
    const definitions: Definition[] = [
      {
        name: connection ? `Connected to "${settings.vaultId}"` : "Not connected",
        render: (setting) => {
          this.showStatus(setting);
          if (connection) {
            setting.addButton((b) => b.setButtonText("Sync now").setCta().onClick(() => void plugin.syncNow()));
            setting.addButton((b) => b.setButtonText("Disconnect").onClick(() => void plugin.disconnect()));
          } else {
            setting.addButton((b) => b.setButtonText("Connect").setCta().onClick(() => new ConnectModal(plugin).open()));
          }
        },
      },
      {
        name: "Sync automatically",
        desc: "Sync shortly after changes on any device. When off, use the ribbon button or the command.",
        render: (setting) => {
          setting.addToggle((t) => t.setValue(settings.autoSync).onChange((v) => void plugin.setAutoSync(v)));
        },
      },
      {
        name: "Device name",
        desc: "Added to the file name when conflicting edits are kept.",
        render: (setting) => {
          setting.addText((t) => t.setValue(plugin.deviceName).onChange((v) => (plugin.deviceName = v)));
        },
      },
      {
        name: "Excluded folders",
        desc: "Folders this device does not sync, one per line. Applied when you close the settings.",
        render: (setting) => {
          const value = this.folders ?? settings.excludedFolders.join("\n");
          setting.addTextArea((t) => t.setValue(value).onChange((v) => (this.folders = v)));
        },
      },
    ];
    if (!connection) return definitions;

    const encrypted = connection.encryption.mode === "e2e";
    definitions.push(
      {
        name: "End-to-end encryption",
        desc: encrypted
          ? "On. File names and contents are encrypted on your devices."
          : "Off. Anyone with access to your Cloudflare account can read your notes.",
        render: (setting) => {
          if (encrypted) return;
          setting.addButton((b) => b.setButtonText("Turn on").onClick(() => new EnableEncryptionModal(plugin).open()));
        },
      },
      {
        name: "Delete remote vault",
        desc: "Removes all files and version history from the server. Files on your devices are kept.",
        render: (setting) => {
          setting.addButton((b) => {
            b.setButtonText("Delete").onClick(() => this.confirmDelete());
            b.buttonEl.addClass("mod-warning");
          });
        },
      },
    );
    return definitions;
  }

  /** Only called by Obsidian versions before 1.13. */
  override display(): void {
    this.renderAll();
  }

  private renderAll(): void {
    this.containerEl.empty();
    for (const { name, desc, render } of this.getSettingDefinitions()) {
      const setting = new Setting(this.containerEl).setName(name);
      if (desc) setting.setDesc(desc);
      render(setting);
    }
  }

  override hide(): void {
    this.plugin.onStatusChange = null;
    if (this.folders !== null) {
      const folders = this.folders.split("\n").map((f) => f.trim()).filter((f) => f !== "");
      this.folders = null;
      if (folders.join("\n") !== this.plugin.settings.excludedFolders.join("\n")) void this.plugin.setExcludedFolders(folders);
    }
    super.hide();
  }

  private showStatus(setting: Setting): void {
    const { plugin } = this;
    const { connection } = plugin.settings;
    const show = () => {
      setting.setDesc(createFragment((fragment) => {
        fragment.createDiv({ text: statusText(plugin.status) });
        if (plugin.problems.length === 0) return;
        const list = fragment.createEl("ul");
        for (const { path, message } of plugin.problems) list.createEl("li", { text: `${path}: ${message}` });
      }));
    };
    plugin.onStatusChange = () => {
      if (plugin.settings.connection === connection) show();
      else if (requireApiVersion("1.13.0")) this.update();
      else this.renderAll();
    };
    show();
  }

  private confirmDelete(): void {
    new ConfirmModal(this.app, {
      title: "Delete remote vault?",
      text: "This cannot be undone. Changes that other devices have not synced yet stay on those devices.",
      action: "Delete remote vault",
      typeToConfirm: this.plugin.settings.vaultId,
      onConfirm: () => this.plugin.deleteRemoteVault(),
    }).open();
  }
}
