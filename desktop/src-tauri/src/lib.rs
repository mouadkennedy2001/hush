//! Hush desktop shell (Tauri v2 — feather-light, no Electron).
//!
//! The window first loads a tiny local start page (desktop/src) which
//! probes the configured Hush server and then navigates into the real
//! Hush web app. This Rust side adds two things on top of plain browsing:
//! deep links (`hush://r/CODE`, `hush://s/ID?invite=…#key=…`, and full
//! `https://your-host/r/CODE` links) that open/focus the window on the
//! right room, and a single-instance guarantee so a second click focuses
//! the running app instead of spawning a new window.
//!
//! Security rule: a deep link can only ever become an in-app PATH
//! (`/r/…` or `/s/…`); the host part is discarded, so a crafted link can
//! never steer the window to an arbitrary origin.

use std::io::Write;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_notification::NotificationExt;

/// The most recent deep-link path waiting for the shell page to consume.
pub struct PendingLink(pub Mutex<Option<String>>);

/// Latest available update, cached so the web page and the startup check
/// share one GitHub API call.
pub struct UpdateCache(pub Mutex<Option<UpdateInfo>>);

/// Set when the user chooses Quit (tray menu / installer restart) so the
/// close-to-tray handler lets the window actually close.
static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);

const RELEASES_API: &str =
    "https://api.github.com/repos/mouadkennedy2001/hush/releases/latest";
/// A newer desktop build found on GitHub Releases.
#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    #[serde(rename = "assetUrl")]
    pub asset_url: String,
    #[serde(rename = "assetName")]
    pub asset_name: String,
}

/// Parse `v15.5.0` / `15.5.0` into numeric parts for comparison.
fn version_parts(version: &str) -> Vec<u64> {
    version
        .trim()
        .trim_start_matches('v')
        .split(|c: char| !c.is_ascii_digit())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

/// True when `candidate` is a strictly newer version than `current`.
pub fn is_newer_version(candidate: &str, current: &str) -> bool {
    let a = version_parts(candidate);
    let b = version_parts(current);
    let len = a.len().max(b.len());
    for i in 0..len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// Pick the installer asset for an OS (`windows`/`macos`/`linux`) from the
/// GitHub release assets JSON. Windows prefers the NSIS setup exe.
pub fn select_update_asset(
    assets: &serde_json::Value,
    os: &str,
) -> Option<(String, String)> {
    let list = assets.as_array()?;
    let find = |suffixes: &[&str]| -> Option<(String, String)> {
        for suffix in suffixes {
            for asset in list {
                let name = asset.get("name")?.as_str()?.to_string();
                if name.to_lowercase().ends_with(suffix) {
                    let url = asset
                        .get("browser_download_url")?
                        .as_str()?
                        .to_string();
                    return Some((name, url));
                }
            }
        }
        None
    };
    match os {
        "macos" => find(&[".dmg"]),
        "linux" => find(&[".deb", ".appimage"]),
        _ => find(&["-setup.exe", ".exe", ".msi"]),
    }
}

fn current_os() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "windows"
    }
}

/// Fetch the latest GitHub release and return update info when it is
/// newer than this build. Pure network + parsing; never panics.
/// One retry guards against a transient GitHub/network hiccup turning
/// into a wrong "you are up to date" (or a scary error) — v15.9.
fn fetch_latest_update() -> Option<UpdateInfo> {
    fetch_latest_update_once().or_else(|| {
        std::thread::sleep(Duration::from_millis(600));
        fetch_latest_update_once()
    })
}

fn fetch_latest_update_once() -> Option<UpdateInfo> {
    let response = ureq::get(RELEASES_API)
        .timeout(Duration::from_secs(15))
        .set("User-Agent", concat!("HushDesktop/", env!("CARGO_PKG_VERSION")))
        .set("Accept", "application/vnd.github+json")
        .call()
        .ok()?;
    let body = response.into_string().ok()?;
    let release: serde_json::Value = serde_json::from_str(&body).ok()?;
    let tag = release.get("tag_name")?.as_str()?.trim().to_string();
    let version = tag.trim_start_matches('v').to_string();
    if !is_newer_version(&version, env!("CARGO_PKG_VERSION")) {
        return None;
    }
    let (asset_name, asset_url) =
        select_update_asset(release.get("assets")?, current_os())?;
    Some(UpdateInfo {
        version,
        asset_url,
        asset_name,
    })
}

