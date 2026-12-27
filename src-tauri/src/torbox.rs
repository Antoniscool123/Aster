//! Games through TorBox, into the library: the download the player adds on the Downloads page,
//! its archive unpacked into the folder they chose, and the program inside it added to Aster.
//!
//! The sources are the player's own: a magnet link, an NZB link, or a direct link to a file, added
//! with their TorBox API key. Nothing is searched for or suggested here. The archive (.zip, .7z,
//! .rar) is unpacked with the crates Aster already uses for its own archives; where those stop,
//! 7-Zip does it, and Windows' own `tar` (libarchive) is the last resort.
//!
//! The key is kept in the same sealed store as the other accounts (store::secret), never in the
//! page. A job lives in memory only: the extracted game is what lasts.

use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::AsyncWriteExt;

use crate::store::AppState;

/// Where TorBox answers. The key travels in `Authorization: Bearer` everywhere except the
/// download-link call, which takes it as `token`, as TorBox asks.
const API: &str = "https://api.torbox.app/v1/api";
/// The event every job change is announced with; the Downloads page listens for it.
const JOB_EVENT: &str = "aster:torbox-job";
const MAX_JSON: usize = 8 * 1024 * 1024;
const MAX_JOBS: usize = 40;
/// What a change of phase is written as, so the page can name it without guessing.
const PHASE_DOWNLOAD: &str = "download";
const PHASE_EXTRACT: &str = "extract";
const PHASE_IMPORT: &str = "import";
const PHASE_DONE: &str = "done";
const PHASE_FAILED: &str = "failed";
const PHASE_CANCELLED: &str = "cancelled";

const NO_KEY: &str = "Connect TorBox in Downloads first";
const BAD_KEY: &str = "TorBox didn't accept this API key";
const UNREACHABLE: &str = "Cannot reach TorBox. Check the connection and try again";
const ANSWER: &str = "TorBox sent an answer Aster didn't understand";
const BUSY: &str = "TorBox is busy. Try again in a minute";
const CANCELLED: &str = "The install was cancelled";
const INTERRUPTED: &str = "The download was interrupted. Try again";
const UNREADABLE: &str = "The archive could not be opened";
const NO_SPACE: &str = "Not enough free space for this game";
const NO_PROGRAM: &str = "No program to launch was found in the archive";
const NO_UNPACKER: &str = "Aster has no way to unpack this archive. Install 7-Zip and try again";
const EMPTY_ARCHIVE: &str = "The archive came out empty: there is nothing to install. Try again";

static NEXT_JOB: AtomicU64 = AtomicU64::new(0);

/// The jobs running now and the ones that ended since Aster started, and how to stop each.
#[derive(Default)]
pub struct Torbox {
    jobs: Mutex<Vec<Job>>,
    cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

/// What the Downloads page shows of one install.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: u64,
    /// The folder the game takes inside the destination.
    pub name: String,
    pub phase: String,
    pub received: u64,
    pub total: u64,
    pub folder: String,
    pub message: Option<String>,
    /// The game added to the library, once there is one.
    pub game: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub linked: bool,
    pub email: String,
    pub plan: String,
}

/// One download in the player's TorBox account.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// "torrent", "usenet" or "link": which of TorBox's three lists it came from.
    pub kind: String,
    pub id: u64,
    pub name: String,
    pub size: u64,
    pub received: u64,
    pub speed: u64,
    /// Seconds left, as TorBox reckons them; nothing while it can't say.
    pub eta: Option<u64>,
    pub state: String,
    /// Finished on TorBox's side: the files can be downloaded and installed.
    pub ready: bool,
    pub files: Vec<FileEntry>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub id: u64,
    pub name: String,
    pub size: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Torrent,
    Usenet,
    Web,
}

impl Kind {
    fn parse(value: &str) -> Result<Kind, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "torrent" | "magnet" => Ok(Kind::Torrent),
            "usenet" | "nzb" => Ok(Kind::Usenet),
            "link" | "web" | "webdl" => Ok(Kind::Web),
            _ => Err("Unknown download type".into()),
        }
    }

    /// The name the page and the job records use.
    fn of(self) -> &'static str {
        match self {
            Kind::Torrent => "torrent",
            Kind::Usenet => "usenet",
            Kind::Web => "link",
        }
    }

    fn list(self) -> &'static str {
        match self {
            Kind::Torrent => "torrents/mylist",
            Kind::Usenet => "usenet/mylist",
            Kind::Web => "webdl/mylist",
        }
    }

    fn create(self) -> &'static str {
        match self {
            Kind::Torrent => "torrents/createtorrent",
            Kind::Usenet => "usenet/createusenetdownload",
            Kind::Web => "webdl/createwebdownload",
        }
    }

    fn control(self) -> &'static str {
        match self {
            Kind::Torrent => "torrents/controltorrent",
            Kind::Usenet => "usenet/controlusenetdownload",
            Kind::Web => "webdl/controlwebdownload",
        }
    }

    fn request(self) -> &'static str {
        match self {
            Kind::Torrent => "torrents/requestdl",
            Kind::Usenet => "usenet/requestdl",
            Kind::Web => "webdl/requestdl",
        }
    }

    /// The id TorBox wants the item under, in a query or a control body.
    fn id_field(self) -> &'static str {
        match self {
            Kind::Torrent => "torrent_id",
            Kind::Usenet => "usenet_id",
            Kind::Web => "web_id",
        }
    }
}

// ---------------------------------------------------------------- the account

fn saved_key(app: &AppHandle) -> String {
    let state = app.state::<AppState>();
    // The guard is dropped before the state it borrows from, so the key comes out first.
    let key = state.user.lock().unwrap().accounts.torbox_key.trim().to_owned();
    key
}

fn store_key(app: &AppHandle, key: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut user = state.user.lock().unwrap();
    let before = user.accounts.torbox_key.clone();
    user.accounts.torbox_key = key.to_owned();
    if let Err(error) = state.save_user_checked(&user) {
        user.accounts.torbox_key = before;
        return Err(error);
    }
    Ok(())
}

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("Aster/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(20))
        // The API answers in kilobytes: a minute is the whole answer.
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| UNREACHABLE.to_owned())
}

/// Downloads get their own client: a game is gigabytes and an hour on a slow line, so there is no
/// whole-request limit here at all — only the connect timeout, and the stall limit `fetch` keeps.
/// A file is fetched over several connections at once, so this asks for HTTP/1.1: over HTTP/2 the
/// pieces would be streams of one connection, and a host that limits each connection would leave
/// the download as slow as a single stream.
fn http_download() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("Aster/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(20))
        .http1_only()
        .pool_max_idle_per_host(PIECES + 2)
        .build()
        .map_err(|_| UNREACHABLE.to_owned())
}

/// TorBox's envelope: `{ success, error, detail, data }`. Everything Aster reads is inside `data`.
fn envelope(payload: &[u8], status: reqwest::StatusCode) -> Result<Value, String> {
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(BAD_KEY.into());
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(BUSY.into());
    }
    let value: Value = serde_json::from_slice(payload).map_err(|_| ANSWER.to_owned())?;
    let failed = value.get("success").and_then(Value::as_bool) == Some(false);
    if failed || !status.is_success() {
        let code = value.get("error").and_then(Value::as_str).unwrap_or_default();
        let detail = value.get("detail").and_then(Value::as_str).unwrap_or_default();
        return Err(match code {
            "BAD_TOKEN" | "AUTH_ERROR" | "UNAUTHORIZED" | "INVALID_TOKEN" => BAD_KEY.to_owned(),
            "ACTIVE_LIMIT" => "TorBox has no free download slot right now. Try again when one frees up".to_owned(),
            "DOWNLOAD_TOO_LARGE" => "This download is larger than your TorBox plan allows".to_owned(),
            "DOWNLOAD_NOT_CACHED" => "TorBox hasn't cached this one".to_owned(),
            "UNSUPPORTED_SITE" => "TorBox cannot download from this site".to_owned(),
            "" if detail.is_empty() => ANSWER.to_owned(),
            _ if detail.is_empty() => code.to_owned(),
            _ => detail.to_owned(),
        });
    }
    Ok(value.get("data").cloned().unwrap_or(Value::Null))
}

async fn call(request: reqwest::RequestBuilder) -> Result<Value, String> {
    let response = request
        .send()
        .await
        .map_err(|error| if error.is_connect() || error.is_timeout() { UNREACHABLE.to_owned() } else { INTERRUPTED.to_owned() })?;
    let status = response.status();
    let payload = response.bytes().await.map_err(|_| INTERRUPTED.to_owned())?;
    if payload.len() > MAX_JSON {
        return Err(ANSWER.into());
    }
    envelope(&payload, status)
}

/// A query string or a form body: TorBox reads the same fields either way (it documents multipart).
fn form_body(pairs: &[(&str, String)]) -> String {
    let mut url = reqwest::Url::parse("https://form.invalid/").expect("a valid base");
    url.query_pairs_mut().extend_pairs(pairs.iter().map(|(key, value)| (*key, value.as_str())));
    url.query().unwrap_or_default().to_owned()
}

fn post_form(http: &reqwest::Client, key: &str, path: &str, pairs: &[(&str, String)]) -> reqwest::RequestBuilder {
    http.post(format!("{API}/{path}"))
        .bearer_auth(key)
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form_body(pairs))
}

fn account_of(data: &Value) -> Account {
    let email = text(data.get("email")).unwrap_or_default();
    let plan = match data.get("plan") {
        Some(Value::Number(number)) => match number.as_i64().unwrap_or(0) {
            0 => "Free".to_owned(),
            1 => "Essential".to_owned(),
            2 => "Pro".to_owned(),
            3 => "Standard".to_owned(),
            _ => "TorBox".to_owned(),
        },
        Some(Value::String(name)) if !name.trim().is_empty() => name.clone(),
        _ => "TorBox".to_owned(),
    };
    Account { linked: true, email, plan }
}

#[tauri::command]
pub async fn torbox_account(app: AppHandle) -> Result<Account, String> {
    let key = saved_key(&app);
    if key.is_empty() {
        return Ok(Account { linked: false, email: String::new(), plan: String::new() });
    }
    let data = call(http()?.get(format!("{API}/user/me")).bearer_auth(&key)).await?;
    Ok(account_of(&data))
}

