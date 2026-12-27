import { watchKey, type TorboxKind } from "./downloads";

/**
 * The downloads Aster should install on its own once they finish, remembered in the webview so a
 * download that completes after a restart is still picked up. Only what the player added while
 * auto-install was on gets here: an old queue in TorBox is left alone.
 */

const KEY = "aster.torboxWatch";
const LIMIT = 100;

function read(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function write(keys: string[]): string[] {
  const kept = keys.slice(0, LIMIT);
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    /* storage unavailable: the list lives for this session only */
  }
  return kept;
}

export const watchedDownloads = (): string[] => read();

export function watchDownload(kind: TorboxKind, id: number): string[] {
  const key = watchKey(kind, id);
  const keys = read().filter((saved) => saved !== key);
  return write([key, ...keys]);
}

export function unwatchDownload(key: string): string[] {
  return write(read().filter((saved) => saved !== key));
}