/// Safe temp file name for a downloaded installer.
fn installer_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let safe: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "._-".contains(*c))
        .collect();
    if safe.is_empty() || !safe.contains('.') {
        if cfg!(target_os = "macos") {
            "Hush.dmg".to_string()
        } else if cfg!(target_os = "linux") {
            "Hush.deb".to_string()
        } else {
            "Hush-setup.exe".to_string()
        }
    } else {
        safe
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Keep only safe path characters and require a room/server path.
fn sanitize_path(candidate: String) -> Option<String> {
    if candidate.is_empty() || candidate.len() > 2048 {
        return None;
    }
    if candidate.contains("..")
        || candidate.contains('\\')
        || candidate.chars().any(|c| c.is_control())
    {
        return None;
    }
    const ALLOWED: &str =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/-_.~?=&%#:+@";
    if !candidate.chars().all(|c| ALLOWED.contains(c)) {
        return None;
    }
    let path_only = candidate.split(['?', '#']).next().unwrap_or("");
    if path_only == "/"
        || path_only.starts_with("/r/")
        || path_only.starts_with("/s/")
    {
        Some(candidate)
    } else {
        None
    }
}

/// Normalize any supported link form into a safe in-app path:
/// - `hush://r/CODE`, `hush://s/ID?invite=CODE#key=KEY`
/// - `hush://open?url=<encoded https hush url>`
/// - `https://any-host/r/CODE` / `http://…/s/ID` (host is discarded)
pub fn parse_deep_link(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Some(rest) = raw
        .strip_prefix("hush://")
        .or_else(|| raw.strip_prefix("HUSH://"))
    {
        if let Some(query) = rest.strip_prefix("open?") {
            for pair in query.split('&') {
                if let Some(value) = pair.strip_prefix("url=") {
                    return parse_deep_link(&percent_decode(value));
                }
            }
            return None;
        }
        return sanitize_path(format!("/{rest}"));
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        let after_host = raw.splitn(4, '/').nth(3)?;
        return sanitize_path(format!("/{after_host}"));
    }
    if raw.starts_with('/') {
        return sanitize_path(raw.to_string());
    }
    None
}

fn find_link_in_args(args: &[String]) -> Option<String> {
    args.iter().find_map(|arg| parse_deep_link(arg))
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn handle_url(app: &AppHandle, raw: &str) {
    if let Some(path) = parse_deep_link(raw) {
        if let Some(state) = app.try_state::<PendingLink>() {
            if let Ok(mut pending) = state.0.lock() {
                *pending = Some(path.clone());
            }
        }
        let _ = app.emit("hush:deep-link", path.clone());
        // If the window is already showing the real (remote) Hush app, steer
        // it ourselves: the page has no Tauri listener, but a same-origin
        // relative navigation is exactly the in-app path we validated.
        // On the local start page the event above is enough (the page runs
        // the server probe and then navigates).
        if let Some(window) = app.get_webview_window("main") {
            let quoted = serde_json::to_string(&path).unwrap_or_else(|_| "\"\"".into());
            let script = format!(
                "try{{window.__HUSH_DESKTOP__=true;if(/^https?:$/.test(location.protocol)){{var cur=location.pathname+location.search+location.hash;if(cur!=={quoted})location.assign({quoted});}}}}catch(e){{}}"
            );
            let _ = window.eval(script);
        }
    }
    focus_main_window(app);
}

/// The shell start page asks for the cold-start deep link, if any.
#[tauri::command]
fn get_pending_deep_link(state: State<'_, PendingLink>) -> Option<String> {
    state.0.lock().ok().and_then(|pending| pending.clone())
}

/// Reachability probe for the configured server (TCP connect only, so it
/// works for http and https servers alike and never involves CORS).
#[tauri::command]
fn probe_server(url: String) -> bool {
    let Some(addr) = server_socket_addr(&url) else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok()
}

/// HTTP health probe: GET {url}/api/health and report whether the server
/// answered with a 2xx. Unlike the TCP probe this distinguishes a healthy
/// Hush from a rate-limited (429) or still-booting (503) deployment, which
/// is what the official-server failover in the start page needs.
#[tauri::command]
fn probe_http(url: String) -> bool {
    let target = format!("{}/api/health", url.trim_end_matches('/'));
    match ureq::get(&target)
        .timeout(Duration::from_secs(5))
        .set("User-Agent", concat!("HushDesktop/", env!("CARGO_PKG_VERSION")))
        .call()
    {
        Ok(response) => (200..300).contains(&response.status()),
        Err(ureq::Error::Status(code, _)) => (200..300).contains(&code),
        Err(_) => false,
    }
}

/// Check GitHub Releases for a newer desktop build. Returns the cached
/// result when the startup check already found one. Network failures are
/// reported as Err (with the real reason) instead of a silent None, so the
/// UI can show what actually went wrong and offer a retry — v15.9.
#[tauri::command]
async fn check_for_update(
    state: State<'_, UpdateCache>,
) -> Result<Option<UpdateInfo>, String> {
    if let Ok(cache) = state.0.lock() {
        if let Some(info) = cache.clone() {
            return Ok(Some(info));
        }
    }
    let info = tauri::async_runtime::spawn_blocking(fetch_latest_update)
        .await
        .map_err(|e| format!("update check task failed: {e}"))?;
    match info {
        Some(info) => {
            if let Ok(mut cache) = state.0.lock() {
                *cache = Some(info.clone());
            }
            Ok(Some(info))
        }
        None => {
            // Distinguish "already latest" from "could not reach GitHub":
            // probe once more and surface a readable error when offline.
            let reachable = ureq::get(RELEASES_API)
                .timeout(Duration::from_secs(8))
                .set(
                    "User-Agent",
                    concat!("HushDesktop/", env!("CARGO_PKG_VERSION")),
                )
                .call()
                .is_ok();
            if reachable {
                Ok(None)
            } else {
                Err("Could not reach GitHub Releases. Check your connection and try again."
                    .to_string())
            }
        }
    }
}

fn download_update_blocking(url: String, name: String) -> Result<String, String> {
    if !url.starts_with("https://") {
        return Err("update url must be https".to_string());
    }
    let file_name = installer_file_name(&name);
    let target = std::env::temp_dir().join(&file_name);
    let response = ureq::get(&url)
        .timeout(Duration::from_secs(600))
        .set("User-Agent", concat!("HushDesktop/", env!("CARGO_PKG_VERSION")))
        .call()
        .map_err(|e| format!("download failed: {e}"))?;
    let mut reader = response.into_reader();
    let mut file =
        std::fs::File::create(&target).map_err(|e| format!("create {}: {e}", target.display()))?;
    std::io::copy(&mut reader, &mut file).map_err(|e| format!("download failed: {e}"))?;
    file.flush().map_err(|e| e.to_string())?;
    // A truncated "installer" (redirect page, rate-limited body, wart)
    // must never be launched: Hush installers are far larger than 1 MB.
    let size = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
    if size < 1_048_576 {
        let _ = std::fs::remove_file(&target);
        return Err(format!(
            "downloaded installer looks incomplete ({size} bytes); try again"
        ));
    }
    target
        .to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "installer path is not valid UTF-8".to_string())
}

/// Download the update installer to the temp folder and return its path.
/// Only https URLs are accepted so a remote page cannot steer this to a
/// local file or an arbitrary scheme.
#[tauri::command]
async fn download_update(url: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || download_update_blocking(url, name))
        .await
        .map_err(|e| format!("download task failed: {e}"))?
}

