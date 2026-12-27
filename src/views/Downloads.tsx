import { useEffect, useId, useRef, useState } from "react";
import { motion } from "motion/react";
import { api, isTauri } from "../api";
import { patchAster } from "../aster";
import {
  browserAddress, closeBrowserPage, openBrowserPage, placeBrowserPage, reloadBrowserPage, showBrowserPage,
  startAddress, stepBrowserPage, watchBrowserDownloads, watchBrowserPage, type BrowserBounds, type BrowserDownload,
} from "../browser";
import { ActionConfirmation } from "../components/ActionConfirmation";
import { AsterIcon } from "../components/AsterIcon";
import { AsterLoader } from "../components/AsterLoader";
import { HintGlyphButton, useHints, type Hint } from "../components/Hints";
import { KeyFlow } from "../components/KeyFlow";
import { TextPrompt } from "../components/TextPrompt";
import { errorText, t } from "../i18n";
import { Layer, useInput } from "../input";
import { ease, spring } from "../motion";
import { openGameDetails, rescan, toast, useStore } from "../store";
import {
  downloadInstall, downloadLinks, entryProgress, finishedSince, folderName, jobProgress, jobRunning, kindOfSource, nameOfSource, QUEUE_REFRESH_MS,
  sortEntries, torboxAccount, torboxAdd, torboxConnect, torboxDownloads, torboxForget, torboxInstall,
  torboxAddTorrent, torboxInstallArchive, torboxJobs, torboxRemove, torboxCancel, torrentFolder, watchKey,
  watchTorboxJobs, WATCH_REFRESH_MS, downloadDelete,
  type InstallJob, type JobPhase, type PageLink, type TorboxAccount, type TorboxEntry, type TorboxKind,
} from "../torbox";
import { unwatchDownload, watchDownload, watchedDownloads } from "../torboxWatch";
import type { Game, Listing, PickEntry } from "../types";
import { size, speedText, timeLeft } from "../util";
import "./downloads.css";

const ARCHIVE = /\.(zip|7z|rar|r\d\d|\d{3}|tar|gz|tgz|bz2|xz|cab|iso)$/i;
const TORRENT = /\.torrent$/i;

/** The five places the page has, in the order the tabs show them. */
type Page = "queue" | "installs" | "installed" | "browser" | "setup";

const PAGES: { id: Page; label: string; icon: string }[] = [
  { id: "queue", label: "Queue", icon: "download" },
  { id: "installs", label: "Installs", icon: "restore" },
  { id: "installed", label: "Installed", icon: "library" },
  { id: "browser", label: "Browser", icon: "link" },
  { id: "setup", label: "Setup", icon: "settings" },
];

/** How many rows a page of a list holds: enough to read at a glance, short enough to walk. */
const QUEUE_PAGE = 6;
const INSTALLED_PAGE = 8;

type Row =
  | { key: string; kind: "account" }
  | { key: string; kind: "destination" }
  | { key: string; kind: "auto" }
  | { key: string; kind: "add" }
  | { key: string; kind: "archive" }
  | { key: string; kind: "link" }
  | { key: string; kind: "torrent" }
  | { key: string; kind: "game"; game: Game }
  | { key: string; kind: "refresh" }
  | { key: string; kind: "entry"; entry: TorboxEntry }
  | { key: string; kind: "job"; job: InstallJob }
  | { key: string; kind: "browser-go" }
  | { key: string; kind: "browser-start" }
  | { key: string; kind: "browser-here"; url: string }
  | { key: string; kind: "browser-back" }
  | { key: string; kind: "browser-reload" }
  | { key: string; kind: "browser-close" };

/** Bytes, with nothing standing in for a zero that is real: an install starts at 0 of 3 GB. */
function amount(bytes: number) {
  return bytes > 0 ? size(bytes) : "0";
}

function percentText(value: number) {
  return `${Math.round(value * 100)}%`;
}

/** A bar that fills, or one that only moves when the step can't say how far along it is. */
function Bar({ value, tall }: { value: number | null; tall?: boolean }) {
  return <span className={`downloads-bar${tall ? " is-tall" : ""}${value === null ? " is-unknown" : ""}`} aria-hidden="true">
    <span style={value === null ? undefined : { width: `${Math.round(value * 100)}%` }} />
  </span>;
}

/** The three steps every install takes, whichever one it is on. */
const STEPS: { phase: InstallJob["phase"]; label: string }[] = [
  { phase: "download", label: "Download" },
  { phase: "extract", label: "Unpack" },
  { phase: "import", label: "Add" },
];

function Steps({ phase }: { phase: InstallJob["phase"] }) {
  const current = STEPS.findIndex((step) => step.phase === phase);
  return <span className="downloads-steps" aria-hidden="true">
    {STEPS.map((step, position) => {
      const reached = phase === "done" || (current >= 0 && position < current);
      const state = reached ? " is-done" : position === current ? " is-now" : "";
      return <span key={step.phase} className={`downloads-step${state}`}>
        <span className="downloads-step-dot" />
        {t(step.label)}
      </span>;
    })}
  </span>;
}

/** Nothing here yet: a soft mark and one line, not a bare sentence at the top of an empty page. */
function Nothing({ icon, label }: { icon: string; label: string }) {
  return <div className="downloads-nothing">
    <span className="downloads-nothing-icon"><AsterIcon name={icon} /></span>
    <p>{label}</p>
  </div>;
}

