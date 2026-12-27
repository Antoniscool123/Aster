import assert from "node:assert/strict";
import test from "node:test";
import {
  entryProgress, finishedSince, folderName, jobProgress, jobRunning, kindOfSource, nameOfSource, sortEntries, watchKey,
} from "./downloads.ts";

const entry = (overrides = {}) => ({
  kind: "torrent", id: 1, name: "Thing", size: 100, received: 0, speed: 0, eta: null,
  state: "downloading", ready: false, files: [], ...overrides,
});

const job = (overrides = {}) => ({
  id: 1, name: "Thing", phase: "download", received: 0, total: 0, folder: "C:\\Games",
  message: null, game: null, ...overrides,
});

test("a pasted link belongs to one of TorBox's three lists, or to none", () => {
  assert.equal(kindOfSource("magnet:?xt=urn:btih:abc&dn=Game"), "torrent");
  assert.equal(kindOfSource("  MAGNET:?xt=urn:btih:abc  "), "torrent");
  assert.equal(kindOfSource("https://indexer.example/file.nzb"), "usenet");
  assert.equal(kindOfSource("https://indexer.example/api?t=get&id=1"), "link");
  assert.equal(kindOfSource("https://cdn.example/Game.zip"), "link");
  // A query string is not part of the name.
  assert.equal(kindOfSource("https://indexer.example/release.nzb?apikey=1"), "usenet");
  assert.equal(kindOfSource("not a link"), null);
  assert.equal(kindOfSource(""), null);
});

test("a link names its download, and a nameless one is left to TorBox", () => {
  assert.equal(nameOfSource("magnet:?xt=urn:btih:abc&dn=Nightshift%20Delivery"), "Nightshift Delivery");
  assert.equal(nameOfSource("magnet:?dn=Plain+Name&xt=urn:btih:abc"), "Plain Name");
  assert.equal(nameOfSource("magnet:?xt=urn:btih:abc"), "");
  assert.equal(nameOfSource("https://cdn.example/Game%20Pack.zip?token=1"), "Game Pack.zip");
  assert.equal(nameOfSource("https://cdn.example/"), "");
});

test("the folder a game takes keeps only what Windows accepts", () => {
  assert.equal(folderName("Half-Life 2"), "Half-Life 2");
  assert.equal(folderName('Bad: Name? "quoted"'), "Bad Name quoted");
  assert.equal(folderName("  spaced   out  "), "spaced out");
  assert.equal(folderName("trailing dots..."), "trailing dots");
  assert.equal(folderName("   "), "");
});

test("a download's bar follows TorBox, and a ready one is full", () => {
  assert.equal(entryProgress(entry({ received: 25, size: 100 })), 0.25);
  assert.equal(entryProgress(entry({ received: 0, size: 0 })), 0);
  assert.equal(entryProgress(entry({ received: 10, size: 100, ready: true })), 1);
  // Nothing overflows when TorBox counts more than it said the download weighs.
  assert.equal(entryProgress(entry({ received: 140, size: 100 })), 1);
});

test("an install says how far it has come only when it can", () => {
  assert.equal(jobProgress(job({ total: 200, received: 50 })), 0.25);
  // Unpacking with 7-Zip can't count: the page keeps its bar moving instead.
  assert.equal(jobProgress(job({ phase: "extract", total: 0 })), null);
  assert.equal(jobProgress(job({ phase: "done", total: 0 })), 1);
  assert.equal(jobProgress(job({ total: 10, received: 40 })), 1);
});

test("an install is running until it is done, failed or cancelled", () => {
  for (const phase of ["download", "extract", "import"]) assert.equal(jobRunning(job({ phase })), true, phase);
  for (const phase of ["done", "failed", "cancelled"]) assert.equal(jobRunning(job({ phase })), false, phase);
});

test("what is ready comes first, the newest of them first", () => {
  const sorted = sortEntries([
    entry({ id: 1, name: "downloading" }),
    entry({ id: 4, name: "ready old", ready: true }),
    entry({ id: 9, name: "downloading newer" }),
    entry({ id: 5, name: "ready new", ready: true }),
  ]);
  assert.deepEqual(sorted.map((row) => row.name), ["ready new", "ready old", "downloading newer", "downloading"]);
});

test("a download is known by its kind and TorBox's id for it", () => {
  // Two lists can hand out the same number, so the kind is part of the name.
  assert.equal(watchKey("torrent", 12), "torrent:12");
  assert.equal(watchKey("usenet", 12), "usenet:12");
  assert.notEqual(watchKey("torrent", 12), watchKey("link", 12));
});

test("an install that finishes is announced once, and only while the page is watching", () => {
  const seen = new Map();
  const running = job({ id: 7, phase: "download", received: 10, total: 100 });
  // Nothing is finished yet, but the job is now known.
  assert.deepEqual(finishedSince([running], seen), []);
  assert.equal(seen.get(7), "download");

  const done = job({ id: 7, phase: "done", game: "Thing" });
  assert.deepEqual(finishedSince([done], seen), [done]);
  assert.equal(seen.get(7), "done");

  // The next install's progress events keep arriving: the game before it is not news again.
  const second = job({ id: 8, phase: "download", received: 0, total: 100 });
  for (const received of [10, 20, 30, 40]) {
    assert.deepEqual(finishedSince([done, second], seen), []); 
  }
});

test("a job already done when the page first sees it is not announced", () => {
  // Opening the page reads the installs of the session: the ones finished then are not news.
  const seen = new Map();
  const old = job({ id: 3, phase: "done", game: "Old game" });
  assert.deepEqual(finishedSince([old], seen), []);
  // A job that was running when the page opened still announces when it ends.
  const late = job({ id: 4, phase: "extract" });
  assert.deepEqual(finishedSince([old, late], seen), []);
  const ended = job({ id: 4, phase: "done", game: "Late game" });
  assert.deepEqual(finishedSince([old, ended], seen), [ended]);
  // A cancelled or failed install announces nothing, whatever it ends as.
  const failing = job({ id: 5, phase: "download" });
  finishedSince([failing], seen);
  assert.deepEqual(finishedSince([job({ id: 5, phase: "failed", message: "no" })], seen), []);
});