/// Saves the key once TorBox has accepted it, so a typo never replaces a working one.
#[tauri::command]
pub async fn torbox_connect(app: AppHandle, key: String) -> Result<Account, String> {
    let key = key.trim().to_owned();
    if key.len() < 8 || key.len() > 200 || key.chars().any(char::is_whitespace) {
        return Err("Paste your TorBox API key from torbox.app/settings".into());
    }
    let data = call(http()?.get(format!("{API}/user/me")).bearer_auth(&key)).await?;
    store_key(&app, &key)?;
    Ok(account_of(&data))
}

#[tauri::command]
pub async fn torbox_forget(app: AppHandle) -> Result<(), String> {
    store_key(&app, "")
}

// ---------------------------------------------------------------- the queue

fn text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

fn number(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .or_else(|| number.as_f64().filter(|value| *value > 0.0).map(|value| value as u64))
            .unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<f64>().ok().filter(|value| *value > 0.0).map(|value| value as u64).unwrap_or(0),
        _ => 0,
    }
}

fn flag(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_u64() == Some(1),
        Some(Value::String(text)) => text == "true" || text == "1",
        _ => false,
    }
}

fn fraction(value: Option<&Value>) -> f64 {
    let raw = match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0),
        Some(Value::String(text)) => text.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    };
    // TorBox counts in 0..1; a percentage from an older answer is still read as one.
    (if raw > 1.0 { raw / 100.0 } else { raw }).clamp(0.0, 1.0)
}

fn entry_of(kind: Kind, item: &Value) -> Option<Entry> {
    let id = number(item.get("id"));
    if id == 0 {
        return None;
    }
    let name = text(item.get("name"))
        .filter(|name| !name.trim().is_empty())
        .or_else(|| text(item.get("hash")))
        .unwrap_or_else(|| "Download".to_owned());
    let files: Vec<FileEntry> = item
        .get("files")
        .and_then(Value::as_array)
        .map(|files| {
            files
                .iter()
                .filter_map(|file| Some(FileEntry { id: number(file.get("id")), name: text(file.get("name"))?, size: number(file.get("size")) }))
                .collect()
        })
        .unwrap_or_default();
    let size = match number(item.get("size")) {
        0 => files.iter().map(|file| file.size).sum(),
        size => size,
    };
    let state = text(item.get("download_state")).unwrap_or_default();
    let ready = flag(item.get("download_finished"))
        || flag(item.get("download_present"))
        || matches!(state.as_str(), "cached" | "completed" | "uploading" | "seeding");
    let received = if ready { size } else { (fraction(item.get("progress")) * size as f64) as u64 };
    Some(Entry {
        kind: kind.of().to_owned(),
        id,
        name,
        size,
        received,
        speed: number(item.get("download_speed")),
        eta: match number(item.get("eta")) {
            0 => None,
            seconds => Some(seconds),
        },
        state,
        ready,
        files,
    })
}

async fn queue(http: &reqwest::Client, key: &str, kind: Kind) -> Result<Vec<Entry>, String> {
    let query = [("bypass_cache", "true".to_owned()), ("limit", "60".to_owned())];
    let data = call(http.get(format!("{API}/{}?{}", kind.list(), form_body(&query))).bearer_auth(key)).await?;
    Ok(data.as_array().map(|items| items.iter().filter_map(|item| entry_of(kind, item)).collect()).unwrap_or_default())
}

#[tauri::command]
pub async fn torbox_downloads(app: AppHandle) -> Result<Vec<Entry>, String> {
    let key = saved_key(&app);
    if key.is_empty() {
        return Err(NO_KEY.into());
    }
    let http = http()?;
    let mut entries = Vec::new();
    // One list failing must not hide the other two: a plan without Usenet still shows torrents.
    for kind in [Kind::Torrent, Kind::Usenet, Kind::Web] {
        match queue(&http, &key, kind).await {
            Ok(mut found) => entries.append(&mut found),
            Err(error) if error == BAD_KEY => return Err(error),
            Err(_) => {}
        }
    }
    entries.sort_by(|a, b| b.ready.cmp(&a.ready).then_with(|| b.id.cmp(&a.id)));
    Ok(entries)
}

/// The link TorBox gives out for a finished download, good for three hours.
async fn download_link(http: &reqwest::Client, key: &str, kind: Kind, id: u64, file_id: Option<u64>) -> Result<String, String> {
    let mut query: Vec<(&str, String)> = vec![("token", key.to_owned()), (kind.id_field(), id.to_string())];
    match file_id {
        // One file of the download: TorBox hands out that file alone.
        Some(file_id) => query.push(("file_id", file_id.to_string())),
        // The whole thing: let TorBox zip it, so a folder of files arrives as one archive.
        None => query.push(("zip_link", "true".to_owned())),
    }
    let path = format!("{API}/{}", kind.request());
    let data = call(http.get(format!("{path}?{}", form_body(&query)))).await?;
    match &data {
        Value::String(url) if url.starts_with("http") => Ok(url.clone()),
        Value::Object(map) => ["url", "link", "download_url"]
            .iter()
            .find_map(|name| map.get(*name).and_then(Value::as_str))
            .filter(|url| url.starts_with("http"))
            .map(str::to_owned)
            .ok_or_else(|| ANSWER.to_owned()),
        _ => Err(ANSWER.into()),
    }
}

/// What TorBox answered when a link was added: the item it made, the hash it is known by, and
/// whether it was already cached there — a cached one needs no download before the install.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Added {
    pub id: u64,
    pub hash: String,
    pub cached: Option<bool>,
}