fn launch_installer_blocking(app: AppHandle, path: String) -> Result<(), String> {
    let installer = std::path::Path::new(&path);
    if !installer.is_file() {
        return Err(format!("installer not found: {path}"));
    }
    let lower = path.to_lowercase();
    let mut command;
    #[cfg(target_os = "windows")]
    {
        if lower.ends_with(".msi") {
            command = std::process::Command::new("msiexec");
            command.arg("/i").arg(&path);
        } else {
            command = std::process::Command::new(&path);
            if lower.ends_with(".exe") {
                command.arg("/S");
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        command = std::process::Command::new("open");
        command.arg(&path);
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        command = std::process::Command::new("xdg-open");
        command.arg(&path);
    }
    command
        .spawn()
        .map_err(|e| format!("launch installer: {e}"))?;
    if cfg!(target_os = "windows") {
        QUIT_REQUESTED.store(true, Ordering::SeqCst);
        std::thread::spawn(move || {
            // Give the NSIS installer a moment to take over before we exit,
            // so it never races a still-running app holding the exe files.
            std::thread::sleep(Duration::from_millis(1500));
            app.exit(0);
        });
    }
    Ok(())
}

/// Launch a downloaded installer. Windows NSIS runs silently (`/S`) and
/// MSI via msiexec; macOS/Linux open the file with the OS handler. On
/// Windows the app then quits so the installer can replace its files.
#[tauri::command]
fn launch_installer(app: AppHandle, path: String) -> Result<(), String> {
    launch_installer_blocking(app, path)
}

/// One-shot update (v15.9): check GitHub, download the installer for this
/// OS and launch it — all inside Rust, off the main thread. The web UI
/// makes a single invoke instead of chaining check → download → launch,
/// which was the fragile path behind the old "update always errors".
/// Returns the installed version on success; errors carry the real reason.
#[tauri::command]
async fn install_update(app: AppHandle) -> Result<String, String> {
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let info = fetch_latest_update()
            .ok_or_else(|| "No newer Hush version is available right now.".to_string())?;
        let path = download_update_blocking(info.asset_url.clone(), info.asset_name.clone())?;
        launch_installer_blocking(app_for_task, path)?;
        Ok(info.version)
    })
    .await
    .map_err(|e| format!("update task failed: {e}"))?
}

/// Alias kept for shells/pages that probe for the newer command name
/// first (v15.12 updater rebuild). Same one-shot behavior.
#[tauri::command]
async fn install_update_now(app: AppHandle) -> Result<String, String> {
    install_update(app).await
}

/// Legacy-name alias (v15.12): some cached pages call the update
/// "download and install" — accept it instead of failing the invoke.
#[tauri::command]
async fn download_and_install_update(app: AppHandle) -> Result<String, String> {
    install_update(app).await
}

/// Open an https installer URL in the system browser. This is the
/// last-resort updater path used when a shell cannot run the installer
/// itself (e.g. ACL rejects the one-shot command): the user still ends
/// up with the download in their browser instead of an error banner.
#[tauri::command]
fn open_installer_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("installer url must be https".to_string());
    }
    let status = {
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("rundll32")
                .args(["url.dll,FileProtocolHandler", &url])
                .status()
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open").arg(&url).status()
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open").arg(&url).status()
        }
    };
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("open installer url exited with {s}")),
        Err(e) => Err(format!("open installer url: {e}")),
    }
}

