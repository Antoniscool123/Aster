import { isTauri } from "./api";
import { invoke } from "./asterApi";
import {
  kindOfSource, nameOfSource,
  type InstallJob, type InstallRequest, type LinkRequest, type PageLink,
  type TorboxAccount, type TorboxAdded, type TorboxEntry, type TorboxKind,
} from "./downloads";

export * from "./downloads";

/**
 * Downloads through TorBox, and what Aster does with them: unpack the archive into a folder the
 * player chose and add the program inside it to the library (torbox.rs). The links are the
 * player's own; nothing is searched for here.
 */

export const torboxAccount = () =>
  isTauri ? invoke<TorboxAccount>("torbox_account") : Promise.resolve(mockAccount());

export const torboxConnect = (key: string) =>
  isTauri ? invoke<TorboxAccount>("torbox_connect", { key }) : mockConnect(key);

export const torboxForget = () => (isTauri ? invoke<void>("torbox_forget") : mockForget());

export const torboxDownloads = () => (isTauri ? invoke<TorboxEntry[]>("torbox_downloads") : Promise.resolve(mockEntries()));

export const torboxAdd = (kind: TorboxKind, source: string, name?: string): Promise<TorboxAdded> =>
  isTauri ? invoke<TorboxAdded>("torbox_add", { kind, source, name: name ?? null }) : mockAdd(source);

export const torboxRemove = (kind: TorboxKind, id: number) =>
  isTauri ? invoke<void>("torbox_remove", { kind, id }) : mockRemove(id);

export const torboxInstall = (request: InstallRequest) => (isTauri ? invoke<InstallJob>("torbox_install", { request }) : mockStart(request.name, request.folder));

export const torboxInstallArchive = (archive: string, name: string, folder: string) =>
  isTauri ? invoke<InstallJob>("torbox_install_archive", { request: { archive, name, folder } }) : mockStart(name || "Game", folder);

/** The files a page offers, so one can be installed without leaving Aster. */
export const downloadLinks = (url: string): Promise<PageLink[]> =>
  isTauri ? invoke<PageLink[]>("download_links", { url }) : mockLinks(url);

/** Installs a file from a link: the same pipeline as a TorBox download, without TorBox. */
export const downloadInstall = (request: LinkRequest): Promise<InstallJob> =>
  isTauri ? invoke<InstallJob>("download_install", { request }) : mockStart(request.name || "Game", request.folder);

/** A .torrent file from this PC goes to TorBox as it is, the way a magnet link does. */
export const torboxAddTorrent = (path: string): Promise<TorboxAdded> =>
  isTauri ? invoke<TorboxAdded>("torbox_add_torrent", { path }) : mockAdd("magnet:?xt=urn:btih:mock");

/** The folder a browser saves torrents in, where the browser starts. */
export const torrentFolder = (): Promise<string> =>
  isTauri ? invoke<string>("torrent_folder") : Promise.resolve("");

/** Deletes a game Aster installed: its folder, then its place in the library. */
export const downloadDelete = (id: string): Promise<void> =>
  isTauri ? invoke<void>("download_delete", { id }) : Promise.resolve();

export const torboxJobs = () => (isTauri ? invoke<InstallJob[]>("torbox_jobs") : Promise.resolve(mockJobs));

export const torboxCancel = (id: number) => (isTauri ? invoke<boolean>("torbox_cancel", { id }) : Promise.resolve(false));

/** Every change of every install, for as long as the page is open. */
export function watchTorboxJobs(listener: (job: InstallJob) => void): () => void {
  if (!isTauri) {
    mockListeners.add(listener);
    return () => mockListeners.delete(listener);
  }
  let stop: (() => void) | undefined;
  let cancelled = false;
  void import("@tauri-apps/api/event").then(async ({ listen }) => {
    const unlisten = await listen<InstallJob>("aster:torbox-job", (event) => listener(event.payload));
    if (cancelled) unlisten();
    else stop = unlisten;
  });
  return () => {
    cancelled = true;
    stop?.();
  };
}

// ---- In the browser, where there is no backend: enough to see and shape the page.

const mockListeners = new Set<(job: InstallJob) => void>();
let mockJobs: InstallJob[] = [];
let mockLinked = true;
let mockNext = 1;
let mockAdds = 0;
let mockEntriesLoaded = false;

function mockAccount(): TorboxAccount {
  return { linked: mockLinked, email: mockLinked ? "you@example.com" : "", plan: mockLinked ? "Essential" : "" };
}

