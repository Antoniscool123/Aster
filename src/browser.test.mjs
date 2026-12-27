import assert from "node:assert/strict";
import test from "node:test";
import { browserAddress, startAddress } from "./browser.ts";

test("a bare name is an https page", () => {
  assert.equal(browserAddress("example.com/games"), "https://example.com/games");
  assert.equal(browserAddress("  https://example.com  "), "https://example.com/");
  assert.equal(browserAddress("http://localhost:3000/a?b=1"), "http://localhost:3000/a?b=1");
});

test("nothing but a web address opens", () => {
  assert.equal(browserAddress(""), null);
  assert.equal(browserAddress("   "), null);
  assert.equal(browserAddress("file:///C:/Windows"), null);
  assert.equal(browserAddress("javascript:alert(1)"), null);
  assert.equal(browserAddress("https://user:key@example.com"), null);
  assert.equal(browserAddress("not an address"), null);
});

test("the saved start page is an address, or nothing to open", () => {
  assert.equal(startAddress(undefined), null);
  assert.equal(startAddress(""), null);
  assert.equal(startAddress("store.steampowered.com"), "https://store.steampowered.com/");
});
