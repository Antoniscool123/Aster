/**
 * What the Downloads page lists, and the arithmetic behind it: no backend, no network. The two
 * halves that touch TorBox live in torbox.ts; the page itself in views/Downloads.tsx.
 */

export type TorboxKind = "torrent" | "usenet" | "link";

export type TorboxAccount = { linked: boolean; email: string; plan: string };

export type TorboxFile = { id: number; name: string; size: number };

export type TorboxEntry = {
  kind: TorboxKind;
  id: number;
  name: string;
  size: number;
  received: number;
  /** Bytes per second, while TorBox transfers it. */
  speed: number;
  /** Seconds, when TorBox can say. */
  eta: number | null;
  state: string;
  /** Finished on TorBox's side: it can be installed now. */
  ready: boolean;
  files: TorboxFile[];
};

export type JobPhase = "download" | "extract" | "import" | "done" | "failed" | "cancelled";

export type InstallJob = {
  id: number;
  name: string;
  phase: JobPhase;
  received: number;
  total: number;
  folder: string;
  message: string | null;
  game: string | null;
};

export type InstallRequest = { kind: TorboxKind; id: number; fileId?: number | null; name: string; folder: string };

/** How often the page reads the TorBox queue again while it is open. */
/** What TorBox answered when a link was added; `cached` is null when it could not be known. */
export type TorboxAdded = { id: number; hash: string; cached: boolean | null };

/** A file a page offers, as the picker shows it. */
export type PageLink = { url: string; name: string };

/** A file on the web, installed without TorBox: where it is, what to call it, where it goes. */
export type LinkRequest = { url: string; name?: string; folder: string };

export const QUEUE_REFRESH_MS = 5000;
/** The queue is read this often while installs finish on their own, page open or not. */
export const WATCH_REFRESH_MS = 20_000;

/** A download is known across restarts by its kind and TorBox's id for it. */
export function watchKey(kind: TorboxKind, id: number): string {
  return `${kind}:${id}`;
}

/** Which of TorBox's three lists a pasted link belongs to, or nothing when it isn't one. */
export function kindOfSource(source: string): TorboxKind | null {
  const text = source.trim().toLowerCase();
  if (text.startsWith("magnet:?")) return "torrent";
  if (!/^https?:\/\//.test(text)) return null;
  const path = text.split(/[?#]/)[0];
  // An NZB is a file TorBox fetches from a news indexer; anything else is a plain link.
  return path.endsWith(".nzb") ? "usenet" : "link";
}

/** The name a link gives its download, as TorBox and Aster would show it. */
export function nameOfSource(source: string): string {
  const text = source.trim();
  if (text.startsWith("magnet:?")) {
    const magnet = text.slice("magnet:?".length);
    for (const pair of magnet.split("&")) {
      if (pair.toLowerCase().startsWith("dn=")) {
        try {
          return decodeURIComponent(pair.slice(3).replaceAll("+", " ")).trim();
        } catch {
          return pair.slice(3).trim();
        }
      }
    }
    return "";
  }
  let last = "";
  try {
    last = new URL(text).pathname.split("/").filter(Boolean).pop() ?? "";
  } catch {
    return "";
  }
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** The folder the game will take, cleaned as the backend cleans it: what the page shows before installing. */
export function folderName(name: string): string {
  const cleaned = name
    .trim()
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  return cleaned.replace(/[. ]+$/, "");
}

/** How much of a download TorBox already has, from 0 to 1. */
export function entryProgress(entry: TorboxEntry): number {
  if (entry.ready) return 1;
  if (entry.size <= 0) return 0;
  return Math.min(1, Math.max(0, entry.received / entry.size));
}

/** How far an install has come; nothing while the step can't say (unpacking with 7-Zip). */
export function jobProgress(job: InstallJob): number | null {
  if (job.phase === "done") return 1;
  if (job.total <= 0) return null;
  return Math.min(1, Math.max(0, job.received / job.total));
}

/**
 * The installs that have just finished, each of them once: `seen` holds the phase every job was
 * last known by, and is updated as the list is read. A job that is already done the first time it
 * is seen was finished before the page looked, and is not news — without that, opening the page
 * would announce every game installed since Aster started, and every progress event of the next
 * install would announce the one before it again.
 */
export function finishedSince(jobs: InstallJob[], seen: Map<number, JobPhase>): InstallJob[] {
  const fresh: InstallJob[] = [];
  for (const job of jobs) {
    const was = seen.get(job.id);
    seen.set(job.id, job.phase);
    if (job.phase === "done" && job.game && was !== undefined && was !== "done") fresh.push(job);
  }
  return fresh;
}

export function jobRunning(job: InstallJob): boolean {
  return job.phase === "download" || job.phase === "extract" || job.phase === "import";
}

/** What the page lists: the ones ready to install first, then the ones still coming down. */
export function sortEntries(entries: TorboxEntry[]): TorboxEntry[] {
  return [...entries].sort((a, b) => Number(b.ready) - Number(a.ready) || b.id - a.id);
}