function mockConnect(key: string): Promise<TorboxAccount> {
  if (key.trim().length < 8) return Promise.reject("Paste your TorBox API key from torbox.app/settings");
  mockLinked = true;
  return Promise.resolve(mockAccount());
}

function mockForget() {
  mockLinked = false;
  mockEntriesLoaded = false;
  return Promise.resolve();
}

type Sample = { kind: TorboxKind; id: number; name: string; size: number; ready: boolean; state?: string };

/** Enough of a queue to see the pages turn, and the states a download can be in. */
const SAMPLE: Sample[] = [
  { kind: "torrent", id: 4021, name: "Nightshift Delivery (2024) repack", size: 41_869_737_984, ready: false },
  { kind: "link", id: 4022, name: "Little Ferry — demo.zip", size: 734_003_200, ready: true },
  { kind: "torrent", id: 4023, name: "Megabonk-SteamRIP.com.rar", size: 1_284_000_000, ready: true },
  { kind: "usenet", id: 4024, name: "Hollow Knight — GOG", size: 9_126_000_000, ready: false, state: "paused" },
  { kind: "torrent", id: 4025, name: "Cathedral of Salt (2023)", size: 22_400_000_000, ready: true },
  { kind: "link", id: 4026, name: "aster-soundtrack.flac", size: 402_000_000, ready: true },
  { kind: "torrent", id: 4027, name: "Tin Road", size: 6_800_000_000, ready: false },
  { kind: "link", id: 4028, name: "demo-windows.zip", size: 118_000_000, ready: true },
  { kind: "torrent", id: 4029, name: "The Long Field (Director's Cut)", size: 33_600_000_000, ready: false, state: "stalled" },
];

function mockEntries(): TorboxEntry[] {
  if (!mockLinked) return [];
  mockEntriesLoaded = true;
  return SAMPLE.map(({ kind, id, name, size, ready, state }) => ({
    kind, id, name, size, received: ready ? size : Math.round(size * 0.38), speed: ready || state ? 0 : 11 * 1024 ** 2,
    eta: ready || state ? null : 1_280, state: state ?? (ready ? "completed" : "downloading"), ready, files: [],
  }));
}

function mockAdd(source: string): Promise<TorboxAdded> {
  const kind = kindOfSource(source);
  if (!kind) return Promise.reject("Paste a magnet link, an NZB link or a link to a file");
  const id = 4030 + SAMPLE.length;
  if (mockEntriesLoaded) {
    const row: Sample = { kind, id, name: nameOfSource(source) || "New download", size: 1_500_000_000, ready: false };
    SAMPLE.unshift(row);
    // In the browser the download finishes by itself, so the rest of the page can be seen working.
    window.setTimeout(() => { row.ready = true; row.state = "completed"; }, 15_000);
  }
  mockAdds += 1;
  return Promise.resolve({ id, hash: "", cached: mockAdds % 2 === 1 });
}

function mockRemove(id: number) {
  const index = SAMPLE.findIndex((row) => row.id === id);
  if (index >= 0) SAMPLE.splice(index, 1);
  return Promise.resolve();
}

function mockLinks(url: string): Promise<PageLink[]> {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return Promise.reject("That is not a link");
  }
  const base = nameOfSource(parsed.toString()) || "Game";
  if (/\.(zip|7z|rar|tar|gz)$/i.test(parsed.pathname)) return Promise.resolve([{ url: parsed.toString(), name: base }]);
  // In the browser there is no page to read: two files stand in for the ones it would offer.
  return Promise.resolve([
    { url: `${parsed.origin}/files/${base}.zip`, name: `${base}.zip` },
    { url: `${parsed.origin}/files/${base} setup.rar`, name: `${base} setup.rar` },
  ]);
}

/** The same steps the backend takes, at a speed that shows them. */
function mockStart(name: string, folder: string): Promise<InstallJob> {
  const job: InstallJob = { id: mockNext++, name, phase: "download", received: 0, total: 900 * 1024 ** 2, folder, message: null, game: null };
  mockJobs = [...mockJobs, job];
  let received = 0;
  const timer = window.setInterval(() => {
    if (job.phase === "download") {
      received = Math.min(job.total, received + 90 * 1024 ** 2);
      job.received = received;
      if (received >= job.total) {
        job.phase = "extract";
        job.received = 0;
        job.total = 0;
      }
    } else if (job.phase === "extract") {
      job.phase = "import";
    } else if (job.phase === "import") {
      job.phase = "done";
      job.game = name;
      job.message = null;
      window.clearInterval(timer);
    }
    for (const listener of mockListeners) listener({ ...job });
  }, 700);
  return Promise.resolve(job);
}