/// The info hash a magnet link names, which is what TorBox's cache check takes.
fn magnet_hash(source: &str) -> String {
    const MARK: &str = "urn:btih:";
    let lower = source.to_ascii_lowercase();
    let Some(start) = lower.find(MARK) else {
        return String::new();
    };
    source[start + MARK.len()..]
        .split(['&', '?', '#'])
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

/// TorBox answers with the torrents it already holds; an empty answer means it downloads first.
fn cached_from(data: &Value, hash: &str) -> Option<bool> {
    fn named(item: &Value, hash: &str) -> bool {
        item.get("hash")
            .and_then(Value::as_str)
            .is_some_and(|found| found.eq_ignore_ascii_case(hash))
    }
    match data {
        Value::Null => Some(false),
        Value::Bool(found) => Some(*found),
        Value::Array(items) => Some(items.iter().any(|item| named(item, hash) || flag(item.get("cached")))),
        Value::Object(map) => Some(map.keys().any(|key| key.eq_ignore_ascii_case(hash)) || flag(map.get("cached"))),
        _ => None,
    }
}

async fn cached(http: &reqwest::Client, key: &str, hash: &str) -> Option<bool> {
    if hash.len() != 40 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let query = [
        ("hash", hash.to_owned()),
        ("format", "list".to_owned()),
        ("list_files", "false".to_owned()),
    ];
    let data = call(http.get(format!("{API}/torrents/checkcached?{}", form_body(&query))).bearer_auth(key))
        .await
        .ok()?;
    cached_from(&data, hash)
}

/// Reads the item TorBox made out of its answer; TorBox names the id after the kind of download.
fn added_of(data: &Value, hash: String) -> Added {
    let id = ["torrent_id", "usenetdownload_id", "usenet_id", "webdownload_id", "web_id", "queued_id", "id"]
        .iter()
        .map(|name| number(data.get(*name)))
        .find(|id| *id > 0)
        .unwrap_or(0);
    let hash = text(data.get("hash")).filter(|found| !found.trim().is_empty()).unwrap_or(hash);
    Added { id, hash, cached: None }
}

#[tauri::command]
pub async fn torbox_add(app: AppHandle, kind: String, source: String, name: Option<String>) -> Result<Added, String> {
    let key = saved_key(&app);
    if key.is_empty() {
        return Err(NO_KEY.into());
    }
    let kind = Kind::parse(&kind)?;
    let source = source.trim().to_owned();
    if source.len() > 8192 {
        return Err("That link is too long".into());
    }
    let mut form: Vec<(&str, String)> = match kind {
        Kind::Torrent if source.starts_with("magnet:?") => vec![("magnet", source.clone())],
        Kind::Torrent => return Err("Paste a magnet link (the kind that starts with magnet:)".into()),
        Kind::Usenet if source.starts_with("http") => vec![("link", source.clone()), ("post_processing", "-1".to_owned())],
        Kind::Usenet => return Err("Paste the link to the NZB file".into()),
        Kind::Web if source.starts_with("http") => vec![("link", source.clone())],
        Kind::Web => return Err("Paste the link to the file".into()),
    };
    if let Some(name) = name.map(|name| name.trim().to_owned()).filter(|name| !name.is_empty() && name.chars().count() <= 120) {
        form.push(("name", name));
    }
    let http = http()?;
    let data = call(post_form(&http, &key, kind.create(), &form)).await?;
    let mut added = added_of(&data, magnet_hash(&source));
    // Only a torrent has an info hash TorBox can look up; the others start downloading regardless.
    if kind == Kind::Torrent {
        added.cached = cached(&http, &key, &added.hash).await;
    }
    Ok(added)
}

/// A form body of fields and one file, written out by hand: TorBox reads multipart, and this is
/// the only upload Aster makes.
fn multipart(boundary: &str, fields: &[(&str, String)], file: Option<(&str, &[u8])>) -> Vec<u8> {
    let mut body: Vec<u8> = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes(),
        );
    }
    if let Some((name, bytes)) = file {
        let name = name.replace(['"', '\r', '\n'], "_");
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/x-bittorrent\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

/// A torrent file from this PC goes up to TorBox as it is, the same way a magnet link does.
#[tauri::command]
pub async fn torbox_add_torrent(app: AppHandle, path: String) -> Result<Added, String> {
    let key = saved_key(&app);
    if key.is_empty() {
        return Err(NO_KEY.into());
    }
    let file = PathBuf::from(path.trim());
    let is_torrent = file.extension().is_some_and(|extension| extension.to_string_lossy().eq_ignore_ascii_case("torrent"));
    if !is_torrent || !file.is_file() {
        return Err("Choose a .torrent file".into());
    }
    let bytes = fs::read(&file).map_err(|_| "That torrent cannot be read".to_owned())?;
    if bytes.len() > 20 << 20 {
        return Err("That torrent is too large".into());
    }
    // A torrent is a bencoded dictionary, so it starts with a 'd'.
    if !bytes.starts_with(b"d") {
        return Err("That file is not a torrent".into());
    }
    let name = file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let boundary = format!("aster{:x}", crate::model::now());
    let body = multipart(
        &boundary,
        &[("allow_zip", "true".to_owned()), ("seed", "false".to_owned())],
        Some((&name, &bytes)),
    );
    let http = http()?;
    let response = http
        .post(format!("{API}/{}", Kind::Torrent.create()))
        .bearer_auth(&key)
        .header(reqwest::header::CONTENT_TYPE, format!("multipart/form-data; boundary={boundary}"))
        .body(body)
        .send()
        .await
        .map_err(|_| UNREACHABLE.to_owned())?;
    let status = response.status();
    let payload = response.bytes().await.map_err(|_| UNREACHABLE.to_owned())?;
    let data = envelope(&payload, status)?;
    let mut added = added_of(&data, String::new());
    added.cached = cached(&http, &key, &added.hash).await;
    Ok(added)
}

/// The folder Windows keeps its downloads in: where a browser saves the torrents it fetches.
#[tauri::command]
pub fn torrent_folder() -> String {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .map(|home| home.join("Downloads"))
        .filter(|folder| folder.is_dir())
        .map(|folder| folder.display().to_string())
        .unwrap_or_default()
}

/// Removes a download from the TorBox account, files included.
#[tauri::command]
pub async fn torbox_remove(app: AppHandle, kind: String, id: u64) -> Result<(), String> {
    let key = saved_key(&app);
    if key.is_empty() {
        return Err(NO_KEY.into());
    }
    let kind = Kind::parse(&kind)?;
    let mut body = serde_json::Map::new();
    body.insert(kind.id_field().to_owned(), Value::from(id));
    if kind == Kind::Web {
        // TorBox's web-download control names the item both ways in its own examples.
        body.insert("webdl_id".to_owned(), Value::from(id));
    }
    body.insert("operation".to_owned(), Value::from("delete"));
    call(http()?.post(format!("{API}/{}", kind.control())).bearer_auth(&key).json(&Value::Object(body))).await?;
    Ok(())
}

// ---------------------------------------------------------------- the install job

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallRequest {
    pub kind: String,
    pub id: u64,
    /// One file of the download; without it TorBox zips the whole download.
    pub file_id: Option<u64>,
    pub name: String,
    /// Where the game's own folder goes.
    pub folder: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveRequest {
    pub archive: String,
    pub name: Option<String>,
    pub folder: String,
}

enum Source {
    Torbox { kind: Kind, id: u64, file_id: Option<u64> },
    Archive(PathBuf),
    /// A file on the web, where the page that offers it is the player's to choose.
    Url(String),
}

fn jobs_of(torbox: &Torbox) -> std::sync::MutexGuard<'_, Vec<Job>> {
    torbox.jobs.lock().unwrap_or_else(|error| error.into_inner())
}

fn keep(torbox: &Torbox, job: Job) {
    let mut jobs = jobs_of(torbox);
    jobs.push(job);
    if jobs.len() > MAX_JOBS {
        // The oldest ended job goes; one still running is never dropped.
        if let Some(index) = jobs.iter().position(|job| is_over(&job.phase)) {
            jobs.remove(index);
        }
    }
}

fn is_over(phase: &str) -> bool {
    matches!(phase, PHASE_DONE | PHASE_FAILED | PHASE_CANCELLED)
}

fn change(app: &AppHandle, id: u64, phase: Option<&str>, received: Option<u64>, total: Option<u64>) {
    let Some(torbox) = app.try_state::<Torbox>() else { return };
    let copy = {
        let mut jobs = jobs_of(&torbox);
        let Some(job) = jobs.iter_mut().find(|job| job.id == id) else { return };
        if let Some(phase) = phase {
            job.phase = phase.to_owned();
        }
        if let Some(received) = received {
            job.received = received;
        }
        if let Some(total) = total {
            job.total = total;
        }
        job.clone()
    };
    let _ = app.emit(JOB_EVENT, copy);
}

fn finish(app: &AppHandle, id: u64, outcome: Result<String, String>) {
    let Some(torbox) = app.try_state::<Torbox>() else { return };
    let copy = {
        let mut jobs = jobs_of(&torbox);
        let Some(job) = jobs.iter_mut().find(|job| job.id == id) else { return };
        match outcome {
            Ok(game) => {
                job.phase = PHASE_DONE.to_owned();
                job.game = Some(game);
                job.message = None;
            }
            Err(error) if error == CANCELLED => {
                job.phase = PHASE_CANCELLED.to_owned();
                job.message = None;
            }
            Err(error) => {
                job.phase = PHASE_FAILED.to_owned();
                job.message = Some(error);
            }
        }
        job.clone()
    };
    let _ = app.emit(JOB_EVENT, copy);
}

#[tauri::command]
pub fn torbox_jobs(state: State<'_, Torbox>) -> Vec<Job> {
    jobs_of(&state).clone()
}

#[tauri::command]
pub fn torbox_cancel(state: State<'_, Torbox>, id: u64) -> bool {
    match state.cancels.lock().unwrap_or_else(|error| error.into_inner()).get(&id) {
        Some(cancel) => {
            cancel.store(true, Ordering::Release);
            true
        }
        None => false,
    }
}

fn start(app: AppHandle, name: String, folder: PathBuf, source: Source) -> Result<Job, String> {
    let id = NEXT_JOB.fetch_add(1, Ordering::Relaxed) + 1;
    let cancel = Arc::new(AtomicBool::new(false));
    let phase = match source {
        Source::Archive(_) => PHASE_EXTRACT,
        Source::Torbox { .. } | Source::Url(_) => PHASE_DOWNLOAD,
    };
    let job = Job {
        id,
        name: name.clone(),
        phase: phase.to_owned(),
        received: 0,
        total: 0,
        folder: folder.display().to_string(),
        message: None,
        game: None,
    };
    {
        let torbox = app.state::<Torbox>();
        torbox.cancels.lock().unwrap_or_else(|error| error.into_inner()).insert(id, cancel.clone());
        keep(&torbox, job.clone());
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let outcome = run(handle.clone(), id, name, folder, source, cancel).await;
        finish(&handle, id, outcome);
        if let Some(torbox) = handle.try_state::<Torbox>() {
            torbox.cancels.lock().unwrap_or_else(|error| error.into_inner()).remove(&id);
        }
    });
    Ok(job)
}

#[tauri::command]
pub async fn torbox_install(app: AppHandle, request: InstallRequest) -> Result<Job, String> {
    if saved_key(&app).is_empty() {
        return Err(NO_KEY.into());
    }
    let kind = Kind::parse(&request.kind)?;
    let folder = destination(&request.folder)?;
    let name = folder_name(&request.name)?;
    start(app, name, folder, Source::Torbox { kind, id: request.id, file_id: request.file_id })
}

/// Installs an archive the player already has: the same unpacking and the same library entry,
/// without TorBox. A second look at a download that arrived by other means.
#[tauri::command]
pub async fn torbox_install_archive(app: AppHandle, request: ArchiveRequest) -> Result<Job, String> {
    let archive = PathBuf::from(request.archive.trim());
    if !archive.is_absolute() || !archive.is_file() {
        return Err("Choose an archive file".into());
    }
    let folder = destination(&request.folder)?;
    let suggested = archive.file_stem().map(|stem| stem.to_string_lossy().to_string()).unwrap_or_default();
    let name = folder_name(request.name.as_deref().filter(|name| !name.trim().is_empty()).unwrap_or(&suggested))?;
    start(app, name, folder, Source::Archive(archive))
}

/// A file a page offers, for the picker: what it is called and where it lives.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLink {
    pub url: String,
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkRequest {
    pub url: String,
    pub name: Option<String>,
    pub folder: String,
}

/// A link Aster will fetch: http or https, and nothing that pretends to be something else.
fn web_link(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "That is not a link".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Only http and https links can be downloaded".into());
    }
    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
        return Err("That is not a link Aster will open".into());
    }
    Ok(url)
}

/// A name read back out of a link: the percent escapes TorBox and file hosts write, undone.
fn link_text(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let Some(byte) = std::str::from_utf8(&bytes[index + 1..index + 3]).ok().and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A link Aster can install: an archive to unpack, or a program it adds as it is.
fn installable_link(url: &reqwest::Url) -> bool {
    if archive_kind(Path::new(url.path())).is_some() {
        return true;
    }
    Path::new(url.path())
        .extension()
        .is_some_and(|extension| extension.to_string_lossy().eq_ignore_ascii_case("exe"))
}

/// The links worth offering on a page: the files Aster can unpack or place, resolved against it.
fn links_in(page: &str, base: &reqwest::Url) -> Vec<PageLink> {
    const LIMIT: usize = 40;
    let lower = page.to_ascii_lowercase();
    let mut found: Vec<PageLink> = Vec::new();
    let mut from = 0;
    while let Some(at) = lower[from..].find("href=").map(|at| from + at) {
        let tail = &page[at + 5..];
        // Quoted either way; 39 is the single quote, kept out of a char literal that reads badly here.
        let Some(&quote) = tail.as_bytes().first().filter(|byte| **byte == b'"' || **byte == 39) else {
            from = at + 5;
            continue;
        };
        let Some(end) = tail.as_bytes()[1..].iter().position(|byte| *byte == quote) else { break };
        let raw = tail[1..1 + end].replace("&amp;", "&");
        from = at + 5 + 1 + end;
        let Ok(url) = base.join(raw.trim()) else { continue };
        if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
            continue;
        }
        if !installable_link(&url) || found.iter().any(|link| link.url == url.as_str()) {
            continue;
        }
        found.push(PageLink { name: link_text(&file_name(url.as_str(), "Download")), url: url.to_string() });
        if found.len() >= LIMIT {
            break;
        }
    }
    found
}

/// The files a page offers, so one of them can be installed without a browser. A link that is
/// already a file answers with itself, page or no page.
#[tauri::command]
pub async fn download_links(url: String) -> Result<Vec<PageLink>, String> {
    let base = web_link(&url)?;
    if installable_link(&base) {
        return Ok(vec![PageLink { name: link_text(&file_name(base.as_str(), "Download")), url: base.to_string() }]);
    }
    let response = http()?.get(base.clone()).send().await.map_err(|_| UNREACHABLE.to_owned())?;
    if !response.status().is_success() {
        return Err(format!("That page answered {}", response.status().as_u16()));
    }
    let payload = response.bytes().await.map_err(|_| UNREACHABLE.to_owned())?;
    // A page is read as HTML; anything past this is a download dressed as one.
    let page = String::from_utf8_lossy(&payload[..payload.len().min(4 * 1024 * 1024)]);
    Ok(links_in(&page, &base))
}

