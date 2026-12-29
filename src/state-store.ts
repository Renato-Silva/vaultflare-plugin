import type { DataAdapter } from "obsidian";
import { emptyState, parseState, serializeState, type SyncState } from "./core/index.ts";

/**
 * Stores sync state in the plugin folder, tagged with the device ID. If another tool copies the
 * folder to a second device, that device must ignore the state, or it would read files it does not
 * have yet as deletions.
 */
export class StateStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly adapter: Pick<DataAdapter, "read" | "write" | "exists" | "remove">,
    private readonly path: string,
    private readonly deviceId: string,
  ) {}

  async load(epoch: string): Promise<SyncState> {
    try {
      const saved = JSON.parse(await this.adapter.read(this.path)) as { deviceId?: unknown; state?: unknown };
      const state = saved.deviceId === this.deviceId && typeof saved.state === "string" ? parseState(saved.state) : null;
      if (state?.epoch === epoch) return state;
    } catch {
      // Missing or damaged state only costs a full comparison.
    }
    return emptyState(epoch);
  }

  save(state: SyncState): Promise<void> {
    const text = JSON.stringify({ deviceId: this.deviceId, state: serializeState(state) });
    return this.enqueue(() => this.adapter.write(this.path, text));
  }

  clear(): Promise<void> {
    return this.enqueue(async () => {
      if (await this.adapter.exists(this.path)) await this.adapter.remove(this.path);
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
