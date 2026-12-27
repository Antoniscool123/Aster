//! A page of the web inside Aster. The player chooses one address, it opens as a panel over the
//! window, and every download the page starts goes to TorBox instead of the webview's own download
//! — TorBox fetches it, Aster unpacks it and the game joins the library like any other download.

use serde::{Deserialize, Serialize};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse, WebviewBuilder},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Rect, Url, Webview, WebviewUrl, Window,
};

use crate::torbox;

const LABEL: &str = "aster-browser";
const MAIN: &str = "main";
const PROFILE: &str = "aster-browser-webview";
const FAILED: &str = "Could not open that page";
/// The address the panel has reached, and the download it just handed to TorBox.
const PAGE_EVENT: &str = "aster:browser-page";
const DOWNLOAD_EVENT: &str = "aster:browser-download";

/// The endings of a link that names a file rather than a page: what the panel must not open.
const FILES: [&str; 16] = [
    ".zip", ".7z", ".rar", ".r00", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".iso", ".cab", ".torrent",
    ".nzb", ".exe", ".msi", ".dmg",
];

/// What the panel is showing, for the page that asked.
#[derive(Clone, Serialize)]
pub(crate) struct BrowserPage {
    pub open: bool,
    pub url: String,
}

/// A download taken from the page: where it came from, and what TorBox answered.
#[derive(Clone, Serialize)]
pub(crate) struct Received {
    pub url: String,
    pub name: Option<String>,
    pub added: Option<torbox::Added>,
    pub error: Option<String>,
}

/// Only the page of Downloads has a rectangle, in fractions of the Aster viewport.
#[derive(Clone, Copy, Deserialize)]
pub(crate) struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn main(caller: &Webview) -> Result<Window, String> {
    if caller.label() != MAIN {
        return Err(FAILED.into());
    }
    caller.app_handle().get_window(MAIN).ok_or_else(|| FAILED.into())
}