/// Show a native OS notification for a mention received while the app
/// window is hidden in the tray or unfocused (called from the web app).
#[tauri::command]
fn notify_message(app: AppHandle, title: String, body: String) {
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
}

/* ---------------- "Playing now" game detection ----------------
 * The web app polls `get_running_games` (~every 20s) and broadcasts the top
 * result as the user's activity. Detection is best-effort and layered:
 *   1. known-game database matched by process name (Steam/PC/Xbox/PS titles)
 *   2. known-game database matched by window-title keywords
 *   3. fallback: any titled window whose process is not a browser/chat/
 *      launcher/system app, humanized from its process name
 * Browsers/chat apps/launchers are denied in every layer so watching a
 * "Fortnite" video in Chrome never shows up as playing Fortnite. */

/// One detected game/app the web UI can show as "Playing …".
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RunningGame {
    pub name: String,
    #[serde(rename = "processName")]
    pub process_name: String,
    pub platform: String,
}

/// (process stem, display name, platform) for well-known games.
const KNOWN_GAMES: &[(&str, &str, &str)] = &[
    ("fortniteclient-win64-shipping", "Fortnite", "pc"),
    ("fortniteclient", "Fortnite", "pc"),
    ("valorant-win64-shipping", "Valorant", "pc"),
    ("valorant", "Valorant", "pc"),
    ("league of legends", "League of Legends", "pc"),
    ("leagueoflegends", "League of Legends", "pc"),
    ("r5apex", "Apex Legends", "steam"),
    ("apexlegends", "Apex Legends", "steam"),
    ("cs2", "Counter-Strike 2", "steam"),
    ("csgo", "Counter-Strike 2", "steam"),
    ("dota2", "Dota 2", "steam"),
    ("team fortress 2", "Team Fortress 2", "steam"),
    ("tf2", "Team Fortress 2", "steam"),
    ("gta5", "Grand Theft Auto V", "steam"),
    ("gta_sa", "Grand Theft Auto: San Andreas", "steam"),
    ("rdr2", "Red Dead Redemption 2", "steam"),
    ("playrdr2", "Red Dead Redemption 2", "steam"),
    ("cod", "Call of Duty", "pc"),
    ("modernwarfare", "Call of Duty", "pc"),
    ("warzone", "Call of Duty: Warzone", "pc"),
    ("overwatch", "Overwatch 2", "steam"),
    ("robloxplayerbeta", "Roblox", "pc"),
    ("rocketleague", "Rocket League", "steam"),
    ("destiny2", "Destiny 2", "steam"),
    ("rainbowsix", "Rainbow Six Siege", "steam"),
    ("rainbowsixsiege", "Rainbow Six Siege", "steam"),
    ("rustclient", "Rust", "steam"),
    ("deadbydaylight", "Dead by Daylight", "steam"),
    ("dbd", "Dead by Daylight", "steam"),
    ("eldenring", "Elden Ring", "steam"),
    ("baldursgate3", "Baldur's Gate 3", "steam"),
    ("bg3", "Baldur's Gate 3", "steam"),
    ("helldivers2", "Helldivers 2", "steam"),
    ("palworld", "Palworld", "steam"),
    ("palworld-win64-shipping", "Palworld", "steam"),
    ("hogwartslegacy", "Hogwarts Legacy", "steam"),
    ("cyberpunk2077", "Cyberpunk 2077", "steam"),
    ("witcher3", "The Witcher 3: Wild Hunt", "steam"),
    ("skyrimse", "The Elder Scrolls V: Skyrim", "steam"),
    ("fallout4", "Fallout 4", "steam"),
    ("hades", "Hades", "steam"),
    ("hades2", "Hades II", "steam"),
    ("stardewvalley", "Stardew Valley", "steam"),
    ("terraria", "Terraria", "steam"),
    ("thesims4", "The Sims 4", "pc"),
    ("ts4", "The Sims 4", "pc"),
    ("minecraft.windows", "Minecraft", "pc"),
    ("minecraft", "Minecraft", "pc"),
    ("genshinimpact", "Genshin Impact", "pc"),
    ("yuan-shen", "Genshin Impact", "pc"),
    ("starrail", "Honkai: Star Rail", "pc"),
    ("fc25", "EA Sports FC 25", "pc"),
    ("fc26", "EA Sports FC 26", "pc"),
    ("fifa23", "EA Sports FC 24", "pc"),
    ("tekken8", "Tekken 8", "steam"),
    ("streetfighter6", "Street Fighter 6", "steam"),
    ("beamng.drive", "BeamNG.drive", "steam"),
    ("assettocorsa", "Assetto Corsa", "steam"),
    ("eurotrucksimulator2", "Euro Truck Simulator 2", "steam"),
    ("amongus", "Among Us", "steam"),
    ("fallguys_client", "Fall Guys", "steam"),
    ("portal2", "Portal 2", "steam"),
    ("pubg", "PUBG: Battlegrounds", "steam"),
    ("tslgame", "PUBG: Battlegrounds", "steam"),
    ("gow", "God of War", "steam"),
    ("haloinfinite", "Halo Infinite", "xbox"),
    ("forzahorizon5", "Forza Horizon 5", "xbox"),
    ("forzamotorsport", "Forza Motorsport", "xbox"),
    ("gears5", "Gears 5", "xbox"),
    ("seaofthieves", "Sea of Thieves", "xbox"),
];

