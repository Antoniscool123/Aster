import type { TorboxAdded } from "./downloads";

/**
 * A page of the web inside Aster: one address the player chooses, opened as a panel over the
 * window. Nothing is searched for and nothing is read out of the page — the player drives, and a
 * download pressed on the page is handed to TorBox instead of the webview's own (browser.rs).
 */

export type BrowserPage = { open: boolean; url: string };
export type BrowserBounds = { x: number; y: number; width: number; height: number };
export type BrowserDownload = { url: string; name: string | null; added: TorboxAdded | null; error: string | null };

const shell = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

/**
 * The address written in the prompt, made whole: a bare `example.com` is an https page. Anything
 * that is not a web address — a local file, a script, a key in the address — is not an address
 * Aster opens.
 */
export function browserAddress(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(whole);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password) return null;
  return url.toString();
}

/** The address a saved start page is opened at, or null when none was saved. */
export function startAddress(saved?: string | null): string | null {
  return browserAddress(saved ?? "");
}

export const openBrowserPage = (url: string, bounds: BrowserBounds): Promise<BrowserPage> =>
  shell() ? call<BrowserPage>("open_browser_page", { url, bounds }) : Promise.resolve({ open: true, url });

export const navigateBrowserPage = (url: string): Promise<BrowserPage> =>
  shell() ? call<BrowserPage>("navigate_browser_page", { url }) : Promise.resolve({ open: true, url });

/** The panel follows the rectangle its page gives it, after a resize or a layout change. */
export const placeBrowserPage = (bounds: BrowserBounds): Promise<void> =>
  shell() ? call<void>("place_browser_page", { bounds }) : Promise.resolve();

export const browserPageState = (): Promise<BrowserPage> =>
  shell() ? call<BrowserPage>("browser_page_state") : Promise.resolve({ open: false, url: "" });

export const stepBrowserPage = (step: number): Promise<void> =>
  shell() ? call<void>("step_browser_page", { step }) : Promise.resolve();

export const reloadBrowserPage = (): Promise<void> =>
  shell() ? call<void>("reload_browser_page") : Promise.resolve();

/** Aster's prompts are drawn under the panel: it steps back while one is up. */
export const showBrowserPage = (visible: boolean): Promise<void> =>
  shell() ? call<void>("show_browser_page", { visible }) : Promise.resolve();

export const closeBrowserPage = (): Promise<void> =>
  shell() ? call<void>("close_browser_page") : Promise.resolve();

/** A download pressed on the page, once TorBox has answered what became of it. */
export async function watchBrowserDownloads(listener: (download: BrowserDownload) => void) {
  if (!shell()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<BrowserDownload>("aster:browser-download", ({ payload }) => listener(payload));
}

/** Every address the panel reaches, so the page can offer the one on screen as the start. */
export async function watchBrowserPage(listener: (url: string) => void) {
  if (!shell()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<string>("aster:browser-page", ({ payload }) => listener(payload));
}