/// Installs a file from a link: the same download, unpacking and library entry as one from TorBox,
/// for the pages that host their own files.
#[tauri::command]
pub async fn download_install(app: AppHandle, request: LinkRequest) -> Result<Job, String> {
    let url = web_link(&request.url)?;
    let folder = destination(&request.folder)?;
    let suggested = link_text(&file_name(url.as_str(), "Download"));
    let stem = suggested.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(&suggested);
    let wanted = request.name.as_deref().map(str::trim).filter(|name| !name.is_empty()).unwrap_or(stem);
    let name = folder_name(wanted)?;
    start(app, name, folder, Source::Url(url.to_string()))
}

/// Folders Aster will not delete, whatever a game in the library points at: Windows' own, and the
/// ones the player keeps their things in.
fn protected_folders() -> Vec<PathBuf> {
    let variable = |name: &str| std::env::var_os(name).map(PathBuf::from);
    let mut guarded: Vec<PathBuf> = ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]
        .iter()
        .filter_map(|name| variable(name))
        .collect();
    if let Some(home) = variable("USERPROFILE") {
        for folder in ["Desktop", "Documents", "Downloads", "Music", "Pictures", "Videos", "OneDrive"] {
            guarded.push(home.join(folder));
        }
    }
    guarded
}

/// The folder of a game Aster installed, checked before anything is deleted: never a drive, never
/// one Windows or the player put there.
fn deletable_folder(folder: &Path) -> Result<PathBuf, String> {
    let folder = fs::canonicalize(folder).map_err(|_| "That folder cannot be found".to_owned())?;
    if folder.components().count() < 4 {
        return Err("Aster does not delete a folder that close to the drive".into());
    }
    for guarded in protected_folders() {
        let guarded = fs::canonicalize(&guarded).unwrap_or(guarded);
        // The folder itself, one holding it, or one inside it: deleting any of them takes what is
        // not the game's.
        if folder == guarded || guarded.starts_with(&folder) || folder.starts_with(&guarded) {
            return Err("Aster does not delete that folder".into());
        }
    }
    if !folder.is_dir() {
        return Err("That folder is gone already".into());
    }
    Ok(folder)
}

/// Deletes a game Aster installed: its folder, then its place in the library.
#[tauri::command]
pub async fn download_delete(app: AppHandle, id: String) -> Result<(), String> {
    if !id.starts_with("custom:") {
        return Err("Aster only deletes games it added itself".into());
    }
    let folder = {
        let state = app.state::<AppState>();
        crate::find_game(&state, &id).and_then(|game| game.install_dir).ok_or_else(|| "That game has no folder to delete".to_owned())?
    };
    let folder = deletable_folder(Path::new(&folder))?;
    fs::remove_dir_all(&folder).map_err(|_| "Aster cannot delete that folder".to_owned())?;
    crate::remove_custom_game(app, id).await?;
    Ok(())
}

/// A folder that exists and can be written to: created if it isn't there yet.
fn destination(folder: &str) -> Result<PathBuf, String> {
    let folder = folder.trim();
    if folder.is_empty() {
        return Err("Choose where the game goes".into());
    }
    let path = PathBuf::from(folder);
    if !path.is_absolute() {
        return Err("Choose where the game goes".into());
    }
    fs::create_dir_all(&path).map_err(|_| "That folder cannot be written to".to_owned())?;
    let probe = path.join(".aster-write-test");
    match fs::File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            Ok(path)
        }
        Err(_) => Err("That folder cannot be written to".into()),
    }
}

/// The folder the game takes, from the download's own name: nothing Windows would refuse.
fn folder_name(name: &str) -> Result<String, String> {
    let mut clean = String::new();
    for character in name.trim().chars() {
        let refused = matches!(character, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || character.is_control();
        clean.push(if refused { ' ' } else { character });
    }
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = clean.trim().trim_end_matches('.').trim().to_owned();
    if clean.is_empty() || clean.chars().count() > 120 {
        return Err("That name cannot be used for a folder".into());
    }
    let stem = clean.split('.').next().unwrap_or(&clean).trim().to_ascii_uppercase();
    let numbered = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|rest| rest.chars().count() == 1);
    if matches!(stem.as_str(), "CON" | "NUL" | "AUX" | "PRN") || numbered {
        return Err("That name cannot be used for a folder".into());
    }
    Ok(clean)
}

async fn run(app: AppHandle, id: u64, name: String, folder: PathBuf, source: Source, cancel: Arc<AtomicBool>) -> Result<String, String> {
    let staging = crate::paths::get().cache().join("Downloads");
    fs::create_dir_all(&staging).map_err(|_| "Aster cannot write to its own folder")?;
    let (archive, temporary) = match source {
        Source::Archive(path) => (path, false),
        Source::Torbox { kind, id: item, file_id } => {
            let key = saved_key(&app);
            if key.is_empty() {
                return Err(NO_KEY.into());
            }
            let http = http()?;
            change(&app, id, Some(PHASE_DOWNLOAD), Some(0), Some(0));
            let url = download_link(&http, &key, kind, item, file_id).await?;
            let target = staging.join(format!("{id:04}-{}", file_name(&url, &name)));
            let received = fetch(&app, id, &url, &target, &cancel).await?;
            change(&app, id, Some(PHASE_DOWNLOAD), Some(received), Some(received));
            (target, true)
        }
        Source::Url(url) => {
            change(&app, id, Some(PHASE_DOWNLOAD), Some(0), Some(0));
            let target = staging.join(format!("{id:04}-{}", file_name(&url, &name)));
            let received = fetch(&app, id, &url, &target, &cancel).await?;
            change(&app, id, Some(PHASE_DOWNLOAD), Some(received), Some(received));
            (target, true)
        }
    };

    let outcome: Result<String, String> = async {
        if cancel.load(Ordering::Acquire) {
            return Err(CANCELLED.into());
        }
        // The game is unpacked beside the others in the destination first: a failed extraction never
        // leaves half a game where the library would point.
        let final_folder = free_folder(&folder, &game_folder(&name));
        let work = folder.join(format!(".aster-download-{id}"));
        change(&app, id, Some(PHASE_EXTRACT), Some(0), Some(0));
        let _ = fs::remove_dir_all(&work);
        fs::create_dir_all(&work).map_err(|_| "That folder cannot be written to")?;
        let unpacked = match archive_kind_of(&archive) {
            Some(kind) => unpack(&archive, &work, kind, &cancel),
            // Not an archive: a single program, or a file that needs no unpacking at all.
            None => place(&archive, &work, &cancel),
        };
        if let Err(error) = unpacked {
            let _ = fs::remove_dir_all(&work);
            return Err(error);
        }
        // An extractor that wrote nothing has installed nothing, whatever it exited with.
        if fs::read_dir(&work).map(|mut entries| entries.next().is_none()).unwrap_or(true) {
            let _ = fs::remove_dir_all(&work);
            return Err(EMPTY_ARCHIVE.into());
        }
        // A repack often holds the game in a second archive, or an ISO: unpack what is inside until
        // there is something to launch.
        if let Err(error) = expand_archives(&work, &name, &cancel) {
            let _ = fs::remove_dir_all(&work);
            return Err(error);
        }
        // One folder inside the unpacked one is the game itself, as most archives come.
        let root = single_folder(&work).unwrap_or_else(|| work.clone());
        if fs::rename(&root, &final_folder).is_err() {
            let _ = fs::remove_dir_all(&work);
            return Err("The game could not be moved into that folder".to_owned());
        }
        if root != work {
            let _ = fs::remove_dir_all(&work);
        }
        change(&app, id, Some(PHASE_IMPORT), Some(0), Some(0));
        let (hunting, hint) = (final_folder.clone(), name.clone());
        let program = tauri::async_runtime::spawn_blocking(move || find_program(&hunting, &hint))
            .await
            .map_err(|_| UNREADABLE.to_owned())?;
        if cancel.load(Ordering::Acquire) {
            let _ = fs::remove_dir_all(&final_folder);
            return Err(CANCELLED.into());
        }
        let Some(program) = program else {
            return Err(format!("{NO_PROGRAM} — the files are in {}", final_folder.display()));
        };
        match crate::add_custom_game_at(app.clone(), program.display().to_string(), Some(name.clone()), None).await {
            Ok(_) => Ok(name.clone()),
            // The same program, installed into the same folder again: the game is already there.
            Err(error) if error.contains("already in your library") => Ok(name.clone()),
            Err(error) => Err(error),
        }
    }
    .await;

    if temporary {
        let _ = fs::remove_file(&archive);
    }
    outcome
}

/// The folder a download takes: its own name without the archive's extension, which is no part of
/// the game ("Megabonk.rar" installs "Megabonk").
fn game_folder(name: &str) -> String {
    let stem = match name.rsplit_once('.') {
        Some((stem, _)) if !stem.trim().is_empty() && archive_kind(Path::new(name)).is_some() => stem,
        _ => name,
    };
    let trimmed = stem.trim().trim_end_matches('.').trim();
    if trimmed.is_empty() { name.trim().to_owned() } else { trimmed.to_owned() }
}

/// A name that is free in the destination: "Game", then "Game (2)".
fn free_folder(folder: &Path, name: &str) -> PathBuf {
    let first = folder.join(name);
    if !first.exists() {
        return first;
    }
    for index in 2..1000 {
        let next = folder.join(format!("{name} ({index})"));
        if !next.exists() {
            return next;
        }
    }
    folder.join(format!("{name} ({})", crate::model::now()))
}

