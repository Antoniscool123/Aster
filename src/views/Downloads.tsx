import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { patchAster } from "../aster";
import { ActionConfirmation } from "../components/ActionConfirmation";
import { AsterIcon } from "../components/AsterIcon";
import { AsterLoader } from "../components/AsterLoader";
import { useHints, type Hint } from "../components/Hints";
import { KeyFlow } from "../components/KeyFlow";
import { TextPrompt } from "../components/TextPrompt";
import { errorText, t } from "../i18n";
import { Layer, useInput } from "../input";
import { openGameDetails, rescan, toast, useStore } from "../store";
import {
  downloadInstall, downloadLinks, entryProgress, folderName, jobProgress, jobRunning, kindOfSource, nameOfSource, QUEUE_REFRESH_MS,
  sortEntries, torboxAccount, torboxAdd, torboxConnect, torboxDownloads, torboxForget, torboxInstall,
  torboxAddTorrent, torboxInstallArchive, torboxJobs, torboxRemove, torboxCancel, torrentFolder, watchKey,
  watchTorboxJobs, WATCH_REFRESH_MS, downloadDelete,
  type InstallJob, type PageLink, type TorboxAccount, type TorboxEntry, type TorboxKind,
} from "../torbox";
import { unwatchDownload, watchDownload, watchedDownloads } from "../torboxWatch";
import type { Game, Listing, PickEntry } from "../types";
import { size, speedText, timeLeft } from "../util";
import "./downloads.css";

const ARCHIVE = /\.(zip|7z|rar|r\d\d|\d{3}|tar|gz|tgz|bz2|xz|cab|iso)$/i;
const TORRENT = /\.torrent$/i;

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
  | { key: string; kind: "job"; job: InstallJob };

/** A bar that fills, or one that only moves when the step can't say how far along it is. */
function Bar({ value }: { value: number | null }) {
  return <div className={`downloads-bar${value === null ? " is-unknown" : ""}`} aria-hidden="true">
    <span style={value === null ? undefined : { width: `${Math.round(value * 100)}%` }} />
  </div>;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function entryDetail(entry: TorboxEntry) {
  if (entry.ready) return size(entry.size);
  const parts = [size(entry.size)];
  if (entry.speed > 0) parts.push(speedText(entry.speed));
  if (entry.eta) parts.push(timeLeft(entry.eta));
  return parts.join(" · ");
}

function entryState(entry: TorboxEntry) {
  if (entry.ready) return t("Ready to install");
  if (entry.state === "stalled") return t("Stalled in TorBox");
  if (entry.state === "paused") return t("Paused in TorBox");
  return t("Downloading in TorBox");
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
          <AsterIcon name={entry.icon} />
          <span className="downloads-row-title">{entry.label}</span>
        </button>)}
        {folders.map((entry, offset) => {
          const position = actions.length + offset;
          return <button key={entry.path} type="button" className={`downloads-row${position === at ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); setPath(entry.path); }}>
            <AsterIcon name="folder" />
            <span className="downloads-row-title">{entry.name}</span>
          </button>;
        })}
        {files.map((entry, offset) => {
          const position = actions.length + folders.length + offset;
          return <button key={entry.path} type="button" className={`downloads-row${position === at ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); if (mode === "archive") onArchive(entry.path); else onTorrent(entry.path); }}>
            <AsterIcon name="archive" />
            <span className="downloads-row-title">{entry.name}</span>
            {entry.size ? <span className="downloads-row-detail">{size(entry.size)}</span> : null}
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
            <AsterIcon name="archive" />
            <span className="downloads-row-title">{link.name}</span>
            <span className="downloads-row-detail">{hostOf(link.url)}</span>
          </button>
        ))}
      </div>
    </div>
  </div>;
}

/**
 * Downloads: what TorBox holds for this player, and the install that turns one of them into a game
 * in the library — unpacked into the folder they choose, with the program found inside it.
 */