/// The address written in the prompt, made whole: a bare `example.com` is an https page, and
/// nothing but a web address is accepted — the panel never opens a local file or a script.
pub(crate) fn page_url(input: &str) -> Result<Url, String> {
    let text = input.trim();
    if text.is_empty() {
        return Err("Type the address to open".into());
    }
    let text = if text.contains("://") {
        text.to_owned()
    } else {
        format!("https://{text}")
    };
    let url = Url::parse(&text).map_err(|_| "That is not an address Aster can open".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() || !url.username().is_empty() {
        return Err("Aster opens web addresses that start with https".into());
    }
    Ok(url)
}

/// A link that ends in an archive or a program: pressing it is a download, not a page to show.
fn file_link(url: &Url) -> bool {
    let name = url.path().rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    FILES.iter().any(|ending| name.ends_with(ending) && name.len() > ending.len())
}

/// The name a download from this link carries: the file it names, without its ending.
fn name_of(url: &Url) -> Option<String> {
    let last = url.path().rsplit('/').next().unwrap_or("");
    let stem = last.split('.').next().unwrap_or("").replace("%20", " ").replace(['_', '+'], " ");
    let name = stem.trim();
    (name.len() > 1 && name.chars().count() <= 120).then(|| name.to_owned())
}

fn rect(parent: &Window, bounds: Bounds) -> Result<Rect, String> {
    let values = [bounds.x, bounds.y, bounds.width, bounds.height];
    let sane = values.iter().all(|value| value.is_finite())
        && bounds.width > 0.0 && bounds.height > 0.0
        && bounds.width <= 1.0 && bounds.height <= 1.0
        && bounds.x >= 0.0 && bounds.y >= 0.0
        // The fractions come from a laid-out page, where the two edges can round apart by a hair.
        && bounds.x + bounds.width <= 1.001 && bounds.y + bounds.height <= 1.001;
    if !sane {
        return Err(FAILED.into());
    }
    let size = parent.inner_size().map_err(|error| error.to_string())?;
    if size.width == 0 || size.height == 0 {
        return Err(FAILED.into());
    }
    // A child is always positioned relative to the client, whatever the DPI of the monitor.
    let px = |value: f64| (value * f64::from(size.width)).round() as i32;
    let py = |value: f64| (value * f64::from(size.height)).round() as i32;
    let (left, top) = (px(bounds.x), py(bounds.y));
    let (width, height) = (px(bounds.x + bounds.width) - left, py(bounds.y + bounds.height) - top);
    if width <= 0 || height <= 0 {
        return Err(FAILED.into());
    }
    Ok(Rect {
        position: PhysicalPosition::new(left, top).into(),
        size: PhysicalSize::new(width as u32, height as u32).into(),
    })
}

/// The press on a download in the page. The panel never saves the file itself: the link is what
/// TorBox is given, the way a pasted one would be, and the page hears back what became of it.
fn hand_off(app: AppHandle, url: Url) {
    let link = url.to_string();
    let name = name_of(&url);
    // TorBox fetches what the page links to; a file the page built itself in memory is not a link.
    let fetchable = matches!(url.scheme(), "http" | "https");
    tauri::async_runtime::spawn(async move {
        if !fetchable {
            let received = Received {
                url: link,
                name,
                added: None,
                error: Some("The page built that file itself, so TorBox cannot fetch it".into()),
            };
            let _ = app.emit_to(MAIN, DOWNLOAD_EVENT, received);
            return;
        }
        let answer = torbox::torbox_add(app.clone(), "link".into(), link.clone(), name.clone()).await;
        let received = match answer {
            Ok(added) => Received { url: link, name, added: Some(added), error: None },
            Err(error) => Received { url: link, name, added: None, error: Some(error) },
        };
        let _ = app.emit_to(MAIN, DOWNLOAD_EVENT, received);
    });
}

fn panel(app: &AppHandle, url: Url, place: Rect) -> Result<Webview, String> {
    let window = app.get_window(MAIN).ok_or_else(|| FAILED.to_owned())?;
    let opened = app.clone();
    let popup = app.clone();
    let press = app.clone();
    let walk = app.clone();
    let mut builder = WebviewBuilder::new(LABEL, WebviewUrl::External(url))
        .auto_resize()
        .focused(false)
        .data_directory(crate::paths::get().webview(PROFILE))
        .disable_drag_drop_handler()
        .devtools(false)
        .initialization_script(crate::login_window::scrollbar_script(app))
        // A link to a file takes the pipeline; any other address stays a page of this panel.
        .on_navigation(move |url| {
            if file_link(url) {
                hand_off(opened.clone(), url.clone());
                return false;
            }
            matches!(url.scheme(), "http" | "https" | "about" | "data" | "blob")
        })
        // A page that opens a window opens it nowhere: the file comes to TorBox, the rest goes on here.
        .on_new_window(move |url, _| {
            if file_link(&url) {
                hand_off(popup.clone(), url);
            }
            NewWindowResponse::Deny
        })
        // The download the page asked for: false means the webview does not fetch it at all.
        .on_download(move |_view, event| match event {
            DownloadEvent::Requested { url, .. } => {
                hand_off(press.clone(), url);
                false
            }
            _ => true,
        })
        .on_page_load(move |_view, page| {
            let _ = walk.emit_to(MAIN, PAGE_EVENT, page.url().to_string());
        });
    if let Some(args) = crate::login_window::browser_args(app) {
        builder = builder.additional_browser_args(args);
    }
    window.add_child(builder, place.position, place.size).map_err(|error| error.to_string())
}

/// Opens the panel on `url`, or takes the one already open there, at the rectangle the page gives.
#[tauri::command]
pub(crate) async fn open_browser_page(caller: Webview, url: String, bounds: Bounds) -> Result<BrowserPage, String> {
    let parent = main(&caller)?;
    let app = caller.app_handle().clone();
    let url = page_url(&url)?;
    let place = rect(&parent, bounds)?;
    let answer = url.to_string();
    if let Some(view) = app.get_webview(LABEL) {
        view.set_bounds(place).map_err(|error| error.to_string())?;
        view.navigate(url).map_err(|error| error.to_string())?;
        return Ok(BrowserPage { open: true, url: answer });
    }
    panel(&app, url, place)?;
    Ok(BrowserPage { open: true, url: answer })
}

/// The same direction, in the panel already open.
#[tauri::command]
pub(crate) async fn navigate_browser_page(caller: Webview, url: String) -> Result<BrowserPage, String> {
    main(&caller)?;
    let url = page_url(&url)?;
    let answer = url.to_string();
    let view = caller.app_handle().get_webview(LABEL).ok_or_else(|| FAILED.to_owned())?;
    view.navigate(url).map_err(|error| error.to_string())?;
    Ok(BrowserPage { open: true, url: answer })
}

/// The window moved or the page was laid out again: the panel follows its rectangle.
#[tauri::command]
pub(crate) async fn place_browser_page(caller: Webview, bounds: Bounds) -> Result<(), String> {
    let parent = main(&caller)?;
    let place = rect(&parent, bounds)?;
    if let Some(view) = caller.app_handle().get_webview(LABEL) {
        view.set_bounds(place).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn browser_page_state(caller: Webview) -> Result<BrowserPage, String> {
    main(&caller)?;
    let Some(view) = caller.app_handle().get_webview(LABEL) else {
        return Ok(BrowserPage { open: false, url: String::new() });
    };
    let url = view.url().map(|url| url.to_string()).unwrap_or_default();
    Ok(BrowserPage { open: true, url })
}

/// Back and forward are the panel's own history: one step, as a browser would take.
#[tauri::command]
pub(crate) async fn step_browser_page(caller: Webview, step: i32) -> Result<(), String> {
    main(&caller)?;
    let view = caller.app_handle().get_webview(LABEL).ok_or_else(|| FAILED.to_owned())?;
    if !(-10..=10).contains(&step) || step == 0 {
        return Err(FAILED.into());
    }
    view.eval(format!("history.go({step})")).map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn reload_browser_page(caller: Webview) -> Result<(), String> {
    main(&caller)?;
    let view = caller.app_handle().get_webview(LABEL).ok_or_else(|| FAILED.to_owned())?;
    view.reload().map_err(|error| error.to_string())
}

/// Aster's own prompts and pickers are drawn in the window, under the panels: while one is up the
/// page steps back, and it comes forward again when the prompt closes.
#[tauri::command]
pub(crate) async fn show_browser_page(caller: Webview, visible: bool) -> Result<(), String> {
    main(&caller)?;
    if let Some(view) = caller.app_handle().get_webview(LABEL) {
        let answer = if visible { view.show() } else { view.hide() };
        answer.map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Leaving the page takes the panel with it, and the keys come back to Aster.
#[tauri::command]
pub(crate) async fn close_browser_page(caller: Webview) -> Result<(), String> {
    main(&caller)?;
    if let Some(view) = caller.app_handle().get_webview(LABEL) {
        view.close().map_err(|error| error.to_string())?;
        let _ = caller.set_focus();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(input: &str) -> Url {
        page_url(input).expect("a web address")
    }

    #[test]
    fn a_bare_name_is_an_https_page() {
        assert_eq!(url("example.com/games").as_str(), "https://example.com/games");
        assert_eq!(url("  https://example.com  ").as_str(), "https://example.com/");
    }

    #[test]
    fn nothing_but_a_web_address_opens() {
        assert!(page_url("").is_err());
        assert!(page_url("   ").is_err());
        assert!(page_url("file:///C:/Windows").is_err());
        assert!(page_url("javascript:alert(1)").is_err());
        assert!(page_url("https://user:key@example.com").is_err());
    }

    #[test]
    fn a_link_to_a_file_is_not_a_page() {
        assert!(file_link(&url("https://example.com/Game.rar")));
        assert!(file_link(&url("https://example.com/files/game-1.2.part1.RAR?token=1")));
        assert!(file_link(&url("https://example.com/installer.exe")));
        assert!(!file_link(&url("https://example.com/games")));
        assert!(!file_link(&url("https://example.com/")));
        assert!(!file_link(&url("https://example.com/rar")));
    }

    #[test]
    fn a_download_keeps_the_name_of_its_file() {
        assert_eq!(name_of(&url("https://example.com/Red%20Dead_Redemption.rar")).as_deref(), Some("Red Dead Redemption"));
        assert_eq!(name_of(&url("https://example.com/")), None);
    }
}