/// (lowercase title needle, display name, platform)
const KNOWN_TITLE_GAMES: &[(&str, &str, &str)] = &[
    ("fortnite", "Fortnite", "pc"),
    ("valorant", "Valorant", "pc"),
    ("league of legends", "League of Legends", "pc"),
    ("counter-strike", "Counter-Strike 2", "steam"),
    ("grand theft auto", "Grand Theft Auto V", "steam"),
    ("apex legends", "Apex Legends", "steam"),
    ("call of duty", "Call of Duty", "pc"),
    ("warzone", "Call of Duty: Warzone", "pc"),
    ("overwatch", "Overwatch 2", "steam"),
    ("roblox", "Roblox", "pc"),
    ("destiny 2", "Destiny 2", "steam"),
    ("rainbow six siege", "Rainbow Six Siege", "steam"),
    ("dead by daylight", "Dead by Daylight", "steam"),
    ("elden ring", "Elden Ring", "steam"),
    ("baldur's gate", "Baldur's Gate 3", "steam"),
    ("helldivers", "Helldivers 2", "steam"),
    ("palworld", "Palworld", "steam"),
    ("genshin impact", "Genshin Impact", "pc"),
    ("rocket league", "Rocket League", "steam"),
    ("hogwarts legacy", "Hogwarts Legacy", "steam"),
    ("cyberpunk 2077", "Cyberpunk 2077", "steam"),
    ("witcher 3", "The Witcher 3: Wild Hunt", "steam"),
    ("skyrim", "The Elder Scrolls V: Skyrim", "steam"),
    ("minecraft", "Minecraft", "pc"),
    ("stardew valley", "Stardew Valley", "steam"),
    ("terraria", "Terraria", "steam"),
    ("the sims 4", "The Sims 4", "pc"),
    ("tekken 8", "Tekken 8", "steam"),
    ("street fighter 6", "Street Fighter 6", "steam"),
    ("red dead redemption", "Red Dead Redemption 2", "steam"),
    ("god of war", "God of War", "steam"),
    ("halo infinite", "Halo Infinite", "xbox"),
    ("forza horizon", "Forza Horizon 5", "xbox"),
    ("sea of thieves", "Sea of Thieves", "xbox"),
];

/// Processes that are never "the game being played": Hush itself, browsers,
/// chat/voice apps, store launchers, dev tools and Windows shell processes.
const DENIED_PROCESSES: &[&str] = &[
    "hush", "discord", "steam", "epicgameslauncher", "goggalaxy", "eadesktop",
    "ealauncher", "ubisoftconnect", "upc", "battle.net", "battlenet",
    "riotclientservices", "riot client", "minecraftlauncher", "origin",
    "chrome", "msedge", "firefox", "brave", "opera", "operagx", "vivaldi",
    "arc", "safari", "code", "codeinsiders", "visualstudio", "devenv",
    "explorer", "taskmgr", "systemsettings", "applicationframehost",
    "textinputhost", "shellexperiencehost", "startmenuexperiencehost",
    "searchhost", "searchindexer", "runtimebroker", "dwm", "csrss",
    "winlogon", "lsass", "services", "svchost", "audiodg", "conhost", "cmd",
    "powershell", "pwsh", "windowsterminal", "wt", "notepad", "wordpad",
    "calculatorapp", "teams", "msteams", "slack", "zoom", "skype", "whatsapp",
    "telegram", "signal", "spotify", "itunes", "vlc", "obs64", "obs32",
    "streamlabs obs", "xsplit", "geforceexperience", "nvcontainer",
    "fontdrvhost", "sihost", "ctfmon", "dllhost", "wmiprvse", "spoolsv",
    "securityhealthservice", "msmpeng", "nissrv", "googleupdate",
];

fn process_stem(raw: &str) -> String {
    let base = raw.trim().rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let base = base.strip_suffix(".exe").unwrap_or(base);
    base.trim().to_lowercase()
}

fn is_denied_process(stem: &str) -> bool {
    DENIED_PROCESSES.contains(&stem)
}

/// "deadbydaylight" → "Deadbydaylight", "someGame_Engine" → "Some Game Engine".
pub fn humanize_process_name(stem: &str) -> String {
    let mut out = String::new();
    let mut prev_lower = false;
    for ch in stem.chars() {
        if ch == '_' || ch == '-' || ch == '.' {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            prev_lower = false;
            continue;
        }
        if ch.is_uppercase() && prev_lower {
            out.push(' ');
        }
        out.push(ch);
        prev_lower = ch.is_lowercase() || ch.is_numeric();
    }
    out.split_whitespace()
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Parse `tasklist /fo csv /nh` output into lowercase process stems.
pub fn parse_tasklist_csv(output: &str) -> Vec<String> {
    let mut stems = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("INFO:") {
            continue;
        }
        // First quoted CSV field is the image name: "chrome.exe","1234",…
        let Some(rest) = line.strip_prefix('"') else { continue };
        let Some(end) = rest.find('"') else { continue };
        let stem = process_stem(&rest[..end]);
        if !stem.is_empty() {
            stems.push(stem);
        }
    }
    stems
}