export function Downloads({ active }: { active: boolean }) {
  const savedFolder = useStore((state) => state.settings?.aster?.installFolder ?? "");
  const [destination, setDestination] = useState(savedFolder);
  const [account, setAccount] = useState<TorboxAccount | null>(null);
  const [entries, setEntries] = useState<TorboxEntry[] | null>(null);
  const [jobs, setJobs] = useState<InstallJob[]>([]);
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
  const list = useRef<HTMLDivElement>(null);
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

  /** The games Aster installed into this folder: the ones it can delete again. */
  const installed = useMemo(() => {
    const root = destination.replace(/[\\/]+$/, "").toLowerCase();
    if (!root) return [];
    return games.filter((game) => game.source === "custom" && !!game.installDir
      && game.installDir.toLowerCase().startsWith(`${root}\\`));
  }, [games, destination]);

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

  useEffect(() => {
    const done = jobs.filter((job) => job.phase === "done" && job.game);
    if (!done.length) return;
    const newest = done[done.length - 1];
    if (newest.game && !useStore.getState().games.some((game) => game.name === newest.game)) {
      toast(t("{name} is in your library", { name: newest.game }), "good");
      void rescan(true);
    }
  }, [jobs]);

  const rows: Row[] = useMemo(() => {
    const list: Row[] = [{ key: "account", kind: "account" }];
    if (account?.linked) {
      list.push(
        { key: "destination", kind: "destination" },
        { key: "auto", kind: "auto" },
        { key: "add", kind: "add" },
        { key: "torrent", kind: "torrent" },
        { key: "archive", kind: "archive" },
        { key: "link", kind: "link" },
        { key: "refresh", kind: "refresh" },
      );
      for (const entry of entries ?? []) list.push({ key: `entry:${entry.kind}:${entry.id}`, kind: "entry", entry });
      // A finished install gives way to the game itself, which is the row that can delete it.
      const ready = new Set(installed.map((game) => game.name));
      for (const job of jobs) {
        if (job.phase === "done" && job.game && ready.has(job.game)) continue;
        list.push({ key: `job:${job.id}`, kind: "job", job });
      }
      for (const game of installed) list.push({ key: `game:${game.id}`, kind: "game", game });
    }
    return list;
  }, [account?.linked, entries, jobs, installed]);

  const at = Math.min(index, Math.max(0, rows.length - 1));
  useEffect(() => { list.current?.querySelector(".is-focused")?.scrollIntoView({ block: "nearest" }); }, [at, rows.length]);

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
      .then((job) => setJobs((previous) => [...previous.filter((other) => other.id !== job.id), job]))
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

  const busy = connecting || typing || linkTyping || !!linkPage || !!picker || !!confirming;
  useInput((action) => {
    if (action === "up") return at > 0 ? setIndex(at - 1) : "edge";
    if (action === "down") return at < rows.length - 1 ? setIndex(at + 1) : "edge";
    if (action === "a" && rows[at]) return activate(rows[at]);
    if (action === "x" && rows[at]?.kind === "add") return void pasteLink();
    if (action === "x" && rows[at]?.kind === "link") return void pastePage();
    if (action === "x" && rows[at]?.kind === "entry") return setConfirming({ kind: "remove", entry: (rows[at] as { entry: TorboxEntry }).entry });
    if (action === "x" && rows[at]?.kind === "job") return activate(rows[at]!);
    if (action === "x" && rows[at]?.kind === "game") return setConfirming({ kind: "delete", game: (rows[at] as { game: Game }).game });
    if (action === "y") return refresh();
    return false;
  }, Layer.view, active && !busy);
  const hints: Hint[] = [["a", t("Select")]];
  if (rows[at]?.kind === "add" || rows[at]?.kind === "link") hints.push(["x", t("Paste from clipboard")]);
  if (rows[at]?.kind === "entry") hints.push(["x", t("Remove")]);
  if (rows[at]?.kind === "game") hints.push(["x", t("Delete")]);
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

  return <main className="aster-tab-page downloads" aria-label={t("Downloads")}>
    <header className="downloads-head">
      <h1>{t("Downloads")}</h1>
      <p>{t("Aster unpacks what TorBox holds into the folder you choose, then adds the game to your library.")}</p>
    </header>
    {queueError && <p className="downloads-error">{queueError}</p>}
    <div className="downloads-rows" ref={list}>
      {rows.map((row, position) => {
        const focused = position === at;
        if (row.kind === "account") {
          return <button key={row.key} type="button" className={`downloads-row downloads-account${focused ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); activate(row); }}>
            <AsterIcon name="cloud" />
            <span className="downloads-row-title">{account?.linked ? t("TorBox is connected") : t("TorBox")}</span>
            <span className="downloads-row-detail">{account?.linked ? [account.email, account.plan].filter(Boolean).join(" · ") : t("Connect TorBox")}</span>
          </button>;
        }
        if (row.kind === "destination") {
          return <button key={row.key} type="button" className={`downloads-row${focused ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); activate(row); }}>
            <AsterIcon name="folder" />
            <span className="downloads-row-title">{t("Where games go")}</span>
            <span className="downloads-row-detail">{destination || t("Choose folder")}</span>
          </button>;
        }
        if (row.kind === "auto") {
          return <button key={row.key} type="button" className={`downloads-row${focused ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); activate(row); }}>
            <AsterIcon name={autoInstall ? "check" : "restore"} />
            <span className="downloads-row-title">{t("Install downloads on their own")}</span>
            <span className="downloads-row-detail">{autoInstall ? t("On") : t("Off")}{autoInstall && watching > 0 ? ` · ${watching}` : ""}</span>
          </button>;
        }
        if (row.kind === "add" || row.kind === "torrent" || row.kind === "archive" || row.kind === "link" || row.kind === "refresh") {
          const label = row.kind === "add" ? t("Add a download")
            : row.kind === "torrent" ? t("Add a torrent file")
              : row.kind === "archive" ? t("Install an archive from this PC")
                : row.kind === "link" ? t("Install from a link")
                  : t("Refresh");
          return <button key={row.key} type="button" className={`downloads-row${focused ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); activate(row); }}>
            <AsterIcon name={row.kind === "add" ? "addGame" : row.kind === "torrent" ? "download" : row.kind === "archive" ? "archive" : row.kind === "link" ? "link" : "libraryRefresh"} />
            <span className="downloads-row-title">{label}</span>
          </button>;
        }
        if (row.kind === "entry") {
          const entry = row.entry;
          return <button key={row.key} type="button" className={`downloads-row downloads-download${focused ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); activate(row); }}>
            <AsterIcon name={entry.kind === "torrent" ? "download" : entry.kind === "usenet" ? "archive" : "link"} />
            <span className="downloads-row-title">{entry.name}</span>
            <span className="downloads-row-detail">{entryState(entry)} · {entryDetail(entry)}</span>
            <Bar value={entryProgress(entry)} />
          </button>;
        }
        if (row.kind === "game") {
          return <button key={row.key} type="button" className={`downloads-row downloads-installed${focused ? " is-focused" : ""}`}
            onClick={() => { setIndex(position); activate(row); }}>
            <AsterIcon name="folder" />
            <span className="downloads-row-title">{row.game.name}</span>
            <span className="downloads-row-detail">{row.game.installDir}</span>
          </button>;
        }
        const job = row.job;
        return <button key={row.key} type="button" className={`downloads-row downloads-job is-${job.phase}${focused ? " is-focused" : ""}`}
          onClick={() => { setIndex(position); activate(row); }}>
          <AsterIcon name={job.phase === "done" ? "check" : job.phase === "failed" ? "warning" : job.phase === "cancelled" ? "trash" : "restore"} />
          <span className="downloads-row-title">{job.name}</span>
          <span className="downloads-row-detail">{jobText(job)}</span>
          {jobRunning(job) && <Bar value={jobProgress(job)} />}
        </button>;
      })}
      {account?.linked && entries && !entries.length && !jobs.length && <p className="downloads-empty">
        {t("Nothing is waiting in TorBox. Add a download to start.")}
      </p>}
      {!account?.linked && <p className="downloads-empty">
        {t("Connect TorBox with the API key from torbox.app/settings to see your downloads here.")}
      </p>}
    </div>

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

    {linkPage && <LinkPanel page={linkPage.page} links={linkPage.links} onPick={installLink} onClose={() => setLinkPage(null)} />}

    {picker && <Picker mode={picker.mode}
      start={picker.mode === "folder" ? destination || null : picker.mode === "torrent" ? torrents : null}
      onClose={() => setPicker(null)}
      onFolder={(folder) => {
        remember(folder);
        const pending = picker.pending;
        const link = picker.pendingLink;
        setPicker(null);
        if (pending) install(pending, folder);
        if (link) installLink(link, folder);
      }}
      onTorrent={addTorrent}
      onArchive={(archive) => {
        const name = folderName(archive.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "") || t("Game");
        const folder = destination;
        setPicker(null);
        if (!folder) { toast(t("Choose where the game goes first"), "warn"); return setPicker({ mode: "folder" }); }
        torboxInstallArchive(archive, name, folder)
          .then((job) => setJobs((previous) => [...previous.filter((other) => other.id !== job.id), job]))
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
