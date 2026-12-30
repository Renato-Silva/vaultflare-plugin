# Vaultflare

Sync your Obsidian vault across desktop and mobile through a Cloudflare Worker you own. End-to-end encryption is optional.

![A line typed in Obsidian on the desktop appears in the mobile layout a few seconds later, and a box ticked there updates the desktop](https://raw.githubusercontent.com/Renato-Silva/vaultflare-plugin/main/docs/demo.gif)

*Two Obsidian windows on one computer, one in the mobile layout. The sync wait was shortened for this recording; changes normally take about 4–6 seconds to appear.*

## Set up

1. Deploy the server from [vaultflare-worker](https://github.com/Renato-Silva/vaultflare-worker). It needs a Cloudflare account with R2 turned on. Save the access token you choose.
2. Install the plugin on each device:
   - **Community plugins:** in Obsidian, go to Settings → Community plugins → Browse, search for Vaultflare, and install and enable it.
   - **By hand, on desktop:** put `main.js` and `manifest.json` from the latest release in `<your vault>/.obsidian/plugins/vaultflare/`, then enable Vaultflare under Community plugins.
3. Open the plugin's settings, choose Connect, and enter the Worker's URL, the access token and a vault name. Use the same vault name on every device.

Obsidian 1.11.4 or later is required.

Back up your vault before connecting it for the first time.

## How it behaves

- **Edits on two devices:** changes to different lines of a Markdown or text file are merged. If they overlap, the file is over 1 MB or another type, or a device was offline for longer than the version history, both versions are kept and one is named `Note (conflict <date> <device>).md`.
- **Edit and delete:** the edit wins.
- **Deletions** from other devices follow your "Deleted files" setting in Obsidian. Avoid "Permanently delete" if you want to be able to recover them. If more than half of the synced files (and at least 10) disappear from a device, sync pauses and asks first.
- **Old versions** stay on the server for 30 days (configurable on the Worker), so that devices that were offline can still merge. There is no screen for browsing them yet.
- **Mobile** syncs only while Obsidian is open.

## Not synced

- The `.obsidian` folder, other dotfiles, and empty folders.
- Files larger than 95 MB.

Renames are synced as a delete and a create. If a note is renamed on one device while being edited on another, you end up with both.

## Compared with the alternatives

Vaultflare is for people who want to sync through their own Cloudflare account, with no server to maintain and conflict merging included. It is new and has had far less real-world use than the options below.

|  | Vaultflare | [Obsidian Sync](https://obsidian.md/sync) | [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync) | [Remotely Save](https://github.com/remotely-save/remotely-save) |
| --- | --- | --- | --- | --- |
| **Where notes are stored** | Your Cloudflare account | Obsidian's servers | Your CouchDB server or S3-compatible storage such as R2, or directly between devices | S3-compatible storage, Dropbox, OneDrive, WebDAV and others |
| **Cost** | Your Cloudflare usage | From $4 a month, billed yearly | Your server or storage | Your storage; some features and services need the paid PRO version |
| **When it syncs** | A few seconds after you stop typing | Automatically | Continuously with CouchDB or peer-to-peer; on save or on a schedule with S3-compatible storage | Manually, on save or on a schedule |
| **Same note edited on two devices** | Merges separate edits, otherwise keeps both versions | Merges Markdown, or creates a conflict file if you prefer | Merges separate edits, otherwise asks you | Keeps the newer or larger file; PRO can merge small Markdown files or keep both |
| **End-to-end encryption** | Optional | On by default | Optional | Optional |
| **Syncs Obsidian settings, themes and plugins** | No | Yes | Yes, optional | Experimental, optional |
| **Browse and restore old versions** | No | Yes | Yes | Not in the plugin |

Which to choose:

- **Obsidian Sync** if you want the least setup, official support, shared vaults or synced settings, and don't mind paying.
- **Self-hosted LiveSync** if you want continuous sync, your own hardware or peer-to-peer sync, and don't mind more configuration.
- **Remotely Save** if you want to use storage you already have, such as Dropbox, OneDrive or WebDAV.
- **Vaultflare** if you want near-live sync and merging through Cloudflare, and can do without synced settings and a version browser.

Based on each project's public documentation in December 2026. If something is wrong or out of date, please open an issue.

## Security

- The plugin connects only to the server URL you enter. It has no telemetry.
- It lists every file in your vault to detect changes, and reads and writes the files it syncs. Excluded folders are not uploaded.
- Release files are signed. To check that one was built from this repository, run `gh attestation verify main.js --repo Renato-Silva/vaultflare-plugin`.
- The access token gives full access to every vault on the Worker. It is kept in Obsidian's secret storage, as is the passphrase, and not in the plugin folder.
- With encryption off, anyone with access to the Cloudflare account can read your files.
- With encryption on, names and contents are encrypted with AES-256-GCM. Keys come from your passphrase through PBKDF2-SHA256 (600,000 iterations) and HKDF. The server still sees the number of files, their approximate sizes, and when they change. It could also withhold changes or present an old version as current.
- Turning encryption on later replaces the remote vault. Other devices then have to reconnect with the passphrase.
- The encryption has not been independently audited.

## Development

```sh
npm install
npm run dev        # rebuilds dist/ on change
npm test
npm run typecheck
```

`src/core` holds the protocol, encryption and sync engine, and does not depend on Obsidian. `src/core/protocol.ts` must stay identical to `src/protocol.ts` in vaultflare-worker.

To release, update the version in `manifest.json`, `package.json` and `versions.json`, then push a tag with the same version and no `v`. The release workflow does the rest.