/// The archive's own name, as a file in the cache: what the link says it is.
fn file_name(url: &str, fallback: &str) -> String {
    let parsed = reqwest::Url::parse(url).ok();
    let from_query = parsed
        .as_ref()
        .and_then(|url| url.query_pairs().find(|(key, _)| key == "filename").map(|(_, value)| value.to_string()))
        .filter(|name| !name.trim().is_empty());
    let from_path = parsed
        .as_ref()
        .and_then(|url| url.path_segments().and_then(|segments| segments.last()).map(str::to_owned))
        .filter(|name| !name.trim().is_empty());
    let candidate = from_query.or(from_path).unwrap_or_else(|| fallback.to_owned());
    let candidate = candidate.rsplit(['/', '\\']).next().unwrap_or(&candidate);
    let clean: String = candidate
        .chars()
        .map(|character| if character.is_control() || matches!(character, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { character })
        .take(180)
        .collect();
    let clean = clean.trim().trim_end_matches('.').to_owned();
    if clean.is_empty() || clean.starts_with('.') {
        format!("{fallback}.bin")
    } else {
        clean
    }
}

/// A download that arrived in pieces is picked up where it stopped; this is how long it may sit
/// without a byte before that happens, and how many times it is tried at all.
const STALL: Duration = Duration::from_secs(60);
const ATTEMPTS: u32 = 4;

/// A browser opens several connections to the same host, and a host that limits each one of them
/// leaves a single stream at a fraction of the line. A file worth splitting is fetched over this
/// many, and the pieces are joined in order.
const PIECES: usize = 4;
/// Below this the extra connections are handshakes for nothing.
const PIECE_MIN: u64 = 8 * 1024 * 1024;
/// Reads arrive in small chunks: a write per chunk is what held the old download back.
const WRITE_BUFFER: usize = 2 * 1024 * 1024;

/// The whole size of the file, from the `bytes 0-0/1234` a range answer carries.
fn total_of(content_range: &str) -> Option<u64> {
    content_range.rsplit('/').next()?.trim().parse().ok()
}

/// Where each piece of a file of `total` bytes begins and where it ends, in order, covering the
/// file exactly once: the last piece takes what the division leaves over.
fn piece_ranges(total: u64, count: usize) -> Vec<(u64, u64)> {
    if total == 0 || count == 0 {
        return Vec::new();
    }
    let count = (count as u64).min(total) as usize;
    let each = total.div_ceil(count as u64);
    (0..count as u64)
        .map(|index| (index * each, ((index + 1) * each).min(total)))
        .filter(|(start, end)| end > start)
        .collect()
}

/// A piece is written beside the file it belongs to, so each keeps its own place if Aster stops.
fn piece_path(target: &Path, index: usize) -> PathBuf {
    let mut name = target
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_else(|| std::ffi::OsString::from("download"));
    name.push(format!(".aster{index}"));
    target.with_file_name(name)
}

/// What the host says the file is: its length, when it will hand out a range of it at all.
async fn probe(http: &reqwest::Client, url: &str) -> Option<u64> {
    let response = http
        .get(url)
        .header(reqwest::header::RANGE, "bytes=0-0")
        .send()
        .await
        .ok()?;
    if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return None;
    }
    let header = response.headers().get(reqwest::header::CONTENT_RANGE)?.to_str().ok()?;
    total_of(header)
}

async fn fetch(app: &AppHandle, id: u64, url: &str, target: &Path, cancel: &AtomicBool) -> Result<u64, String> {
    let http = http_download()?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|_| "Aster cannot write to its own folder")?;
    }
    // Pieces over their own connections, when the host hands out ranges and nothing is here yet.
    // A file already part-written is finished the way it was started, from where it stopped.
    let written = tokio::fs::metadata(target).await.map(|meta| meta.len()).unwrap_or(0);
    if written == 0 {
        if let Some(total) = probe(&http, url).await {
            if total >= PIECE_MIN && piece_ranges(total, PIECES).len() > 1 {
                return fetch_pieces(app, &http, id, url, target, total, cancel).await;
            }
        }
    }
    fetch_single(app, &http, id, url, target, cancel).await
}

/// One stream, resumed where it stopped: the way a file too small to split is fetched, and the way
/// a download this version already started is finished.
async fn fetch_single(app: &AppHandle, http: &reqwest::Client, id: u64, url: &str, target: &Path, cancel: &AtomicBool) -> Result<u64, String> {
    use futures::StreamExt;
    let mut received = 0u64;
    let mut total = 0u64;
    for attempt in 1..=ATTEMPTS {
        let mut request = http.get(url);
        // The rest of what is already here, if the server can hand out the rest.
        if received > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={received}-"));
        }
        let response = match request.send().await {
            Ok(response) => response,
            // Nothing had arrived and the host will not answer: that is the host, not the download.
            Err(error) if received == 0 && error.is_connect() => return Err(UNREACHABLE.to_owned()),
            Err(_) if attempt == ATTEMPTS => return Err(INTERRUPTED.to_owned()),
            Err(_) => {
                tokio::time::sleep(Duration::from_secs(2 * u64::from(attempt))).await;
                continue;
            }
        };
        let status = response.status();
        // Everything is already here.
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && received > 0 {
            return Ok(received);
        }
        if !status.is_success() {
            return Err(format!("TorBox didn't open the file ({})", status.as_u16()));
        }
        // A server that ignores the range starts the file over.
        let resumed = received > 0 && status == reqwest::StatusCode::PARTIAL_CONTENT;
        if received > 0 && !resumed {
            received = 0;
        }
        total = received + response.content_length().unwrap_or(0);
        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .append(resumed)
            .truncate(!resumed)
            .open(target)
            .await
            .map_err(|_| "Aster cannot write to its own folder")?;
        change(app, id, Some(PHASE_DOWNLOAD), Some(received), Some(total));
        let mut sink = tokio::io::BufWriter::with_capacity(WRITE_BUFFER, file);
        let mut stream = response.bytes_stream();
        let mut announced = Instant::now();
        loop {
            if cancel.load(Ordering::Acquire) {
                drop(sink);
                let _ = fs::remove_file(target);
                return Err(CANCELLED.into());
            }
            // A line that stops answering is a stall, not the end of the file: the same path as a
            // stream that errors, since what arrived is kept either way.
            match tokio::time::timeout(STALL, stream.next()).await {
                Ok(Some(Ok(chunk))) => {
                    sink.write_all(&chunk).await.map_err(|_| "Aster cannot write to its own folder")?;
                    received += chunk.len() as u64;
                    if announced.elapsed() >= Duration::from_millis(250) {
                        change(app, id, Some(PHASE_DOWNLOAD), Some(received), Some(total));
                        announced = Instant::now();
                    }
                }
                _ => break,
            }
        }
        sink.flush().await.map_err(|_| "Aster cannot write to its own folder")?;
        drop(sink);
        if total == 0 || received >= total {
            return Ok(received);
        }
        if attempt < ATTEMPTS {
            tokio::time::sleep(Duration::from_secs(2 * u64::from(attempt))).await;
        }
    }
    Err(INTERRUPTED.into())
}

/// The pieces over their own connections, all of them at once, and then the file itself.
async fn fetch_pieces(app: &AppHandle, http: &reqwest::Client, id: u64, url: &str, target: &Path, total: u64, cancel: &AtomicBool) -> Result<u64, String> {
    use futures::future::join_all;
    let ranges = piece_ranges(total, PIECES);
    let done = AtomicU64::new(0);
    change(app, id, Some(PHASE_DOWNLOAD), Some(0), Some(total));
    let work = join_all(ranges.iter().enumerate().map(|(index, (start, end))| {
        let path = piece_path(target, index);
        let done = &done;
        async move { fetch_piece(http, url, &path, *start, *end, done, cancel).await }
    }));
    tokio::pin!(work);
    let outcome = loop {
        tokio::select! {
            outcome = &mut work => break outcome,
            _ = tokio::time::sleep(Duration::from_millis(250)) => {
                change(app, id, Some(PHASE_DOWNLOAD), Some(done.load(Ordering::Relaxed)), Some(total));
            }
        }
    };
    if outcome.iter().any(|answer| answer.is_err()) {
        for index in 0..ranges.len() {
            let _ = fs::remove_file(piece_path(target, index));
        }
        if cancel.load(Ordering::Acquire) {
            // A press on stop leaves nothing behind to resume from.
            let _ = fs::remove_file(target);
            return Err(CANCELLED.into());
        }
        // A host that will not hand out its ranges, or nothing at all: the single stream, which is
        // also the way a file on a slow line gets going.
        return fetch_single(app, http, id, url, target, cancel).await;
    }
    assemble(target, ranges.len()).await
}

/// One connection's share, written at the start of its own piece: what an earlier try left there is
/// where this one begins.
async fn fetch_piece(
    http: &reqwest::Client,
    url: &str,
    path: &Path,
    start: u64,
    end: u64,
    done: &AtomicU64,
    cancel: &AtomicBool,
) -> Result<(), String> {
    use futures::StreamExt;
    let length = end - start;
    let saved = tokio::fs::metadata(path).await.map(|meta| meta.len()).unwrap_or(0);
    // A piece longer than its share is from another file: it starts again.
    let mut have = if saved > length { 0 } else { saved };
    if have > 0 {
        done.fetch_add(have, Ordering::Relaxed);
    }
    for attempt in 1..=ATTEMPTS {
        if have >= length {
            return Ok(());
        }
        let request = http
            .get(url)
            .header(reqwest::header::RANGE, format!("bytes={}-{}", start + have, end - 1));
        let response = match request.send().await {
            Ok(response) => response,
            Err(error) if have == 0 && error.is_connect() => return Err(UNREACHABLE.to_owned()),
            Err(_) if attempt == ATTEMPTS => return Err(INTERRUPTED.to_owned()),
            Err(_) => {
                tokio::time::sleep(Duration::from_secs(2 * u64::from(attempt))).await;
                continue;
            }
        };
        // Only the range asked for will do: anything else would be written at the wrong place.
        if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(INTERRUPTED.to_owned());
        }
        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .append(have > 0)
            .truncate(have == 0)
            .open(path)
            .await
            .map_err(|_| "Aster cannot write to its own folder")?;
        let mut sink = tokio::io::BufWriter::with_capacity(WRITE_BUFFER, file);
        let mut stream = response.bytes_stream();
        loop {
            if cancel.load(Ordering::Acquire) {
                drop(sink);
                return Err(CANCELLED.into());
            }
            match tokio::time::timeout(STALL, stream.next()).await {
                Ok(Some(Ok(chunk))) => {
                    // A host that sends more than the range asked for still writes no further.
                    let left = length.saturating_sub(have);
                    if left == 0 {
                        break;
                    }
                    let part = &chunk[..(chunk.len() as u64).min(left) as usize];
                    let step = part.len() as u64;
                    sink.write_all(part).await.map_err(|_| "Aster cannot write to its own folder")?;
                    have += step;
                    done.fetch_add(step, Ordering::Relaxed);
                }
                _ => break,
            }
        }
        sink.flush().await.map_err(|_| "Aster cannot write to its own folder")?;
        drop(sink);
        if have >= length {
            return Ok(());
        }
        if attempt < ATTEMPTS {
            tokio::time::sleep(Duration::from_secs(2 * u64::from(attempt))).await;
        }
    }
    Err(INTERRUPTED.into())
}

