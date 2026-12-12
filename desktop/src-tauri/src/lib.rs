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

use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;

/// The most recent deep-link path waiting for the shell page to consume.
pub struct PendingLink(pub Mutex<Option<String>>);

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
        .set("User-Agent", "HushDesktop/0.2")
        .call()
    {
        Ok(response) => (200..300).contains(&response.status()),
        Err(ureq::Error::Status(code, _)) => (200..300).contains(&code),
        Err(_) => false,
    }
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
        .manage(PendingLink(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            get_pending_deep_link,
            probe_server,
            probe_http
        ])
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
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Hush desktop app");
}

#[cfg(test)]
mod tests {
    use super::parse_deep_link;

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
    fn rejects_paths_outside_rooms_and_servers() {
        assert_eq!(parse_deep_link("hush://admin/panel"), None);
        assert_eq!(parse_deep_link("https://h.example/"), Some("/".into()));
        assert_eq!(parse_deep_link("hush://r/AB12/../../etc"), None);
        assert_eq!(parse_deep_link("just some text"), None);
    }
}
