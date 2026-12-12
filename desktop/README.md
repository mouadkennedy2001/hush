# Hush desktop app

A feather-light desktop shell for Hush built with [Tauri v2](https://tauri.app) — **no Electron, no bundled Chromium**. The window uses the operating system's WebView (WebView2 on Windows, WebKitGTK on Linux, WKWebView on macOS), so the Windows executable is ~11 MB instead of Electron's 150 MB+.

The shell itself is tiny: a small start page checks that your Hush server is reachable, then navigates into the regular Hush web app inside the same window. All chat, voice, video, encryption and commands stay in the web app — nothing is reimplemented here.

## Deep links (`hush://`)

Clicking a Hush link opens the app directly on the right room or server:

| Link | Opens |
| --- | --- |
| `hush://r/CODE` | the room `/r/CODE` |
| `hush://s/ID?invite=CODE#key=...` | the server `/s/ID` with its invite and key |
| `https://your-host/r/CODE` | same room (host discarded) |

- Full `https://` room/server links work too — only the path is kept, so a crafted link can never steer the window to an arbitrary origin.
- If the app is already running, the link focuses the existing window and navigates it (single-instance).
- The scheme is registered with the OS at install time (Windows registry / Linux `.desktop` / macOS bundle). The web app also registers a PWA `protocol_handlers` entry as a progressive fallback, and invites a room card to "Open in desktop app".

## Which server?

By default the shell auto-connects to the **official Hush deployments** — <https://hush-u0w6.onrender.com> first, then <https://hush-five-chi.vercel.app>. Startup uses a real HTTP health probe (`probe_http` in Rust calls `GET /api/health`), so a rate-limited (429) or still-booting (503) host is detected and the shell automatically switches to the other official server; a local server on `http://localhost:3000` is tried last, and a custom address typed on the start page always wins (stored locally). The hosted web app mirrors the same pair and redirects room/server links to the twin host when its own health check fails.

To self-host instead, run the unchanged Hush Node.js server exactly as documented in the [root README](../README.md):

```powershell
npm.cmd install
npm.cmd start
```

## Build from source

Prerequisites: Node.js 20+, Rust (stable, via [rustup](https://rustup.rs)), and a C++ toolchain (Visual Studio 2022 "Desktop development with C++" on Windows; `build-essential` + WebKitGTK 4.1 dev packages on Linux). WebView2 ships with Windows 11; on Windows 10 the installer downloads Microsoft's bootstrapper.

```powershell
npm --prefix desktop install
npm --prefix desktop run dev     # live dev window
npm --prefix desktop run build   # release installers in src-tauri/target/release/bundle/
```

On Windows `build` produces `Hush_0.2.0_x64-setup.exe` (NSIS) and `Hush_0.2.0_x64_en-US.msi`; on Linux `.deb`/AppImage; on macOS `.dmg`. The bare executable (no installer) is at `src-tauri/target/release/hush-desktop.exe` (`.exe` suffix on Windows).

## CI builds

Every change under `desktop/` is built by the [`desktop` CI workflow](../.github/workflows/desktop-ci.yml) (Windows, Linux, macOS installers as run artifacts). Pushing a `v*` tag runs [`desktop-release`](../.github/workflows/desktop.yml), which attaches the installers to the GitHub Release — see [Releases](https://github.com/mouadkennedy2001/hush/releases).

## Icons

`npm --prefix desktop run icons` regenerates every icon (PNG sizes, Windows `.ico`, macOS `.icns`) from the Hush logo artwork with zero dependencies (`scripts/generate-icons.mjs`).

## Extending to Linux / Android

The same Rust shell and start page already target Linux; Windows, Linux and macOS installers come from one codebase. Android support is a later step: Tauri targets Android from the same `src-tauri` project (plus the mobile entry point already declared in `src/lib.rs`), and the web app is already a PWA — the remaining work is packaging/signing and platform testing, not new app code.

## Layout

```
desktop/
  package.json            npm scripts (dev/build/icons) + @tauri-apps/cli
  scripts/generate-icons.mjs
  src/                    start page (index.html, styles.css, main.js)
  src-tauri/
    Cargo.toml            Rust deps: tauri, deep-link, single-instance
    tauri.conf.json       window, bundle, hush:// scheme registration
    capabilities/         permissions (incl. remote server origins)
    icons/                generated app icons
    src/lib.rs            deep-link parsing + navigation, server probe, single-instance
    src/main.rs           thin binary entry point
```