/// Joins the pieces in order into the file the rest of the pipeline reads, freeing each piece as it
/// goes: the folder never needs room for two copies of the game.
async fn assemble(target: &Path, count: usize) -> Result<u64, String> {
    let file = tokio::fs::File::create(target).await.map_err(|_| "Aster cannot write to its own folder")?;
    let mut sink = tokio::io::BufWriter::with_capacity(WRITE_BUFFER, file);
    let mut written = 0u64;
    for index in 0..count {
        let path = piece_path(target, index);
        let mut source = match tokio::fs::File::open(&path).await {
            Ok(source) => source,
            Err(_) => {
                let _ = fs::remove_file(target);
                return Err(INTERRUPTED.to_owned());
            }
        };
        let copied = tokio::io::copy(&mut source, &mut sink).await;
        drop(source);
        match copied {
            Ok(bytes) => written += bytes,
            Err(_) => {
                let _ = fs::remove_file(target);
                return Err("Aster cannot write to its own folder".to_owned());
            }
        }
        let _ = fs::remove_file(&path);
    }
    sink.flush().await.map_err(|_| "Aster cannot write to its own folder")?;
    Ok(written)
}

// ---------------------------------------------------------------- unpacking

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Archive {
    Zip,
    SevenZip,
    Other,
}

/// What the file is, by its extension. `None`: not an archive, so what came down is placed as it is.
fn archive_kind(path: &Path) -> Option<Archive> {
    let name = path.file_name()?.to_string_lossy().to_ascii_lowercase();
    if name.ends_with(".zip") {
        return Some(Archive::Zip);
    }
    if name.ends_with(".7z") {
        return Some(Archive::SevenZip);
    }
    let archive = [".rar", ".r00", ".001", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".cab", ".iso"]
        .iter()
        .any(|extension| name.ends_with(extension));
    // A split archive (.zip.001, .7z.001, part1.rar) is 7-Zip's to join.
    let split = name.contains(".part") || name.ends_with(".zip.001") || name.ends_with(".7z.001");
    (archive || split).then_some(Archive::Other)
}

/// What a file is, from its first bytes: a link from a download service carries a token instead of
/// a name, and the file behind it is the archive all the same.
fn sniff(path: &Path) -> Option<&'static str> {
    let mut head = [0u8; 8];
    let mut file = fs::File::open(path).ok()?;
    let read = file.read(&mut head).ok()?;
    let head = &head[..read];
    let starts = |bytes: &[u8]| head.starts_with(bytes);
    if starts(b"MZ") {
        return Some("exe");
    }
    if starts(b"Rar!\x1a\x07") {
        return Some("rar");
    }
    if starts(b"7z\xbc\xaf\x27\x1c") {
        return Some("7z");
    }
    if starts(b"PK\x03\x04") || starts(b"PK\x05\x06") || starts(b"PK\x07\x08") {
        return Some("zip");
    }
    if starts(b"\x1f\x8b") {
        return Some("gz");
    }
    if starts(b"BZh") {
        return Some("bz2");
    }
    if starts(b"\xfd7zXZ") {
        return Some("xz");
    }
    if starts(b"MSCF") {
        return Some("cab");
    }
    None
}

/// The kind the name gives, and where the name says nothing, the kind the bytes give.
fn archive_kind_of(path: &Path) -> Option<Archive> {
    if let Some(kind) = archive_kind(path) {
        return Some(kind);
    }
    match sniff(path)? {
        "exe" => None,
        "zip" => Some(Archive::Zip),
        "7z" => Some(Archive::SevenZip),
        _ => Some(Archive::Other),
    }
}

/// Archives inside an archive, three deep at most, unpacked where they lie and then removed. It
/// stops as soon as there is a program to launch, so the files a game keeps of its own are left
/// alone unless the archive held nothing else.
fn expand_archives(root: &Path, name: &str, stop: &AtomicBool) -> Result<(), String> {
    for _ in 0..3 {
        if find_program(root, name).is_some() {
            return Ok(());
        }
        let nested = nested_archives(root);
        if nested.is_empty() {
            return Ok(());
        }
        for archive in nested {
            if stop.load(Ordering::Acquire) {
                return Err(CANCELLED.into());
            }
            let Some(kind) = archive_kind_of(&archive) else { continue };
            let folder = archive.parent().map(Path::to_path_buf).unwrap_or_else(|| root.to_path_buf());
            unpack(&archive, &folder, kind, stop)?;
            // What came out is in place: the archive it came from is not needed again.
            let _ = fs::remove_file(&archive);
            if find_program(root, name).is_some() {
                return Ok(());
            }
        }
    }
    Ok(())
}

/// The archives lying in the tree, the first volume of a set only: the rest of a set is part of
/// that archive, not one of its own.
fn nested_archives(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    let mut seen = 0;
    while let Some(folder) = pending.pop() {
        let Ok(entries) = fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > 20_000 {
                return found;
            }
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else { continue };
            if metadata.is_dir() {
                pending.push(path);
                continue;
            }
            if !metadata.is_file() {
                continue;
            }
            let name = path.file_name().map(|name| name.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
            if later_volume(&name) {
                continue;
            }
            if archive_kind_of(&path).is_some() {
                found.push(path);
            }
        }
    }
    found
}

/// A volume after the first: `.r00` follows `.rar`, `.002` follows `.001`, `part2.rar` follows
/// `part1.rar`. The first one is unpacked, and it brings the rest with it.
fn later_volume(name: &str) -> bool {
    let tail = name.rsplit('.').next().unwrap_or("");
    let numbered = !tail.is_empty() && tail.chars().all(|character| character.is_ascii_digit());
    // 7-Zip's own sets: .001 opens the set.
    if tail.len() == 3 && numbered {
        return tail != "001";
    }
    // RAR, older layout: .rar opens the set and .r00 follows it.
    if tail.len() == 3 && tail.starts_with('r') && tail[1..].chars().all(|character| character.is_ascii_digit()) {
        return true;
    }
    // RAR, newer layout: part1.rar opens the set.
    if let Some((_, rest)) = name.rsplit_once(".part") {
        let first = rest.strip_suffix(".rar").map(|digits| digits.trim_start_matches('0')).unwrap_or("");
        return first != "1";
    }
    false
}

/// Only plain names: no drive, no `..`, no stream or device. Aster writes these files itself.
fn plain_relative(path: &Path) -> bool {
    let mut parts = 0;
    for part in path.components() {
        let Component::Normal(name) = part else { return false };
        let name = name.to_string_lossy();
        if name.is_empty() || name.ends_with('.') || name.ends_with(' ') || name.chars().any(char::is_control) {
            return false;
        }
        let stem = name.split('.').next().unwrap_or(&name).trim().to_ascii_uppercase();
        let numbered = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|rest| rest.chars().count() == 1);
        if matches!(stem.as_str(), "CON" | "NUL" | "AUX" | "PRN") || numbered {
            return false;
        }
        parts += 1;
    }
    parts > 0
}

#[cfg(windows)]
fn free_space(folder: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = folder.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut())
    };
    (ok != 0).then_some(free)
}

#[cfg(not(windows))]
fn free_space(_: &Path) -> Option<u64> {
    None
}

/// How many bytes the archive may still write into the destination, keeping a gigabyte for Windows.
fn budget(destination: &Path, reserve: u64) -> Result<u64, String> {
    let free = free_space(destination).unwrap_or(u64::MAX);
    let keep = (1u64 << 30).min(free / 10);
    free.checked_sub(keep).filter(|room| *room >= reserve).ok_or_else(|| NO_SPACE.to_owned())
}

fn unpack(archive: &Path, output: &Path, kind: Archive, stop: &AtomicBool) -> Result<(), String> {
    match kind {
        Archive::Zip => unpack_zip(archive, output, stop),
        Archive::SevenZip => unpack_seven_zip(archive, output, stop),
        Archive::Other => unpack_external(archive, output, stop),
    }
    .and_then(|()| plain_tree(output, 24))
}

fn unpack_zip(archive: &Path, output: &Path, stop: &AtomicBool) -> Result<(), String> {
    let file = fs::File::open(archive).map_err(|_| UNREADABLE.to_owned())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|_| UNREADABLE.to_owned())?;
    let mut left = budget(output, 0)?;
    for index in 0..zip.len() {
        if stop.load(Ordering::Acquire) {
            return Err(CANCELLED.into());
        }
        let mut entry = zip.by_index(index).map_err(|_| UNREADABLE.to_owned())?;
        let Some(relative) = entry.enclosed_name().filter(|path| plain_relative(path)) else { continue };
        if entry.is_symlink() {
            return Err(UNREADABLE.into());
        }
        let path = output.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&path).map_err(|_| UNREADABLE.to_owned())?;
            continue;
        }
        let size = entry.size();
        left = left.checked_sub(size).ok_or_else(|| NO_SPACE.to_owned())?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|_| UNREADABLE.to_owned())?;
        }
        let mut out = fs::File::create(&path).map_err(|_| UNREADABLE.to_owned())?;
        std::io::copy(&mut (&mut entry).take(size + 1), &mut out).map_err(|_| UNREADABLE.to_owned())?;
        out.flush().map_err(|_| UNREADABLE.to_owned())?;
    }
    Ok(())
}

fn unpack_seven_zip(archive: &Path, output: &Path, stop: &AtomicBool) -> Result<(), String> {
    let file = fs::File::open(archive).map_err(|_| UNREADABLE.to_owned())?;
    let mut reader = sevenz_rust2::ArchiveReader::new_with_memory_limit(file, sevenz_rust2::Password::empty(), 1024 * 1024)
        .map_err(|_| UNREADABLE.to_owned())?;
    let total: u64 = reader.archive().files.iter().map(|entry| entry.size()).sum();
    budget(output, 0)?.checked_sub(total).ok_or_else(|| NO_SPACE.to_owned())?;
    reader
        .for_each_entries(|entry, input| {
            if stop.load(Ordering::Acquire) {
                // The reader speaks its own error type; the message is replaced below either way.
                return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, CANCELLED).into());
            }
            let relative = Path::new(entry.name()).to_path_buf();
            if !plain_relative(&relative) || entry.is_anti_item() {
                return Ok(true);
            }
            let path = output.join(&relative);
            if entry.is_directory() {
                fs::create_dir_all(&path)?;
                return Ok(true);
            }
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut out = fs::File::create(&path)?;
            std::io::copy(input, &mut out)?;
            Ok(true)
        })
        .map_err(|_| if stop.load(Ordering::Acquire) { CANCELLED.to_owned() } else { UNREADABLE.to_owned() })?;
    Ok(())
}

#[cfg(windows)]
mod external {
    use std::{
        os::windows::process::CommandExt,
        path::{Path, PathBuf},
        process::{Command, Stdio},
        sync::atomic::{AtomicBool, Ordering},
        time::Duration,
    };

    use super::{budget, CANCELLED, NO_SPACE, NO_UNPACKER, UNREADABLE};