/// Parse the PowerShell window dump (`ProcessName<TAB>MainWindowTitle`).
pub fn parse_window_lines(output: &str) -> Vec<(String, String)> {
    let mut windows = Vec::new();
    for line in output.lines() {
        let line = line.trim_end();
        if line.is_empty() {
            continue;
        }
        let Some((process, title)) = line.split_once('\t') else { continue };
        let stem = process_stem(process);
        let title = title.trim().to_string();
        if !stem.is_empty() && !title.is_empty() {
            windows.push((stem, title));
        }
    }
    windows
}

fn known_by_exe(stem: &str) -> Option<(&'static str, &'static str)> {
    KNOWN_GAMES
        .iter()
        .find(|(needle, _, _)| *needle == stem)
        .map(|(_, name, platform)| (*name, *platform))
}

fn known_by_title(title_lower: &str) -> Option<(&'static str, &'static str)> {
    // "Minecraft Launcher" windows are the launcher, not a game session.
    if title_lower.contains("launcher") {
        return None;
    }
    KNOWN_TITLE_GAMES
        .iter()
        .find(|(needle, _, _)| title_lower.contains(needle))
        .map(|(_, name, platform)| (*name, *platform))
}

/// Resolve raw (stem, title) candidates into displayable games: known process
/// first, known title second, humanized fallback last. Denied processes are
/// skipped in every layer. Pure function — unit-tested below.
pub fn resolve_running_games(candidates: Vec<(String, String)>) -> Vec<RunningGame> {
    let mut games: Vec<RunningGame> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut matched_stems: Vec<String> = Vec::new();
    let mut push = |name: &str, stem: &str, platform: &str, out: &mut Vec<RunningGame>| {
        let key = name.to_lowercase();
        if seen.contains(&key) {
            return;
        }
        seen.push(key);
        out.push(RunningGame {
            name: name.to_string(),
            process_name: stem.to_string(),
            platform: platform.to_string(),
        });
    };

    // 1) Known by process name.
    for (stem, _) in &candidates {
        if is_denied_process(stem) {
            continue;
        }
        if let Some((name, platform)) = known_by_exe(stem) {
            matched_stems.push(stem.clone());
            push(name, stem, platform, &mut games);
        }
    }
    // 2) Known by window title.
    for (stem, title) in &candidates {
        if is_denied_process(stem) || title.trim().is_empty() {
            continue;
        }
        if let Some((name, platform)) = known_by_title(&title.to_lowercase()) {
            matched_stems.push(stem.clone());
            push(name, stem, platform, &mut games);
        }
    }
    // 3) Fallback: titled windows from non-denied processes that no known
    //    pass claimed (otherwise "javaw" would also appear as a game).
    for (stem, title) in &candidates {
        if games.len() >= 8 {
            break;
        }
        if matched_stems.contains(stem)
            || is_denied_process(stem)
            || title.trim().len() < 3
            || title.to_lowercase().contains("launcher")
        {
            continue;
        }
        let alpha = stem.chars().filter(|c| c.is_alphabetic()).count();
        if alpha < 4 {
            continue;
        }
        let name = humanize_process_name(stem);
        if name.is_empty() {
            continue;
        }
        push(&name, stem, "pc", &mut games);
    }
    games
}

#[cfg(target_os = "windows")]
fn detect_running_games_blocking() -> Vec<RunningGame> {
    let mut candidates: Vec<(String, String)> = Vec::new();

    // All running processes (names only) — catches games whose window we
    // might miss, and is a fast native command.
    if let Ok(out) = std::process::Command::new("tasklist")
        .args(["/fo", "csv", "/nh"])
        .output()
    {
        let text = String::from_utf8_lossy(&out.stdout);
        for stem in parse_tasklist_csv(&text) {
            candidates.push((stem, String::new()));
        }
    }

    // Visible windows with titles (ProcessName + MainWindowTitle) — the
    // signal for title matching and the humanized fallback.
    let script = "Get-Process | Where-Object { $_.MainWindowTitle } | \
                  ForEach-Object { $_.ProcessName + \"`t\" + $_.MainWindowTitle }";
    if let Ok(out) = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
        .output()
    {
        let text = String::from_utf8_lossy(&out.stdout);
        candidates.extend(parse_window_lines(&text));
    }

    resolve_running_games(candidates)
}

#[cfg(not(target_os = "windows"))]
fn detect_running_games_blocking() -> Vec<RunningGame> {
    // macOS/Linux: process names only (no window titles without extra tools).
    // Known-game matching still works; the titled fallback simply never fires.
    let mut candidates: Vec<(String, String)> = Vec::new();
    if let Ok(out) = std::process::Command::new("ps").args(["-eo", "comm="]).output() {
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let stem = process_stem(line);
            if !stem.is_empty() {
                candidates.push((stem, String::new()));
            }
        }
    }
    resolve_running_games(candidates)
}