/** One press and a page of the list turns; the dots say how many there are. */
function Pager({ at, pages, onTurn }: { at: number; pages: number; onTurn: (step: number) => void }) {
  return <div className="downloads-pager">
    <button type="button" className="downloads-pager-arrow" aria-label={t("Previous")}
      aria-disabled={at <= 0} onClick={() => at > 0 && onTurn(-1)}>‹</button>
    {pages <= 8 && <span className="downloads-pager-dots" aria-hidden="true">
      {Array.from({ length: pages }, (_, position) => <span key={position} className={`downloads-dot${position === at ? " is-now" : ""}`} />)}
    </span>}
    <span className="downloads-pager-text">{t("Page {n} of {m}", { n: at + 1, m: pages })}</span>
    <button type="button" className="downloads-pager-arrow" aria-label={t("Next")}
      aria-disabled={at >= pages - 1} onClick={() => at < pages - 1 && onTurn(1)}>›</button>
  </div>;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function entryState(entry: TorboxEntry) {
  if (entry.ready) return t("Ready to install");
  if (entry.state === "stalled") return t("Stalled in TorBox");
  if (entry.state === "paused") return t("Paused in TorBox");
  return t("Downloading in TorBox");
}

function entryDetail(entry: TorboxEntry) {
  if (entry.ready) return size(entry.size);
  const parts = [size(entry.size)];
  if (entry.speed > 0) parts.push(speedText(entry.speed));
  if (entry.eta) parts.push(timeLeft(entry.eta));
  return parts.join(" · ");
}

function jobText(job: InstallJob) {
  switch (job.phase) {
    case "download": return t("Downloading from TorBox");
    case "extract": return t("Unpacking the archive");
    case "import": return t("Adding the game to your library");
    case "done": return t("Added to your library");
    // The reason comes from the installing side, sometimes with a folder after it: the sentence is
    // translated, the folder stays as it is on the disk.
    case "failed": {
      const [reason, ...rest] = (job.message ?? "The install failed").split(" — ");
      return rest.length ? `${t(reason)} — ${rest.join(" — ")}` : t(reason);
    }
    case "cancelled": return t("The install was cancelled");
  }
}

/** What the download step can say about itself: how much is here, how fast, how much longer. */
function downloadDetail(job: InstallJob, rate: number) {
  const parts = [job.total > 0 ? `${amount(job.received)} / ${amount(job.total)}` : amount(job.received)];
  if (rate > 0 && Number.isFinite(rate)) {
    parts.push(speedText(rate));
    if (job.total > job.received) parts.push(timeLeft((job.total - job.received) / rate));
  }
  return parts.join(" · ");
}

/**
 * The speed of an install, measured here: the backend says how many bytes have arrived as often as
 * it likes, and the page turns that into a rate nobody has to trust it for.
 */
function useRates(jobs: InstallJob[]) {
  const samples = useRef(new Map<number, { bytes: number; at: number; rate: number }>());
  const [rates, setRates] = useState<Record<number, number>>({});
  useEffect(() => {
    const now = performance.now();
    const next: Record<number, number> = {};
    for (const job of jobs) {
      if (job.phase !== "download") {
        samples.current.delete(job.id);
        continue;
      }
      const last = samples.current.get(job.id);
      if (!last) {
        samples.current.set(job.id, { bytes: job.received, at: now, rate: 0 });
        continue;
      }
      const seconds = (now - last.at) / 1000;
      if (seconds < 0.4) {
        next[job.id] = last.rate;
        continue;
      }
      const instant = Math.max(0, (job.received - last.bytes) / seconds);
      const rate = last.rate > 0 ? last.rate * 0.65 + instant * 0.35 : instant;
      samples.current.set(job.id, { bytes: job.received, at: now, rate });
      next[job.id] = rate;
    }
    setRates(next);
  }, [jobs]);
  return rates;
}

/** An install still running: its own card, with the step it is on and the rate it is going. */
function NowCard({ job, rate, focused, onPress }: {
  job: InstallJob; rate: number; focused: boolean; onPress: () => void;
}) {
  const progress = jobProgress(job);
  const detail = job.phase === "download" ? downloadDetail(job, rate) : jobText(job);
  return <button type="button" className={`downloads-now${focused ? " is-focused" : ""}`} onClick={onPress}>
    <span className="downloads-now-head">
      <span className="downloads-live-dot" aria-hidden="true" />
      <span className="downloads-now-name">{job.name}</span>
      {progress !== null && <span className="downloads-now-percent">{percentText(progress)}</span>}
    </span>
    <Bar value={progress} tall />
    <span className="downloads-now-detail">{detail}</span>
    <Steps phase={job.phase} />
  </button>;
}

/** Folders to choose where a game goes, or the archive to unpack, from the same browser. */
function Picker({ mode, start, onFolder, onArchive, onTorrent, onClose }: {
  mode: "folder" | "archive" | "torrent";
  start: string | null;
  onFolder: (folder: string) => void;
  onArchive: (archive: string) => void;
  onTorrent: (torrent: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState<string | null>(start);
  const [listing, setListing] = useState<Listing | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const rows = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api.listDir(path, false, false, mode !== "folder")
      .then((next) => { if (live) { setListing(next); setFailed(null); } })
      .catch((error) => { if (live) { setListing(null); setFailed(errorText(error)); } });
    return () => { live = false; };
  }, [path, mode]);

  const folders: PickEntry[] = (listing?.entries ?? []).filter((entry) => entry.kind === "dir" || entry.kind === "drive" || entry.kind === "place");
  const files: PickEntry[] = mode === "folder" ? [] : (listing?.entries ?? []).filter((entry) =>
    entry.kind === "file" && (mode === "archive" ? ARCHIVE.test(entry.name) : TORRENT.test(entry.name)));
  const actions: { key: string; label: string; run: () => void; icon: string }[] = [];
  if (listing?.parent) actions.push({ key: "up", label: t("Up"), run: () => setPath(listing.parent), icon: "up" });
  if (mode === "folder" && listing?.path) {
    actions.push({ key: "here", label: t("Choose this folder"), run: () => onFolder(listing.path!), icon: "check" });
  }
  const total = actions.length + folders.length + files.length;
  const at = Math.min(index, Math.max(0, total - 1));
  useEffect(() => { rows.current?.querySelector(".is-focused")?.scrollIntoView({ block: "nearest" }); }, [at, listing]);

  const activate = (position: number) => {
    if (position < actions.length) return actions[position].run();
    const folder = folders[position - actions.length];
    if (folder) { setIndex(0); return setPath(folder.path); }
    const file = files[position - actions.length - folders.length];
    if (!file) return;
    if (mode === "archive") return onArchive(file.path);
    onTorrent(file.path);
  };

  useInput((action) => {
    if (action === "b") return onClose();
    if (action === "up") return at > 0 ? setIndex(at - 1) : "edge";
    if (action === "down") return at < total - 1 ? setIndex(at + 1) : "edge";
    if (action === "a" && total > 0) return activate(at);
    return "silent";
  }, Layer.modal);
  useHints([["a", mode === "folder" ? t("Select") : t("Choose the file")], ["b", t("Cancel")]], Layer.modal);

  return <div className="downloads-backdrop">
    <div className="downloads-picker" role="dialog" aria-label={mode === "folder" ? t("Choose where the game goes") : t("Choose the file")}>
      <header>
        <h2>{mode === "archive" ? t("Choose the archive") : t("Choose where the game goes")}</h2>
        <p className="downloads-path">{listing?.path ?? t("This PC")}</p>
      </header>
      {failed && <p className="downloads-error">{failed}</p>}
      <div className="downloads-rows" ref={rows}>
        {!listing && !failed && <div className="downloads-waiting"><AsterLoader /></div>}
        {actions.map((entry, position) => <button key={entry.key} type="button"
          className={`downloads-row${position === at ? " is-focused" : ""}`}
          onClick={() => { setIndex(position); entry.run(); }}>
          <span className="downloads-badge"><AsterIcon name={entry.icon} /></span>
          <span className="downloads-row-text"><span className="downloads-row-title">{entry.label}</span></span>
        </button>)}
        {folders.map((entry, offset) => {
          const position = actions.length + offset;
          return <button key={entry.path} type="button" className={`downloads-row${position === at ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); setPath(entry.path); }}>
            <span className="downloads-badge"><AsterIcon name="folder" /></span>
            <span className="downloads-row-text"><span className="downloads-row-title">{entry.name}</span></span>
          </button>;
        })}
        {files.map((entry, offset) => {
          const position = actions.length + folders.length + offset;
          return <button key={entry.path} type="button" className={`downloads-row${position === at ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); if (mode === "archive") onArchive(entry.path); else onTorrent(entry.path); }}>
            <span className="downloads-badge"><AsterIcon name="archive" /></span>
            <span className="downloads-row-text">
              <span className="downloads-row-title">{entry.name}</span>
              {entry.size ? <span className="downloads-row-detail">{size(entry.size)}</span> : null}
            </span>
          </button>;
        })}
        {listing && total === 0 && <p className="downloads-empty">{mode === "archive" ? t("No archive in this folder") : mode === "torrent" ? t("No torrent in this folder") : t("No folder here")}</p>}
      </div>
    </div>
  </div>;
}

