const isControl = (char: string) => char.charCodeAt(0) < 0x20;

/**
 * Paths come from the server, so they are checked before touching the disk. Rejecting dot segments
 * also keeps a hostile server from writing plugin code into `.obsidian`.
 */
export function isSafePath(path: string): boolean {
  if (path === "" || path.length > 4096 || path.includes("\\") || path.includes("\0") || /^[a-zA-Z]:/.test(path)) return false;
  return path.split("/").every((segment) => segment !== "" && !segment.startsWith("."));
}

/** True if `path` is one of `folders` or is inside one. */
export function isExcluded(path: string, folders: readonly string[]): boolean {
  return folders.some((folder) => {
    const f = folder.trim().replace(/^\/+|\/+$/g, "");
    return f !== "" && (path === f || path.startsWith(`${f}/`));
  });
}

/** "Notes/Idea.md" becomes "Notes/Idea (conflict 2026-01-02 1504 Phone).md". */
export function conflictPath(path: string, device: string, now: Date, attempt = 0): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const [stem, ext] = dot > slash + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}${p(now.getMinutes())}`;
  const name = [...device.replace(/[\\/:*?"<>|#^[\]]/g, "")].filter((c) => !isControl(c)).join("").trim() || "device";
  return `${stem} (conflict ${stamp} ${name}${attempt > 0 ? ` ${attempt + 1}` : ""})${ext}`;
}