/// Detect games/apps currently running, best first (known games before
/// fallback apps). Called by the web UI's activity poller; failures degrade
/// to an empty list so manual presence keeps working.
#[tauri::command]
async fn get_running_games() -> Vec<RunningGame> {
    tauri::async_runtime::spawn_blocking(detect_running_games_blocking)
        .await
        .unwrap_or_default()
}

/// Whether Hush starts automatically with the operating system.
#[tauri::command]
fn get_autostart(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Enable or disable "start with the system".
#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let autolaunch = app.autolaunch();
    let result = if enabled {
        autolaunch.enable()
    } else {
        autolaunch.disable()
    };
    result.map_err(|e| e.to_string())
}

fn server_socket_addr(url: &str) -> Option<std::net::SocketAddr> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split('/').next()?;
    let authority = authority.rsplit('@').next()?;
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
            (host.to_string(), port.parse::<u16>().ok()?)
        }
        _ => (
            authority.to_string(),
            if scheme.eq_ignore_ascii_case("https") { 443 } else { 80 },
        ),
    };
    let host = host.trim_matches(|c| c == '[' || c == ']');
    (host, port)
        .to_socket_addrs()
        .ok()?
        .next()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Single instance FIRST: a second launch (e.g. clicking a hush://
        // link while Hush is open) forwards its deep link here and focuses
        // the existing window instead of opening a duplicate.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            match find_link_in_args(&argv) {
                Some(link) => handle_url(app, &link),
                None => focus_main_window(app),
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .manage(PendingLink(Mutex::new(None)))
        .manage(UpdateCache(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            get_pending_deep_link,
            probe_server,
            probe_http,
            check_for_update,
            download_update,
            launch_installer,
            install_update,
            install_update_now,
            download_and_install_update,
            open_installer_url,
            notify_message,
            get_running_games,
            get_autostart,
            set_autostart
        ])
        // Closing the window minimizes to the tray instead of quitting;
        // the tray Quit item (QUIT_REQUESTED) is the way out.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !QUIT_REQUESTED.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            #[cfg(desktop)]
            {
                // Register the hush:// scheme with the OS (Windows registry
                // / Linux .desktop / macOS plist via the installer).
                app.deep_link().register_all()?;
            }
            // Cold start: the OS launched us with the URL in argv.
            let args: Vec<String> = std::env::args().skip(1).collect();
            if let Some(link) = find_link_in_args(&args) {
                handle_url(app.handle(), &link);
            }
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    handle_url(&handle, url.as_str());
                }
            });

            // System tray: left-click (or the Open item) brings the window
            // back; Quit really exits. The window's close button hides to
            // the tray (see on_window_event) so calls keep running.
            #[cfg(desktop)]
            {
                let open_item =
                    MenuItem::with_id(app, "open", "Open Hush", true, None::<&str>)?;
                let quit_item =
                    MenuItem::with_id(app, "quit", "Quit Hush", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&open_item, &quit_item])?;
                let mut tray = TrayIconBuilder::with_id("main")
                    .tooltip("Hush")
                    .menu(&menu)
                    .on_menu_event(|app_handle, event| match event.id.as_ref() {
                        "quit" => {
                            QUIT_REQUESTED.store(true, Ordering::SeqCst);
                            app_handle.exit(0);
                        }
                        _ => focus_main_window(app_handle),
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            focus_main_window(tray.app_handle());
                        }
                    });
                if let Some(icon) = app.default_window_icon() {
                    tray = tray.icon(icon.clone());
                }
                tray.build(app)?;
            }

            // Startup update check: a few seconds after launch, look at
            // the latest GitHub release; when a newer build exists, cache
            // it and tell any loaded page (the web app shows a banner).
            {
                let update_handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(4));
                    if let Some(info) = fetch_latest_update() {
                        if let Some(cache) = update_handle.try_state::<UpdateCache>() {
                            if let Ok(mut guard) = cache.0.lock() {
                                *guard = Some(info.clone());
                            }
                        }
                        let _ = update_handle.emit("hush:update-available", info);
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Hush desktop app");
}

#[cfg(test)]
mod tests {
    use super::{
        humanize_process_name, is_newer_version, parse_deep_link, parse_tasklist_csv,
        parse_window_lines, resolve_running_games, select_update_asset,
    };

    #[test]
    fn parses_tasklist_and_window_dumps() {
        let csv = "\"VALORANT-Win64-Shipping.exe\",\"4212\",\"Console\",\"1\",\"900,000 K\"\r\n\
                   \"chrome.exe\",\"99\",\"Console\",\"1\",\"10 K\"\r\nINFO: No tasks are running.";
        assert_eq!(
            parse_tasklist_csv(csv),
            vec!["valorant-win64-shipping".to_string(), "chrome".to_string()]
        );
        let wins = parse_window_lines("javaw\tMinecraft 1.21\nnotepad\tUntitled - Notepad\n");
        assert_eq!(
            wins,
            vec![
                ("javaw".to_string(), "Minecraft 1.21".to_string()),
                ("notepad".to_string(), "Untitled - Notepad".to_string()),
            ]
        );
    }