/** The files a page offers, listed the way the folder browser lists its own. */
function LinkPanel({ page, links, onPick, onClose }: {
  page: string;
  links: PageLink[];
  onPick: (link: PageLink) => void;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(0);
  const rows = useRef<HTMLDivElement>(null);
  useEffect(() => { rows.current?.querySelector(".is-focused")?.scrollIntoView({ block: "nearest" }); }, [index]);
  useInput((action) => {
    if (action === "b") return onClose();
    if (action === "up") return index > 0 ? setIndex(index - 1) : "edge";
    if (action === "down") return index < links.length - 1 ? setIndex(index + 1) : "edge";
    if (action === "a" && links[index]) return onPick(links[index]);
    return "silent";
  }, Layer.modal);
  useHints([["a", t("Select")], ["b", t("Cancel")]], Layer.modal);
  return <div className="downloads-backdrop">
    <div className="downloads-picker" role="dialog" aria-label={t("Choose the archive")}>
      <p className="downloads-path">{page}</p>
      <div className="downloads-rows" ref={rows}>
        {links.map((link, position) => (
          <button key={link.url} type="button" className={`downloads-row${position === index ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); onPick(link); }}>
            <span className="downloads-badge"><AsterIcon name="archive" /></span>
            <span className="downloads-row-text">
              <span className="downloads-row-title">{link.name}</span>
              <span className="downloads-row-detail">{hostOf(link.url)}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  </div>;
}

/**
 * Downloads: what TorBox holds for this player, and the install that turns one of them into a game
 * in the library — unpacked into the folder they choose, with the program found inside it.
 *
 * Four pages, because there are four things to do here: watch what TorBox is fetching, watch what
 * Aster is installing, see what came out of it, and set the few things that stay the same. LB and RB
 * turn the pages; left and right turn the pages of a list; the header carries the install that is
 * running wherever the player is.
 */
export function Downloads({ active }: { active: boolean }) {
  const savedFolder = useStore((state) => state.settings?.aster?.installFolder ?? "");
  const [destination, setDestination] = useState(savedFolder);
  const [account, setAccount] = useState<TorboxAccount | null>(null);
  const [entries, setEntries] = useState<TorboxEntry[] | null>(null);
  const [jobs, setJobs] = useState<InstallJob[]>([]);
  const [page, setPage] = useState<Page>("queue");
  const [queuePage, setQueuePage] = useState(0);
  const [gamesPage, setGamesPage] = useState(0);
  const [index, setIndex] = useState(0);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [typing, setTyping] = useState(false);
  const [linkTyping, setLinkTyping] = useState(false);
  const [linkPage, setLinkPage] = useState<{ page: string; links: PageLink[] } | null>(null);
  const [picker, setPicker] = useState<{ mode: "folder" | "archive" | "torrent"; pending?: TorboxEntry; pendingLink?: PageLink } | null>(null);
  const [confirming, setConfirming] = useState<{ kind: "remove"; entry: TorboxEntry } | { kind: "forget" } | { kind: "delete"; game: Game } | null>(null);
  const games = useStore((state) => state.games);
  const [torrents, setTorrents] = useState<string | null>(null);
  // The browser page: the address it opens at, the one it is on, and whether its panel is up.
  const startPage = useStore((state) => state.settings?.aster?.browserStartPage ?? "");
  const [address, setAddress] = useState("");
  const [addressTyping, setAddressTyping] = useState<"open" | "start" | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selection = useId();
  const autoInstall = useStore((state) => state.settings?.aster?.autoInstallDownloads === true);
  /** The downloads that finish into the library on their own, and the presses that started them. */
  const watched = useRef<string[]>(watchedDownloads());
  const pending = useRef(new Set<string>());
  const installing = useRef(new Map<number, string>());
  const [watching, setWatching] = useState(watched.current.length);
  const settle = (keys: string[]) => { watched.current = keys; setWatching(keys.length); };
  const autoRef = useRef(autoInstall);
  autoRef.current = autoInstall;
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const installRef = useRef<(entry: TorboxEntry, folder: string, key: string) => Promise<void>>(async () => {});

  useEffect(() => { setDestination(savedFolder); }, [savedFolder]);

  // Where a browser puts the torrents it downloads: the browser opens there.
  useEffect(() => {
    let live = true;
    torrentFolder().then((folder) => { if (live) setTorrents(folder || null); }).catch(() => {});
    return () => { live = false; };
  }, []);

  /** The rectangle the browser panel fills, in fractions of the window: the space the stage leaves. */
  const stageBounds = (): BrowserBounds | null => {
    const element = stage.current;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    const { innerWidth: width, innerHeight: height } = window;
    if (!width || !height || rect.width < 8 || rect.height < 8) return null;
    return {
      x: Math.max(0, rect.left) / width,
      y: Math.max(0, rect.top) / height,
      width: Math.min(rect.width, width - rect.left) / width,
      height: Math.min(rect.height, height - rect.top) / height,
    };
  };

  /** Opens the panel on an address, in the stage, and keeps the address for the toolbar. */
  const openPage = (input: string) => {
    const url = browserAddress(input);
    if (!url) return toast(t("That is not an address Aster can open"), "warn");
    const bounds = stageBounds();
    if (!bounds) return toast(t("The page has no room here"), "warn");
    openBrowserPage(url, bounds)
      .then((state) => { setAddress(state.url || url); setPanelOpen(true); })
      .catch((error) => toast(errorText(error), "warn"));
  };

  const rememberStart = (url: string) => {
    patchAster({ browserStartPage: url })
      .then(() => toast(t("Start page saved")))
      .catch((error) => toast(errorText(error), "warn"));
  };

  /** The address on the clipboard, opened as it is: a page or a file, whatever was copied. */
  const pasteAddress = async () => {
    const text = (await api.readClipboard().catch(() => "")).trim();
    if (!text) return toast(t("The clipboard is empty"), "warn");
    openPage(text);
  };

  // The chosen page opens by itself when this page is on screen; leaving takes the panel with it.
  useEffect(() => {
    if (page !== "browser" || !active) return;
    const home = startAddress(startPage);
    if (home) openPage(home);
    return () => { void closeBrowserPage().catch(() => {}); setPanelOpen(false); };
    // The start page only decides once, on entering: setting it from this page keeps the panel where it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, active]);

  // A window that changes size, or a stage that is laid out again, moves the panel with it.
  useEffect(() => {
    if (!panelOpen || page !== "browser") return;
    const follow = () => {
      const bounds = stageBounds();
      if (bounds) void placeBrowserPage(bounds).catch(() => {});
    };
    const observer = new ResizeObserver(follow);
    if (stage.current) observer.observe(stage.current);
    window.addEventListener("resize", follow);
    return () => { observer.disconnect(); window.removeEventListener("resize", follow); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelOpen, page]);

  useEffect(() => {
    let stop = () => {};
    void watchBrowserPage((url) => setAddress(url)).then((off) => { stop = off; });
    return () => stop();
  }, []);

  /** A download taken from the page: TorBox has the link, and the install follows the same rules. */
  function receiveDownload(download: BrowserDownload) {
    if (download.error) return toast(t(download.error), "warn");
    toast(download.added?.cached === true ? t("TorBox already had this one — it is ready now") : t("Added to TorBox"), "good");
    if (autoRef.current && download.added?.id) settle(watchDownload("link", download.added.id));
    refresh();
  }

  // A download pressed on the page: TorBox takes the link, and the install follows the same rules.
  useEffect(() => {
    let stop = () => {};
    void watchBrowserDownloads(receiveDownload).then((off) => { stop = off; });
    return () => stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The preview has no page of the web to load: its stand-in takes the same path a real link does. */
  const demoDownload = () => {
    const url = "https://example.com/Preview%20Game.rar";
    torboxAdd("link", url, "Preview Game")
      .then((added) => receiveDownload({ url, name: "Preview Game", added, error: null }))
      .catch((error) => toast(errorText(error), "warn"));
  };

  /** The games Aster installed into this folder: the ones it can delete again. */
  const installed = (() => {
    const root = destination.replace(/[\\/]+$/, "").toLowerCase();
    if (!root) return [];
    return games.filter((game) => game.source === "custom" && !!game.installDir
      && game.installDir.toLowerCase().startsWith(`${root}\\`));
  })();

  // The account, once, and the installs that were already running.
  useEffect(() => {
    let live = true;
    torboxAccount().then((found) => { if (live) setAccount(found); }).catch(() => { if (live) setAccount({ linked: false, email: "", plan: "" }); });
    torboxJobs().then((found) => { if (live) setJobs(found); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const linked = account?.linked === true;

  // The queue, read again while the page is open — and, when installs finish on their own, while
  // Aster runs: TorBox does the downloading, not Aster, so there is nothing else to watch.
  useEffect(() => {
    if (!linked) return;
    if (!active && !autoInstall) return;
    let live = true;
    let timer = 0;
    const read = () => {
      torboxDownloads()
        .then((found) => {
          if (!live) return;
          const sorted = sortEntries(found);
          setEntries(sorted);
          setQueueError(null);
          if (autoRef.current) installFinished(sorted);
        })
        .catch((error) => { if (live) { setEntries((previous) => previous ?? []); setQueueError(errorText(error)); } })
        .finally(() => { if (live) timer = window.setTimeout(read, active ? QUEUE_REFRESH_MS : WATCH_REFRESH_MS); });
    };
    void read();
    return () => { live = false; window.clearTimeout(timer); };
  }, [active, linked, autoInstall]);

  // Every install, as it moves: the library is read again when a game arrives.
  useEffect(() => watchTorboxJobs((job) => {
    setJobs((previous) => {
      const found = previous.some((entry) => entry.id === job.id);
      return found ? previous.map((entry) => (entry.id === job.id ? job : entry)) : [...previous, job];
    });
  }), []);

  // An install that ends stops the watching: a game is added once, and a failure is not retried behind
  // the player's back (the failed row is there to press again).
  useEffect(() => {
    for (const job of jobs) {
      if (jobRunning(job)) continue;
      const key = installing.current.get(job.id);
      if (!key) continue;
      installing.current.delete(job.id);
      pending.current.delete(key);
      if (watched.current.includes(key)) settle(unwatchDownload(key));
    }
  }, [jobs]);

  // An install that has just finished is announced once: the events of the next install arrive
  // every quarter of a second, and each one used to say the last game had arrived all over again.
  const phases = useRef(new Map<number, JobPhase>());
  useEffect(() => {
    const library = useStore.getState().games;
    for (const job of finishedSince(jobs, phases.current)) {
      // A game the library already has needs no announcement: it was installed before.
      if (!job.game || library.some((game) => game.name === job.game)) continue;
      toast(t("{name} is in your library", { name: job.game }), "good");
      void rescan(true);
    }
  }, [jobs]);

  const running = jobs.filter(jobRunning);
  const past = jobs.filter((job) => !jobRunning(job)).sort((a, b) => b.id - a.id);
  const rates = useRates(jobs);
  const now = running[0];
  const queue = entries ?? [];
  const queuePages = Math.max(1, Math.ceil(queue.length / QUEUE_PAGE));
  const queueAt = Math.min(queuePage, queuePages - 1);
  const gamePages = Math.max(1, Math.ceil(installed.length / INSTALLED_PAGE));
  const gamesAt = Math.min(gamesPage, gamePages - 1);

  const rows: Row[] = (() => {
    if (page === "setup") {
      return [
        { key: "account", kind: "account" },
        { key: "destination", kind: "destination" },
        { key: "auto", kind: "auto" },
        { key: "refresh", kind: "refresh" },
      ];
    }
    if (page === "installs") {
      return [...running, ...past].map((job) => ({ key: `job:${job.id}`, kind: "job" as const, job }));
    }
    if (page === "installed") {
      return installed.slice(gamesAt * INSTALLED_PAGE, gamesAt * INSTALLED_PAGE + INSTALLED_PAGE)
        .map((game) => ({ key: `game:${game.id}`, kind: "game" as const, game }));
    }
    // The browser: the address to open, the one it keeps, and what can be done with the page.
    if (page === "browser") {
      const list: Row[] = [{ key: "browser-go", kind: "browser-go" }, { key: "browser-start", kind: "browser-start" }];
      if (panelOpen) {
        if (address) list.push({ key: "browser-here", kind: "browser-here", url: address });
        list.push({ key: "browser-back", kind: "browser-back" }, { key: "browser-reload", kind: "browser-reload" },
          { key: "browser-close", kind: "browser-close" });
      }
      return list;
    }
    const list: Row[] = [];
    if (!linked) list.push({ key: "account", kind: "account" });
    list.push({ key: "add", kind: "add" }, { key: "torrent", kind: "torrent" }, { key: "archive", kind: "archive" }, { key: "link", kind: "link" });
    for (const entry of queue.slice(queueAt * QUEUE_PAGE, queueAt * QUEUE_PAGE + QUEUE_PAGE)) {
      list.push({ key: `entry:${entry.kind}:${entry.id}`, kind: "entry", entry });
    }
    return list;
  })();

  const at = Math.min(index, Math.max(0, rows.length - 1));
  // A page starts at its first row; coming back to the tab strip never lands on a row that has gone.
  useEffect(() => { setIndex(0); }, [page]);
  useEffect(() => { list.current?.querySelector(".is-focused")?.scrollIntoView({ block: "nearest" }); }, [at, rows.length]);

  const shiftPage = (step: number) => {
    const order = PAGES.map((entry) => entry.id);
    setPage(order[(order.indexOf(page) + step + order.length) % order.length]);
  };

  /** Turns the page of the list in view: the queue or the games, whichever the page shows. */
  const turnPage = (step: number) => {
    if (page === "queue" && queuePages > 1) {
      if (queueAt + step < 0 || queueAt + step >= queuePages) return "edge" as const;
      setQueuePage(queueAt + step);
      setIndex(0);
      return;
    }
    if (page === "installed" && gamePages > 1) {
      if (gamesAt + step < 0 || gamesAt + step >= gamePages) return "edge" as const;
      setGamesPage(gamesAt + step);
      setIndex(0);
      return;
    }
    return false as const;
  };

  const remember = (folder: string) => {
    setDestination(folder);
    void patchAster({ installFolder: folder }).catch((error) => toast(errorText(error), "warn"));
  };

  /** Unpacks one download into the folder and adds the game; a `key` marks an install that ran itself. */
  const install = (entry: TorboxEntry, folder: string, key?: string) => {
    const name = folderName(entry.name) || t("Game");
    return torboxInstall({ kind: entry.kind as TorboxKind, id: entry.id, name, folder })
      .then((job) => {
        setJobs((previous) => [...previous.filter((other) => other.id !== job.id), job]);
        setPage("installs");
        if (!key) return;
        installing.current.set(job.id, key);
        toast(t("{name} finished downloading — installing it", { name }), "good");
      })
      .catch((error) => {
        toast(errorText(error), "warn");
        // A watched download that cannot be installed is not tried again on the next read.
        if (key) { pending.current.delete(key); settle(unwatchDownload(key)); }
      });
  };
  installRef.current = install;

  /** Installs the watched downloads TorBox has finished, without a press. */
  const installFinished = (found: TorboxEntry[]) => {
    const folder = destinationRef.current;
    if (!folder || !watched.current.length) return;
    for (const entry of found) {
      if (!entry.ready) continue;
      const key = watchKey(entry.kind, entry.id);
      if (!watched.current.includes(key) || pending.current.has(key)) continue;
      pending.current.add(key);
      void installRef.current(entry, folder, key);
    }
  };

  /** One press: whatever link is on the clipboard becomes a download in TorBox. */
  const pasteLink = async () => {
    const text = (await api.readClipboard().catch(() => "")).trim();
    if (!text) return toast(t("The clipboard is empty"), "warn");
    submitSource(text);
  };

  /** Installs a file from a link, once there is somewhere to put it. */
  const installLink = (link: PageLink, folder = destination) => {
    setLinkPage(null);
    if (!folder) {
      toast(t("Choose where the games go first"), "info");
      return setPicker({ mode: "folder", pendingLink: link });
    }
    const name = folderName(link.name.replace(/\.[^.]+$/, ""));
    downloadInstall({ url: link.url, name: name || undefined, folder })
      .then((job) => { setJobs((previous) => [...previous.filter((other) => other.id !== job.id), job]); setPage("installs"); })
      .catch((error) => toast(errorText(error), "warn"));
  };

  /** A link the player pasted: the file itself, or a page whose files are offered. */
  const submitPageUrl = (value: string | null) => {
    setLinkTyping(false);
    const url = (value ?? "").trim();
    if (!url) return;
    downloadLinks(url)
      .then((found) => {
        if (!found.length) return toast(t("No file link on that page"), "warn");
        // The link was already a file: nothing to choose.
        if (found.length === 1 && found[0].url === url) return installLink(found[0]);
        setLinkPage({ page: url, links: found });
      })
      .catch((error) => toast(errorText(error), "warn"));
  };

  /** The same one press, for a page or a file on the web. */
  const pastePage = async () => {
    const text = (await api.readClipboard().catch(() => "")).trim();
    if (!text) return toast(t("The clipboard is empty"), "warn");
    submitPageUrl(text);
  };

  /** A .torrent from this PC goes to TorBox; the picker starts where a browser saves them. */
  const addTorrent = (path: string) => {
    setPicker(null);
    torboxAddTorrent(path)
      .then((added) => {
        toast(added.cached === true ? t("TorBox already had this one — it is ready now") : t("Added to TorBox"), "good");
        if (autoInstall && added.id) settle(watchDownload("torrent", added.id));
        refresh();
      })
      .catch((error) => toast(errorText(error), "warn"));
  };

  const refresh = () => {
    torboxDownloads()
      .then((found) => { setEntries(sortEntries(found)); setQueueError(null); })
      .catch((error) => { setQueueError(errorText(error)); toast(errorText(error), "warn"); });
  };

  /** What each button of the browser page says, on the row that presses it. */
  const browserAction = (row: Row): { icon: string; title: string; detail: string | null } | null => {
    if (row.kind === "browser-go") return { icon: "search", title: t("Open an address"), detail: address || null };
    if (row.kind === "browser-start") return { icon: "home", title: t("Start page"), detail: startAddress(startPage) ?? t("Not set") };
    if (row.kind === "browser-here") return { icon: "check", title: t("Use this page as the start page"), detail: row.url };
    if (row.kind === "browser-back") return { icon: "restore", title: t("Back"), detail: null };
    if (row.kind === "browser-reload") return { icon: "libraryRefresh", title: t("Reload"), detail: null };
    if (row.kind === "browser-close") return { icon: "hidden", title: t("Close the page"), detail: null };
    return null;
  };

  const activate = (row: Row) => {
    if (row.kind === "account") {
      if (account?.linked) setConfirming({ kind: "forget" });
      else setConnecting(true);
      return;
    }
    if (row.kind === "destination") return setPicker({ mode: "folder" });
    if (row.kind === "auto") {
      const next = !autoInstall;
      void patchAster({ autoInstallDownloads: next }).catch((error) => toast(errorText(error), "warn"));
      if (next && !destination) {
        toast(t("Choose where the games go first"), "info");
        return setPicker({ mode: "folder" });
      }
      return toast(next ? t("Finished downloads are installed for you") : t("Downloads are installed only when you ask"));
    }
    if (row.kind === "add") return setTyping(true);
    if (row.kind === "archive") return setPicker({ mode: "archive" });
    if (row.kind === "link") return setLinkTyping(true);
    if (row.kind === "torrent") return setPicker({ mode: "torrent" });
    if (row.kind === "game") {
      const found = useStore.getState().games.find((game) => game.id === row.game.id);
      if (found) openGameDetails(found);
    }
    if (row.kind === "refresh") return refresh();
    if (row.kind === "browser-go") return setAddressTyping("open");
    if (row.kind === "browser-start") return setAddressTyping("start");
    if (row.kind === "browser-here") return rememberStart(row.url);
    if (row.kind === "browser-back") return void stepBrowserPage(-1).catch((error) => toast(errorText(error), "warn"));
    if (row.kind === "browser-reload") return void reloadBrowserPage().catch((error) => toast(errorText(error), "warn"));
    if (row.kind === "browser-close") { setPanelOpen(false); return void closeBrowserPage().catch(() => {}); }
    if (row.kind === "entry") {
      if (!row.entry.ready) return toast(t("TorBox is still getting this one"), "info");
      if (!destination) return setPicker({ mode: "folder", pending: row.entry });
      return void install(row.entry, destination);
    }
    if (row.kind === "job") {
      if (jobRunning(row.job)) {
        void torboxCancel(row.job.id).then((stopped) => { if (!stopped) toast(t("This install has already finished"), "info"); });
        return;
      }
      // A finished install opens the game it added, as a row of the library would.
      const added = row.job.game ? useStore.getState().games.find((game) => game.name === row.job.game) : undefined;
      if (added) openGameDetails(added);
    }
  };

  const busy = connecting || typing || linkTyping || !!linkPage || !!picker || !!confirming || !!addressTyping;
  // Aster's own prompts and pickers are drawn under the panel: the page steps back while one is up.
  useEffect(() => {
    if (!panelOpen) return;
    void showBrowserPage(!busy).catch(() => {});
  }, [panelOpen, busy]);
  const focused = rows[at];
  useInput((action) => {
    if (action === "lb") return shiftPage(-1);
    if (action === "rb") return shiftPage(1);
    if (action === "left") return turnPage(-1);
    if (action === "right") return turnPage(1);
    if (action === "up") return at > 0 ? setIndex(at - 1) : "edge";
    if (action === "down") return at < rows.length - 1 ? setIndex(at + 1) : "edge";
    if (action === "a" && focused) return activate(focused);
    if (action === "x" && focused?.kind === "add") return void pasteLink();
    if (action === "x" && focused?.kind === "link") return void pastePage();
    if (action === "x" && focused?.kind === "entry") return setConfirming({ kind: "remove", entry: focused.entry });
    if (action === "x" && focused?.kind === "job") return activate(focused);
    if (action === "x" && focused?.kind === "game") return setConfirming({ kind: "delete", game: focused.game });
    if (action === "x" && focused?.kind === "browser-go") return void pasteAddress();
    if (action === "y" && linked) return refresh();
    return false;
  }, Layer.view, active && !busy);

  const hints: Hint[] = [[["lb", "rb"], t("Tabs")]];
  if (focused?.kind === "job" && jobRunning(focused.job)) hints.push(["a", t("Cancel")]);
  else hints.push(["a", t("Select")]);
  const listPages = page === "queue" ? queuePages : page === "installed" ? gamePages : 1;
  if (listPages > 1) hints.push(["dpadx", t("Pages")]);
  if (focused?.kind === "add" || focused?.kind === "link" || focused?.kind === "browser-go") hints.push(["x", t("Paste from clipboard")]);
  if (focused?.kind === "entry") hints.push(["x", t("Remove")]);
  if (focused?.kind === "game") hints.push(["x", t("Delete")]);
  if (linked) hints.push(["y", t("Refresh")]);
  useHints(hints, Layer.view, active && !busy);

  const submitSource = (value: string | null) => {
    setTyping(false);
    const source = (value ?? "").trim();
    if (!source) return;
    const kind = kindOfSource(source);
    if (!kind) return toast(t("Paste a magnet link, an NZB link or a link to a file"), "warn");
    const name = nameOfSource(source);
    torboxAdd(kind, source, name || undefined)
      .then((added) => {
        toast(added.cached === true ? t("TorBox already had this one — it is ready now") : t("Added to TorBox"), "good");
        // Watched only when the player asked for installs to run themselves.
        if (autoInstall && added.id) settle(watchDownload(kind, added.id));
        refresh();
      })
      .catch((error) => toast(errorText(error), "warn"));
  };

  const renderRow = (row: Row, position: number) => {
    const isFocused = position === at;
    const focus = () => setIndex(position);
    if (row.kind === "account") {
      return <button key={row.key} type="button" className={`downloads-row downloads-account${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className="downloads-badge is-accent"><AsterIcon name="cloud" /></span>
        <span className="downloads-row-text">
          <span className="downloads-row-title">{account?.linked ? t("TorBox is connected") : t("TorBox")}</span>
          <span className="downloads-row-detail">{account?.linked ? [account.email, account.plan].filter(Boolean).join(" · ") : t("Connect TorBox")}</span>
        </span>
      </button>;
    }
    if (row.kind === "destination") {
      return <button key={row.key} type="button" className={`downloads-row${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className="downloads-badge"><AsterIcon name="folder" /></span>
        <span className="downloads-row-text">
          <span className="downloads-row-title">{t("Where games go")}</span>
          <span className="downloads-row-detail">{destination || t("Choose folder")}</span>
        </span>
      </button>;
    }
    if (row.kind === "auto") {
      return <button key={row.key} type="button" className={`downloads-row${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className={`downloads-badge${autoInstall ? " is-good" : ""}`}><AsterIcon name={autoInstall ? "check" : "restore"} /></span>
        <span className="downloads-row-text">
          <span className="downloads-row-title">{t("Install downloads on their own")}</span>
          <span className="downloads-row-detail">{autoInstall ? t("On") : t("Off")}{autoInstall && watching > 0 ? ` · ${watching}` : ""}</span>
        </span>
      </button>;
    }
    if (row.kind === "refresh") {
      return <button key={row.key} type="button" className={`downloads-row${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className="downloads-badge"><AsterIcon name="libraryRefresh" /></span>
        <span className="downloads-row-text">
          <span className="downloads-row-title">{t("Refresh")}</span>
          {queueError && <span className="downloads-row-detail is-bad">{queueError}</span>}
        </span>
      </button>;
    }
    if (row.kind === "add" || row.kind === "torrent" || row.kind === "archive" || row.kind === "link") {
      const label = row.kind === "add" ? t("Add a download")
        : row.kind === "torrent" ? t("Add a torrent file")
          : row.kind === "archive" ? t("Install an archive from this PC")
            : t("Install from a link");
      const icon = row.kind === "add" ? "addGame" : row.kind === "torrent" ? "download" : row.kind === "archive" ? "archive" : "link";
      return <button key={row.key} type="button" className={`downloads-tile${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className="downloads-tile-icon"><AsterIcon name={icon} /></span>
        <span className="downloads-tile-label">{label}</span>
      </button>;
    }
    if (row.kind === "entry") {
      const entry = row.entry;
      const progress = entryProgress(entry);
      return <button key={row.key} type="button" className={`downloads-row downloads-download${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className={`downloads-badge${entry.ready ? " is-good" : " is-accent"}`}>
          <AsterIcon name={entry.kind === "torrent" ? "download" : entry.kind === "usenet" ? "archive" : "link"} />
        </span>
        <span className="downloads-row-text">
          <span className="downloads-row-title">{entry.name}</span>
          <span className="downloads-row-detail">
            <span className={`downloads-state${entry.ready ? " is-ready" : ""}`}>{entryState(entry)}</span>
            {` · ${entryDetail(entry)}`}
          </span>
        </span>
        <span className={`downloads-percent${entry.ready ? " is-ready" : ""}`}>{percentText(progress)}</span>
        <Bar value={progress} />
      </button>;
    }
    const action = browserAction(row);
    if (action) {
      return <button key={row.key} type="button" className={`downloads-row browser-action${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className="downloads-badge"><AsterIcon name={action.icon} /></span>
        <span className="downloads-row-text">
          <span className="downloads-row-title">{action.title}</span>
          {action.detail && <span className="downloads-row-detail">{action.detail}</span>}
        </span>
      </button>;
    }
    if (row.kind === "game") {
      return <button key={row.key} type="button" className={`downloads-row downloads-installed${isFocused ? " is-focused" : ""}`}
        onClick={() => { focus(); activate(row); }}>
        <span className="downloads-badge is-good"><AsterIcon name="folder" /></span>
        <span className="downloads-row-text">
          <span className="downloads-row-title">{row.game.name}</span>
          <span className="downloads-row-detail">{row.game.installDir}</span>
        </span>
      </button>;
    }
    if (row.kind !== "job") return null;
    const job = row.job;
    if (jobRunning(job)) {
      return <NowCard key={row.key} job={job} rate={rates[job.id] ?? 0} focused={isFocused}
        onPress={() => { focus(); activate(row); }} />;
    }
    return <button key={row.key} type="button" className={`downloads-row downloads-job is-${job.phase}${isFocused ? " is-focused" : ""}`}
      onClick={() => { focus(); activate(row); }}>
      <span className={`downloads-badge${job.phase === "done" ? " is-good" : job.phase === "failed" ? " is-bad" : ""}`}>
        <AsterIcon name={job.phase === "done" ? "check" : job.phase === "failed" ? "warning" : "trash"} />
      </span>
      <span className="downloads-row-text">
        <span className="downloads-row-title">{job.name}</span>
        <span className="downloads-row-detail">{jobText(job)}</span>
      </span>
    </button>;
  };

  const counts: Record<Page, number> = {
    queue: queue.filter((entry) => entry.ready).length,
    installs: running.length,
    installed: installed.length,
    browser: 0,
    setup: 0,
  };

  const pageBody = (() => {
    if (page === "installs") {
      return <>
        <div className="downloads-list">{rows.map(renderRow)}</div>
        {!rows.length && <Nothing icon="restore" label={t("Nothing is downloading right now")} />}
      </>;
    }
    if (page === "installed") {
      return <>
        <div className="downloads-list">{rows.map(renderRow)}</div>
        {!rows.length && <Nothing icon="library" label={t("Nothing is installed from Downloads yet")} />}
        {gamePages > 1 && <Pager at={gamesAt} pages={gamePages} onTurn={turnPage} />}
      </>;
    }
    if (page === "browser") {
      return <div className="downloads-browser">
        <div className="downloads-browser-bar">{rows.map(renderRow)}</div>
        <p className="downloads-browser-caption">{t("A download from this page goes to TorBox")}</p>
        <div className={`downloads-browser-stage${panelOpen ? " is-open" : ""}`} ref={stage}>
          {!panelOpen && <Nothing icon="link" label={t("No page is open. Open an address to start, and Aster keeps the page for next time.")} />}
          {!isTauri && panelOpen && <div className="downloads-browser-stand-in">
            <p className="downloads-browser-note">{t("Aster opens the page here in the app. This preview has no page of the web, so this stands in for it.")}</p>
            <button type="button" className="downloads-browser-link" onClick={demoDownload}>
              <AsterIcon name="download" />
              <span>{t("Press a download")}</span>
            </button>
          </div>}
        </div>
      </div>;
    }
    if (page === "setup") {
      return <div className="downloads-list">{rows.map(renderRow)}</div>;
    }
    // The queue: the account first when there is none, then the four ways in, then what TorBox holds.
    const head = linked ? 0 : 1;
    return <>
      {rows.slice(0, head).map((row, offset) => renderRow(row, offset))}
      <div className="downloads-actions">{rows.slice(head, head + 4).map((row, offset) => renderRow(row, head + offset))}</div>
      <div className="downloads-list">{rows.slice(head + 4).map((row, offset) => renderRow(row, head + 4 + offset))}</div>
      {linked && entries !== null && !queue.length && <Nothing icon="download" label={t("Nothing is waiting in TorBox. Add a download to start.")} />}
      {linked && entries === null && !queueError && <div className="downloads-waiting"><AsterLoader /></div>}
      {!linked && <Nothing icon="cloud" label={t("Connect TorBox with the API key from torbox.app/settings to see your downloads here.")} />}
      {queuePages > 1 && <Pager at={queueAt} pages={queuePages} onTurn={turnPage} />}
    </>;
  })();

  return <main className="aster-tab-page downloads" aria-label={t("Downloads")}>
    <header className="downloads-head">
      <div className="downloads-head-text">
        <span className="eyebrow">{t("TorBox")}</span>
        <h1>{t("Downloads")}</h1>
        <p>{t("Aster unpacks what TorBox holds into the folder you choose, then adds the game to your library.")}</p>
      </div>
      {now && page !== "installs" && <button type="button" className="downloads-running" onClick={() => setPage("installs")}>
        <span className="downloads-live-dot" aria-hidden="true" />
        <span className="downloads-running-name">{now.name}</span>
        <span className="downloads-running-value">
          {(() => { const progress = jobProgress(now); return progress === null ? t("Installing") : percentText(progress); })()}
        </span>
        <Bar value={jobProgress(now)} tall />
      </button>}
    </header>

    <nav className="downloads-tabs" role="group" aria-label={t("Tabs")}>
      <HintGlyphButton button="lb" label={`${t("Tabs")} ←`} onActivate={() => shiftPage(-1)} />
      <div className="downloads-tab-rail">
        {PAGES.map((entry) => <button key={entry.id} type="button" className={`downloads-tab${page === entry.id ? " is-active" : ""}`}
          aria-pressed={page === entry.id} onClick={() => setPage(entry.id)}>
          {page === entry.id && <motion.span layoutId={`downloads-selection-${selection}`} className="downloads-tab-selection"
            transition={spring.rail} aria-hidden="true" />}
          <AsterIcon name={entry.icon} />
          <span className="downloads-tab-label">{t(entry.label)}</span>
          {counts[entry.id] > 0 && <span className="downloads-tab-count">{counts[entry.id]}</span>}
        </button>)}
      </div>
      <HintGlyphButton button="rb" label={`${t("Tabs")} →`} onActivate={() => shiftPage(1)} />
    </nav>

    {queueError && page !== "setup" && <p className="downloads-error">{queueError}</p>}

    <motion.div key={page} className={`downloads-page is-${page}`} ref={list}
      initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: .26, ease }}>
      {pageBody}
    </motion.div>

    {connecting && <KeyFlow service="TorBox" title={t("Connect TorBox")}
      intro={t("TorBox keeps the downloads; Aster unpacks them and adds the games to your library.")}
      howTo={[t("Open torbox.app/settings in the browser."), t("Copy your API key."), t("Come back here and paste it.")]}
      url="https://torbox.app/settings" site="torbox.app" connected={false}
      successMessage={t("TorBox is connected")}
      onSubmit={async (key) => { const found = await torboxConnect(key); setAccount(found); refresh(); }}
      onClose={() => setConnecting(false)} />}

    {typing && <TextPrompt title={t("Add a download")} hint={t("Paste a magnet link, an NZB link or a link to a file")}
      initial="" maxLength={8192} onDone={submitSource} />}

    {linkTyping && <TextPrompt title={t("Install from a link")} hint={t("Paste the link to a game, or to the page it is on")}
      initial="" maxLength={2048} onDone={submitPageUrl} />}

    {addressTyping && <TextPrompt title={addressTyping === "start" ? t("Start page") : t("Open an address")}
      hint={t("Type a web address, like example.com")}
      initial={addressTyping === "start" ? startPage : address} maxLength={2048}
      onDone={(value) => {
        const typing = addressTyping;
        setAddressTyping(null);
        const text = (value ?? "").trim();
        // An empty start page forgets the one that was there; an empty address opens nothing.
        if (!text) {
          if (typing === "start" && startPage) {
            patchAster({ browserStartPage: "" })
              .then(() => toast(t("Start page forgotten")))
              .catch((error) => toast(errorText(error), "warn"));
          }
          return;
        }
        const url = browserAddress(text);
        if (!url) return toast(t("That is not an address Aster can open"), "warn");
        if (typing === "start") return rememberStart(url);
        openPage(url);
      }} />}

    {linkPage && <LinkPanel page={linkPage.page} links={linkPage.links} onPick={installLink} onClose={() => setLinkPage(null)} />}

    {picker && <Picker mode={picker.mode}
      start={picker.mode === "folder" ? destination || null : picker.mode === "torrent" ? torrents : null}
      onClose={() => setPicker(null)}
      onFolder={(folder) => {
        remember(folder);
        const pendingEntry = picker.pending;
        const link = picker.pendingLink;
        setPicker(null);
        if (pendingEntry) install(pendingEntry, folder);
        if (link) installLink(link, folder);
      }}
      onTorrent={addTorrent}
      onArchive={(archive) => {
        const name = folderName(archive.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "") || t("Game");
        const folder = destination;
        setPicker(null);
        if (!folder) { toast(t("Choose where the game goes first"), "warn"); return setPicker({ mode: "folder" }); }
        torboxInstallArchive(archive, name, folder)
          .then((job) => { setJobs((previous) => [...previous.filter((other) => other.id !== job.id), job]); setPage("installs"); })
          .catch((error) => toast(errorText(error), "warn"));
      }} />}

    {confirming?.kind === "forget" && <ActionConfirmation title={t("Disconnect TorBox?")}
      description={t("Aster forgets the key. Downloads already in your account stay there.")}
      confirmLabel={t("Disconnect")} icon="trash" danger showCancel priority={Layer.modal + 1}
      close={() => setConfirming(null)}
      confirm={() => {
        setConfirming(null);
        torboxForget()
          .then(() => { setAccount({ linked: false, email: "", plan: "" }); setEntries(null); toast(t("TorBox is disconnected")); })
          .catch((error) => toast(errorText(error), "warn"));
      }} />}

    {confirming?.kind === "delete" && <ActionConfirmation title={t("Delete {name}?", { name: confirming.game.name })}
      description={t("Aster deletes {folder} and the game leaves your library.", { folder: confirming.game.installDir ?? "" })}
      confirmLabel={t("Delete")} icon="trash" danger showCancel priority={Layer.modal + 1}
      close={() => setConfirming(null)}
      confirm={() => {
        const game = confirming.game;
        setConfirming(null);
        downloadDelete(game.id)
          .then(() => { toast(t("{name} is gone", { name: game.name })); void rescan(true); })
          .catch((error) => toast(errorText(error), "warn"));
      }} />}

    {confirming?.kind === "remove" && <ActionConfirmation title={t("Remove {name} from TorBox?", { name: confirming.entry.name })}
      description={t("The download and its files are deleted from your TorBox account.")}
      confirmLabel={t("Remove")} icon="trash" danger showCancel priority={Layer.modal + 1}
      close={() => setConfirming(null)}
      confirm={() => {
        const entry = confirming.entry;
        setConfirming(null);
        torboxRemove(entry.kind as TorboxKind, entry.id)
          .then(() => { setEntries((previous) => (previous ?? []).filter((other) => other.id !== entry.id)); toast(t("Removed from TorBox")); })
          .catch((error) => toast(errorText(error), "warn"));
      }} />}
  </main>;
}