    /// Windows' `tar` carries libarchive, which reads RAR, tar, gz and more. It refuses absolute
    /// paths and `..` itself; nothing here runs in a window.
    fn system(name: &str) -> Option<PathBuf> {
        let root = std::env::var_os("SystemRoot").map(PathBuf::from)?;
        let path = root.join("System32").join(name);
        path.is_file().then_some(path)
    }

    /// 7-Zip: the copy Aster ships (resources/7-Zip, beside aster.exe), then one installed here.
    fn seven_zip() -> Option<PathBuf> {
        let bundled = std::env::current_exe().ok()?.parent()?.join("7-Zip").join("7z.exe");
        if bundled.is_file() {
            return Some(bundled);
        }
        use winreg::{
            enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
            RegKey,
        };
        [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER].into_iter().find_map(|hive| {
            let key = RegKey::predef(hive).open_subkey("SOFTWARE\\7-Zip").ok()?;
            ["Path64", "Path"]
                .into_iter()
                .find_map(|name| key.get_value::<String, _>(name).ok())
                .map(|folder| PathBuf::from(folder).join("7z.exe"))
                .filter(|exe| exe.is_absolute() && exe.is_file())
        })
    }

    fn winrar() -> Option<PathBuf> {
        let root = std::env::var_os("ProgramFiles").map(PathBuf::from)?;
        let unrar = root.join("WinRAR").join("UnRAR.exe");
        unrar.is_file().then_some(unrar)
    }

    fn run(mut command: Command, archive: &Path, output: &Path, stop: &AtomicBool) -> Result<(), String> {
        command
            .arg(archive)
            .current_dir(output)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = command.spawn().map_err(|_| UNREADABLE.to_owned())?;
        loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => return Ok(()),
                Ok(Some(_)) => return Err(UNREADABLE.to_owned()),
                Ok(None) if !stop.load(Ordering::Acquire) => std::thread::sleep(Duration::from_millis(200)),
                other => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(if other.is_ok() { CANCELLED.to_owned() } else { UNREADABLE.to_owned() });
                }
            }
        }
    }

    /// The extractor that knows this format, run with the archive as its only source.
    pub(super) fn unpack(archive: &Path, output: &Path, stop: &AtomicBool) -> Result<(), String> {
        if let Some(seven) = seven_zip() {
            let mut command = Command::new(seven);
            command.arg("x").arg("-y").arg("-bso0").arg("-bsp0").arg(format!("-o{}", output.display())).arg("--");
            return run(command, archive, output, stop);
        }
        if let Some(unrar) = winrar() {
            let mut command = Command::new(unrar);
            command.arg("x").arg("-y").arg("-o+");
            return run(command, archive, output, stop);
        }
        let Some(tar) = system("tar.exe") else { return Err(NO_UNPACKER.to_owned()) };
        let mut command = Command::new(tar);
        command.arg("-x").arg("-f");
        run(command, archive, output, stop)
    }

    /// Room for what the extractor will write, when only it can know.
    pub(super) fn reserve(archive: &Path, output: &Path) -> Result<(), String> {
        let size = std::fs::metadata(archive).map(|meta| meta.len()).unwrap_or(0);
        budget(output, size.saturating_mul(2)).map(|_| ()).map_err(|_| NO_SPACE.to_owned())
    }
}

#[cfg(not(windows))]
mod external {
    use std::{path::Path, sync::atomic::AtomicBool};

    pub(super) fn unpack(_: &Path, _: &Path, _: &AtomicBool) -> Result<(), String> {
        Err(super::NO_UNPACKER.to_owned())
    }

    pub(super) fn reserve(_: &Path, _: &Path) -> Result<(), String> {
        Err(super::NO_UNPACKER.to_owned())
    }
}

fn unpack_external(archive: &Path, output: &Path, stop: &AtomicBool) -> Result<(), String> {
    external::reserve(archive, output)?;
    external::unpack(archive, output, stop)
}

/// Not an archive: a program, or a file that needs no unpacking at all.
fn place(source: &Path, output: &Path, stop: &AtomicBool) -> Result<(), String> {
    let name = source.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default();
    if !plain_relative(Path::new(&name)) {
        return Err(UNREADABLE.into());
    }
    if stop.load(Ordering::Acquire) {
        return Err(CANCELLED.into());
    }
    fs::copy(source, output.join(&name)).map(|_| ()).map_err(|_| UNREADABLE.to_owned())
}

/// Every extracted item is a plain file or folder Aster could have written itself.
fn plain_tree(root: &Path, depth: u8) -> Result<(), String> {
    if depth == 0 {
        return Err(UNREADABLE.into());
    }
    for entry in fs::read_dir(root).map_err(|_| UNREADABLE.to_owned())? {
        let path = entry.map_err(|_| UNREADABLE.to_owned())?.path();
        let metadata = fs::symlink_metadata(&path).map_err(|_| UNREADABLE.to_owned())?;
        if metadata.file_type().is_symlink() {
            return Err(UNREADABLE.into());
        }
        if path.is_dir() {
            plain_tree(&path, depth - 1)?;
        }
    }
    Ok(())
}

/// The single folder an archive usually holds, which is the game itself.
fn single_folder(root: &Path) -> Option<PathBuf> {
    let mut folders = Vec::new();
    for entry in fs::read_dir(root).ok()? {
        let path = entry.ok()?.path();
        if !path.is_dir() {
            return None;
        }
        folders.push(path);
    }
    match folders.len() {
        1 => folders.pop(),
        _ => None,
    }
}

// ---------------------------------------------------------------- the program inside

/// Names an installer or a helper goes by: never the game the player is about to open.
const NOT_THE_GAME: [&str; 18] = [
    "unins", "uninstall", "setup", "install", "redist", "vcredist", "dxsetup", "dxwebsetup", "directx",
    "dotnet", "crash", "report", "eula", "readme", "unitycrashhandler", "prereq", "activate", "patcher",
];

fn tokens(name: &str) -> Vec<String> {
    name.to_lowercase()
        .split(|character: char| !character.is_alphanumeric())
        .filter(|token| token.len() > 2 && !matches!(*token, "the" | "and" | "for" | "game" | "win" | "x64" | "x86"))
        .map(str::to_owned)
        .collect()
}

