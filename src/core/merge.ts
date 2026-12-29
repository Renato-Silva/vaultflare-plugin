import { diff3Merge } from "node-diff3";
import { type Bytes, decodeUtf8, utf8 } from "./bytes.ts";

const MAX_MERGE_BYTES = 1024 * 1024;

export function isMergeable(path: string): boolean {
  return /\.(md|markdown|txt)$/i.test(path);
}

/** Line-based 3-way merge. Returns null when edits overlap or an input is not mergeable text. */
export function mergeText(base: Bytes, local: Bytes, remote: Bytes): Bytes | null {
  if (Math.max(base.length, local.length, remote.length) > MAX_MERGE_BYTES) return null;
  const [o, a, b] = [decodeUtf8(base), decodeUtf8(local), decodeUtf8(remote)];
  if (o === null || a === null || b === null) return null;
  const lines: string[] = [];
  for (const region of diff3Merge(a.split("\n"), o.split("\n"), b.split("\n"), { excludeFalseConflicts: true })) {
    if (!region.ok) return null;
    for (const line of region.ok) lines.push(line);
  }
  return utf8(lines.join("\n"));
}
