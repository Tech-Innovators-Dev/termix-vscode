/** What the sandboxed page may ask its tab to do. The person decides each one. */
export type PageRequest =
  | { kind: "open"; url: string }
  | { kind: "save"; name: string; blob: Blob }
  | { kind: "paste"; id: number }
  | { kind: "window" };

const MAX_URL_LENGTH = 2048;
const MAX_NAME_LENGTH = 200;

/**
 * Reads a message from the page, which may be under a hostile host's control:
 * anything not exactly as expected is dropped. A link to Termix itself is
 * never passed on, since it would open with the person's login.
 */
export function readPageRequest(
  data: unknown,
  termixHost: string,
): PageRequest | null {
  if (!data || typeof data !== "object") return null;
  const { termix, kind, url, name, blob, id } = data as Record<string, unknown>;
  if (termix !== "vscode") return null;

  if (kind === "paste") {
    return Number.isSafeInteger(id) ? { kind, id: id as number } : null;
  }
  if (kind === "save") {
    if (typeof name !== "string" || !(blob instanceof Blob)) return null;
    // Invisible and direction changing characters could show another ending.
    const file = name
      .split(/[\\/]/)
      .at(-1)!
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .slice(0, MAX_NAME_LENGTH);
    return { kind, name: file || "download", blob };
  }
  if (kind === "open") {
    if (typeof url !== "string" || url.length > MAX_URL_LENGTH) return null;
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return null;
    }
    if (target.protocol !== "https:" && target.protocol !== "http:")
      return null;
    if (target.username || target.password) return null;
    if (target.hostname === new URL(`http://${termixHost}`).hostname)
      return { kind: "window" };
    return { kind, url: target.href };
  }
  return null;
}