    #[test]
    fn resolves_known_games_and_ignores_browsers() {
        let games = resolve_running_games(vec![
            ("chrome".into(), "Fortnite - YouTube".into()),
            ("cs2".into(), "Counter-Strike 2".into()),
            ("javaw".into(), "Minecraft 1.21".into()),
            ("hush".into(), "Hush".into()),
        ]);
        let names: Vec<&str> = games.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, vec!["Counter-Strike 2", "Minecraft"]);
        assert_eq!(games[0].platform, "steam");
    }

    #[test]
    fn falls_back_to_humanized_titled_apps() {
        let games = resolve_running_games(vec![
            ("someRandomGame".into(), "Some Random Game - Level 3".into()),
            ("discord".into(), "Discord".into()),
        ]);
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].name, "Some Random Game");
        assert_eq!(games[0].platform, "pc");
        assert_eq!(humanize_process_name("minecraft"), "Minecraft");
        assert_eq!(humanize_process_name("my_cool-game"), "My Cool Game");
    }

    #[test]
    fn parses_hush_room_and_server_links() {
        assert_eq!(parse_deep_link("hush://r/AB12CD"), Some("/r/AB12CD".into()));
        assert_eq!(
            parse_deep_link("hush://s/srv1?invite=CODE#key=abc"),
            Some("/s/srv1?invite=CODE#key=abc".into())
        );
    }

    #[test]
    fn parses_https_links_and_discards_the_host() {
        assert_eq!(
            parse_deep_link("https://evil.example/r/AB12?q=1"),
            Some("/r/AB12?q=1".into())
        );
        assert_eq!(
            parse_deep_link("hush://open?url=https%3A%2F%2Fh.example%2Fs%2Fx%3Finvite%3DC"),
            Some("/s/x?invite=C".into())
        );
    }

    #[test]
    fn compares_release_versions() {
        assert!(is_newer_version("15.5.0", "15.4.1"));
        assert!(is_newer_version("v16.0.0", "15.5.0"));
        assert!(!is_newer_version("15.5.0", "15.5.0"));
        assert!(!is_newer_version("15.4.9", "15.5.0"));
    }

    #[test]
    fn picks_the_installer_for_each_os() {
        let assets = serde_json::json!([
            {"name": "Hush_15.5.0_x64-setup.exe", "browser_download_url": "https://x/setup.exe"},
            {"name": "Hush_15.5.0_x64_en-US.msi", "browser_download_url": "https://x/app.msi"},
            {"name": "Hush_15.5.0_aarch64.dmg", "browser_download_url": "https://x/app.dmg"},
            {"name": "Hush_15.5.0_amd64.deb", "browser_download_url": "https://x/app.deb"},
            {"name": "Hush_15.5.0_amd64.AppImage", "browser_download_url": "https://x/app.AppImage"}
        ]);
        assert_eq!(
            select_update_asset(&assets, "windows").unwrap().1,
            "https://x/setup.exe"
        );
        assert_eq!(
            select_update_asset(&assets, "macos").unwrap().1,
            "https://x/app.dmg"
        );
        assert_eq!(
            select_update_asset(&assets, "linux").unwrap().1,
            "https://x/app.deb"
        );
    }

    #[test]
    #[ignore = "live network probe of the GitHub Releases API (manual diagnosis)"]
    fn probe_live_github_latest_release() {
        match ureq::get(super::RELEASES_API)
            .timeout(std::time::Duration::from_secs(10))
            .set("User-Agent", concat!("HushDesktop/", env!("CARGO_PKG_VERSION")))
            .set("Accept", "application/vnd.github+json")
            .call()
        {
            Ok(response) => {
                let status = response.status();
                let body = response.into_string().unwrap_or_default();
                println!("github api status={} body_head={}", status, &body[..body.len().min(300)]);
            }
            Err(error) => println!("github api error={}", error),
        }
        let info = super::fetch_latest_update();
        println!("fetch_latest_update -> {:?}", info);

        // Also exercise the real download path against the current release.
        let response = ureq::get(super::RELEASES_API)
            .set("User-Agent", "HushDesktop")
            .call()
            .expect("api call");
        let release: serde_json::Value =
            serde_json::from_str(&response.into_string().expect("body")).expect("json");
        if let Some((name, url)) = super::select_update_asset(release.get("assets").unwrap(), "windows") {
            println!("selected asset {} -> {}", name, url);
            match super::download_update_blocking(url, name) {
                Ok(path) => {
                    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                    println!("download_update ok path={} size={}", path, size);
                }
                Err(error) => println!("download_update FAILED: {}", error),
            }
        } else {
            println!("no windows asset selected");
        }
    }

    #[test]
    fn rejects_paths_outside_rooms_and_servers() {
        assert_eq!(parse_deep_link("hush://admin/panel"), None);
        assert_eq!(parse_deep_link("https://h.example/"), Some("/".into()));
        assert_eq!(parse_deep_link("hush://r/AB12/../../etc"), None);
        assert_eq!(parse_deep_link("just some text"), None);
    }
}