fn program_score(path: &Path, root: &Path, name: &str, size: u64) -> i64 {
    let file = path.file_name().map(|file| file.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let stem = file.strip_suffix(".exe").unwrap_or(&file);
    if NOT_THE_GAME.iter().any(|bad| stem.contains(bad)) {
        return i64::MIN;
    }
    let depth = path.strip_prefix(root).map(|rest| rest.components().count()).unwrap_or(9) as i64;
    let mut score = 100 - depth * 18;
    if stem.contains("shipping") {
        // Unreal ships the game as <Name>-Win64-Shipping.exe, deep inside Binaries.
        score += 45;
    }
    if stem.contains("win64") || stem.contains("x64") || stem.ends_with("64") {
        score += 8;
    }
    if stem.starts_with("game") {
        score += 12;
    }
    let wanted = tokens(name);
    if !wanted.is_empty() && wanted.iter().any(|token| stem.contains(token.as_str())) {
        score += 55;
    }
    // A big program is more likely the game than a small helper beside it.
    score += ((size / (4 << 20)).min(40)) as i64;
    score
}

fn find_program(root: &Path, name: &str) -> Option<PathBuf> {
    let mut best: Option<(i64, PathBuf)> = None;
    let mut pending = vec![root.to_path_buf()];
    let mut seen = 0;
    while let Some(folder) = pending.pop() {
        let Ok(entries) = fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > 20_000 {
                return best.map(|(_, path)| path);
            }
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else { continue };
            if metadata.is_dir() {
                pending.push(path);
                continue;
            }
            if !metadata.is_file() || !path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("exe")) {
                continue;
            }
            let score = program_score(&path, root, name, metadata.len());
            if score == i64::MIN {
                continue;
            }
            let better = match &best {
                Some((best, _)) => score > *best,
                None => true,
            };
            if better {
                best = Some((score, path));
            }
        }
    }
    best.map(|(_, path)| path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_name_is_one_windows_accepts() {
        assert_eq!(folder_name("Half-Life 2").unwrap(), "Half-Life 2");
        assert_eq!(folder_name("Bad: Name?").unwrap(), "Bad Name");
        assert_eq!(folder_name("  spaced  out  ").unwrap(), "spaced out");
        assert!(folder_name("..").is_err());
        assert!(folder_name("CON").is_err());
        assert!(folder_name("   ").is_err());
        assert!(folder_name(&"x".repeat(200)).is_err());
    }

    #[test]
    fn a_folder_drops_the_archive_extension() {
        assert_eq!(game_folder("Megabonk-SteamRIP.com.rar"), "Megabonk-SteamRIP.com");
        assert_eq!(game_folder("game.zip"), "game");
        assert_eq!(game_folder("Hollow Knight"), "Hollow Knight");
        assert_eq!(game_folder("Game.v1.2"), "Game.v1.2");
        assert_eq!(game_folder(" .rar"), ".rar");
    }

    #[test]
    fn a_file_says_what_it_is_without_its_name() {
        let folder = std::env::temp_dir().join(format!("aster-sniff-{}", std::process::id()));
        let _ = fs::create_dir_all(&folder);
        let rar = folder.join("token");
        fs::write(&rar, b"Rar!\x1a\x07\x01\x00").unwrap();
        assert_eq!(sniff(&rar), Some("rar"));
        assert_eq!(archive_kind_of(&rar), Some(Archive::Other));
        let seven = folder.join("dld");
        fs::write(&seven, b"7z\xbc\xaf\x27\x1c").unwrap();
        assert_eq!(archive_kind_of(&seven), Some(Archive::SevenZip));
        let zip = folder.join("download");
        fs::write(&zip, b"PK\x03\x04").unwrap();
        assert_eq!(archive_kind_of(&zip), Some(Archive::Zip));
        // A program is not an archive: it goes into its folder as it is.
        let exe = folder.join("setup-link");
        fs::write(&exe, b"MZ\x90\x00").unwrap();
        assert_eq!(sniff(&exe), Some("exe"));
        assert_eq!(archive_kind_of(&exe), None);
        // The name wins where it says something, whatever the bytes look like.
        let named = folder.join("game.rar");
        fs::write(&named, b"MZ\x90\x00").unwrap();
        assert_eq!(archive_kind_of(&named), Some(Archive::Other));
        let _ = fs::remove_dir_all(&folder);
    }

    #[test]
    fn a_set_is_opened_by_its_first_volume() {
        assert!(!later_volume("game.rar"));
        assert!(later_volume("game.r00"));
        assert!(later_volume("game.r99"));
        assert!(!later_volume("game.zip.001"));
        assert!(later_volume("game.zip.002"));
        assert!(!later_volume("game.part1.rar"));
        assert!(!later_volume("game.part01.rar"));
        assert!(later_volume("game.part2.rar"));
        assert!(!later_volume("game.zip"));
    }

    #[test]
    fn archives_inside_an_archive_are_found() {
        let folder = std::env::temp_dir().join(format!("aster-nested-{}", std::process::id()));
        let inner = folder.join("Game");
        let _ = fs::create_dir_all(&inner);
        fs::write(inner.join("Game.rar"), b"Rar!\x1a\x07\x01\x00").unwrap();
        fs::write(inner.join("Game.r00"), b"Rar!\x1a\x07\x01\x00").unwrap();
        fs::write(inner.join("Game.exe"), b"MZ\x90\x00").unwrap();
        let found = nested_archives(&folder);
        // The set's first volume only, and the program is not an archive.
        assert_eq!(found, vec![inner.join("Game.rar")]);
        let _ = fs::remove_dir_all(&folder);
    }

    #[test]
    fn archives_are_told_apart_by_their_extension() {
        assert_eq!(archive_kind(Path::new("game.zip")), Some(Archive::Zip));
        assert_eq!(archive_kind(Path::new("GAME.ZIP")), Some(Archive::Zip));
        assert_eq!(archive_kind(Path::new("game.7z")), Some(Archive::SevenZip));
        assert_eq!(archive_kind(Path::new("game.part1.rar")), Some(Archive::Other));
        assert_eq!(archive_kind(Path::new("game.zip.001")), Some(Archive::Other));
        assert_eq!(archive_kind(Path::new("game.exe")), None);
        assert_eq!(archive_kind(Path::new("game")), None);
    }

    #[test]
    fn the_game_itself_beats_the_helpers_beside_it() {
        let root = Path::new("C:\\Games\\Half-Life 2");
        let game = root.join("hl2.exe");
        let helper = root.join("bin").join("vcredist_x64.exe");
        let installer = root.join("setup.exe");
        assert!(program_score(&game, root, "Half-Life 2", 12 << 20) > program_score(&helper, root, "Half-Life 2", 12 << 20));
        assert_eq!(program_score(&installer, root, "Half-Life 2", 90 << 20), i64::MIN);
        let unreal = root.join("Binaries").join("Win64").join("HalfLife2-Win64-Shipping.exe");
        assert!(program_score(&unreal, root, "Half-Life 2", 90 << 20) > program_score(&game, root, "Half-Life 2", 2 << 20));
    }

    #[test]
    fn a_download_only_writes_names_aster_would_write() {
        for path in ["game/file.exe", "game/data/readme.txt"] {
            assert!(plain_relative(Path::new(path)), "{path}");
        }
        for path in ["../game.exe", "/etc/passwd", "", "game/NUL", "game/trailing. "] {
            assert!(!plain_relative(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn the_file_keeps_the_name_the_link_gives_it() {
        assert_eq!(file_name("https://cdn.torbox.app/abc123/Game.rar", "Fallback"), "Game.rar");
        assert_eq!(file_name("https://cdn.torbox.app/x?token=1&filename=Space%20Game.zip", "Fallback"), "Space Game.zip");
        assert_eq!(file_name("https://cdn.torbox.app/abc123", "Fallback"), "abc123");
    }

    #[test]
    fn a_magnet_names_the_hash_a_cache_check_takes() {
        let hash = "aabbccddeeff00112233445566778899aabbccdd";
        assert_eq!(magnet_hash(&format!("magnet:?xt=urn:btih:{hash}&dn=Some%20Game")), hash);
        assert_eq!(magnet_hash(&format!("MAGNET:?XT=URN:BTIH:{}", hash.to_uppercase())), hash);
        assert_eq!(magnet_hash(hash), "");
        assert_eq!(magnet_hash("https://example.test/a.nzb"), "");
    }

    #[test]
    fn a_cached_answer_says_whether_torbox_already_holds_it() {
        let hash = "aabbccddeeff00112233445566778899aabbccdd";
        let held: Value = serde_json::from_str(&format!(r#"{{"data":[{{"hash":"{hash}","files":[]}}]}}"#)).unwrap();
        let missing: Value = serde_json::from_str(r#"{"data":[]}"#).unwrap();
        let nothing: Value = serde_json::from_str(r#"{"data":null}"#).unwrap();
        let keyed: Value = serde_json::from_str(&format!(r#"{{"data":{{"{hash}":{{}}}}}}"#)).unwrap();
        assert_eq!(cached_from(&held["data"], hash), Some(true));
        assert_eq!(cached_from(&missing["data"], hash), Some(false));
        assert_eq!(cached_from(&nothing["data"], hash), Some(false));
        assert_eq!(cached_from(&keyed["data"], hash), Some(true));
        // Another hash being cached says nothing about ours.
        assert_eq!(cached_from(&held["data"], "1111111111111111111111111111111111111111"), Some(false));
    }

    #[test]
    fn adding_a_download_reads_the_id_torbox_gave_it() {
        let magnet: Value = serde_json::from_str(r#"{"torrent_id":412,"queued_id":null,"hash":"abc"}"#).unwrap();
        let added = added_of(&magnet, String::new());
        assert_eq!(added.id, 412);
        assert_eq!(added.hash, "abc");
        assert_eq!(added.cached, None);

        let usenet: Value = serde_json::from_str(r#"{"usenetdownload_id":"77"}"#).unwrap();
        assert_eq!(added_of(&usenet, "kept".into()).id, 77);
        // TorBox said nothing useful: the magnet's own hash is kept, and no id means no tracking.
        assert_eq!(added_of(&Value::Null, "kept".into()), Added { id: 0, hash: "kept".into(), cached: None });
    }

    #[test]
    fn a_page_offers_the_files_aster_can_unpack() {
        let base = reqwest::Url::parse("https://files.example/games/entry.html").unwrap();
        let page = r#"<a href="Nightshift.zip">z</a>
            <a href='/files/Other%20Game.7z'>o</a>
            <a href="https://cdn.example/third.rar?token=1&amp;x=2">t</a>
            <a href="readme.html">no</a>
            <a href="/files/Launcher.exe">e</a>
            <a href="Nightshift.zip">again</a>
            <a href="magnet:?xt=urn:btih:abc">no</a>"#;
        let found = links_in(page, &base);
        assert_eq!(
            found.iter().map(|link| link.url.as_str()).collect::<Vec<_>>(),
            vec![
                "https://files.example/games/Nightshift.zip",
                "https://files.example/files/Other%20Game.7z",
                "https://cdn.example/third.rar?token=1&x=2",
                "https://files.example/files/Launcher.exe",
            ]
        );
        // The row says a name a person reads, not the escapes the link uses.
        assert_eq!(found[1].name, "Other Game.7z");
        assert!(links_in("", &base).is_empty());
        assert!(links_in("<a href=Nightshift.zip>z</a>", &base).is_empty());
    }

    #[test]
    fn only_http_and_https_links_are_fetched() {
        assert!(web_link("https://bzzhr.to/abc/Game.zip").is_ok());
        assert!(web_link(" file:///C:/Windows/System32/cmd.exe ").is_err());
        assert!(web_link("javascript:void(0)").is_err());
        assert!(web_link("https://user:secret@example.test/x.zip").is_err());
        assert!(web_link("not a link").is_err());
        assert_eq!(link_text("/files/Other%20Game.zip"), "/files/Other Game.zip");
        assert_eq!(link_text("100%.zip"), "100%.zip");
    }

    #[test]
    fn a_torrent_goes_up_as_a_multipart_body() {
        let body = multipart("aster1", &[("seed", "false".to_owned())], Some(("game.torrent", b"d4:infod")));
        let text = String::from_utf8_lossy(&body);
        assert!(text.starts_with("--aster1\r\n"));
        assert!(text.contains("name=\"seed\"\r\n\r\nfalse\r\n"));
        assert!(text.contains("filename=\"game.torrent\""));
        assert!(text.contains("d4:infod"));
        assert!(text.ends_with("--aster1--\r\n"));
        // A name with a quote in it cannot break the header it sits in.
        let quoted = multipart("b", &[], Some(("a\"b.torrent", b"d")));
        assert!(String::from_utf8_lossy(&quoted).contains("filename=\"a_b.torrent\""));
    }

    #[test]
    fn the_pieces_of_a_file_cover_it_once_and_in_order() {
        // A hundred bytes over four connections: 25 each, and the last takes what is left.
        assert_eq!(piece_ranges(100, 4), vec![(0, 25), (25, 50), (50, 75), (75, 100)]);
        // A file that does not divide evenly still adds up to the whole file.
        let ranges = piece_ranges(1001, 4);
        assert_eq!(ranges.first().unwrap().0, 0);
        assert_eq!(ranges.last().unwrap().1, 1001);
        for pair in ranges.windows(2) {
            assert_eq!(pair[0].1, pair[1].0);
        }
        // Never more pieces than there are bytes, and nothing to fetch is no piece at all.
        assert_eq!(piece_ranges(3, 4), vec![(0, 1), (1, 2), (2, 3)]);
        assert!(piece_ranges(0, 4).is_empty());
    }

    #[test]
    fn the_size_of_a_file_is_read_from_a_range_answer() {
        assert_eq!(total_of("bytes 0-0/1234"), Some(1234));
        assert_eq!(total_of("bytes 0-0/*"), None);
        assert_eq!(total_of("nonsense"), None);
    }

    #[test]
    fn a_piece_sits_beside_the_file_it_belongs_to() {
        let target = Path::new("C:\\Aster\\staging\\0042-Game.rar");
        assert_eq!(piece_path(target, 2), Path::new("C:\\Aster\\staging\\0042-Game.rar.aster2"));
    }

    #[test]
    fn a_game_folder_can_be_deleted_and_the_system_folders_cannot() {
        let temp = std::env::temp_dir().join(format!("aster-delete-{:x}", crate::model::now())).join("Game");
        fs::create_dir_all(&temp).unwrap();
        assert!(deletable_folder(&temp).is_ok());
        let _ = fs::remove_dir_all(temp.parent().unwrap());
        assert!(deletable_folder(Path::new("C:\\")).is_err());
        assert!(deletable_folder(Path::new("C:\\Windows\\System32")).is_err());
        assert!(deletable_folder(Path::new("C:\\Program Files\\Steam\\steamapps")).is_err());
    }
}
