# Jukebox

Jukebox is a compact desktop music player for local libraries. It is built with Tauri v2, Qwik, TypeScript, and Rust.

## Features

- Recursive folder and drag-and-drop import for common audio formats
- Track, artist, album, and folder views
- Search, deterministic sorting, favorites, queueing, and keyboard shortcuts
- Persistent library catalog, album-art cache, and app settings
- Missing-file cleanup and manual library rescans
- System tray playback behavior

## Requirements

- Node.js 22.12 or newer
- Rust 1.93 or newer
- Platform dependencies required by [Tauri v2](https://v2.tauri.app/start/prerequisites/)

## Platform status

Required CI builds and checks Jukebox on Windows x64, macOS, and Ubuntu. Windows CI produces at least one MSI or NSIS installer and scans the raw executable plus bundle files for build-machine paths. Compressed installer payloads are not recursively unpacked, so signed installer launch tests remain part of the release roadmap.

Published installers are not yet signed, notarized, or delivered through an automatic updater.

## Jellyfin music

Connect your own Jellyfin server in **Settings → Library → Jellyfin**. Enter its
full URL and your own account credentials, then sign in. Jukebox opens a separate
Jellyfin browser with albums, artists, songs, search, and queue controls. Local
music folders and the local catalog remain independent.

Connections use HTTPS by default. **Connection options → Allow HTTP** supports
an explicitly trusted private network; HTTP sends credentials and audio without
encryption. Your password is never saved. The session token and connection details
are saved in the OS credential store (macOS Keychain, Windows Credential Manager,
or Linux Secret Service), not in the catalog or browser. Sign-in is restored after
restarting Jukebox. A locked or unavailable credential store reports an error;
there is no plaintext fallback. Temporary server outages retain the sign-in.
Disconnect removes the saved session and stops active streams. A revoked or
expired server token requires signing in again.

To listen through the private PWA, select **Listen on mobile** before signing in
and enable Jukebox's Remote listening feature. Choose **Jellyfin music** in the
mobile music-source selector. That opt-in makes this account's music available
to devices that can reach the private player. Server tokens remain in the Rust
backend; browsers use Jukebox's scoped music endpoints.

Only account-authorized libraries marked as music are browsed. Queries and
streams are restricted to audio, music albums, and music artists inside those
libraries. The library-discovery envelope is reduced to collection types and
IDs; names and items are requested only for music roots. Jellyfin responses and
audio bypass the offline cache. Downloads, server favorites, and server playlist
editing are not supported yet. Desktop browsing uses infinite virtual scrolling,
fetching 100-item pages around the visible window. Recent pages and exact
collection details are reused from a bounded memory cache for up to five minutes.
Jukebox preloads the current track's album and primary artist so their links open
quickly. **Refresh music** clears the cache and reloads the current view. Changing
the Jellyfin sign-in clears the cache.
Desktop playback uses the selected song's loaded 100-item window; mobile playback
uses the loaded songs.
Album play buttons and songs selected within an album queue the complete album
in disc/track order, independently of the current browsing window.

## Private mobile player

The mobile PWA uses Qwik components with typed, framework-independent HTTP and
audio controllers in `src/mobile/`. The desktop and mobile layouts remain
separate. The queue/session engine and offline cache helpers are shared across
the mobile UI and service worker; navigation never remounts the audio element.

`npm run build.mobile` statically renders the shell and writes `.mobile-dist/`.
The Rust build embeds an allowlisted asset table, so no Node server is required
at runtime. Run this command before direct `cargo build` or `cargo test`; the
normal frontend, development startup, and packaging builds include it automatically. The service
worker precaches all Qwik runtime chunks and retains one previous shell for
already-open tabs. Executable bootstrap scripts remain external under the
existing strict CSP.

Tests:

- `npm test`: core, controller, Qwik component, and service-worker tests.
- `npx playwright install chromium webkit`: install browser-test dependencies.
- `npm run test.mobile`: compiled Chromium/WebKit playback and offline tests
  against a synthetic, loopback-only library (never user music).
- `node scripts/mobile-preview.mjs`: preview the built mobile shell with that
  fixture at `http://127.0.0.1:45324`.

Saved sessions and explicitly downloaded audio retain their existing storage
formats. Physical iPhone background/lock-screen behavior still requires device
QA in addition to automated WebKit checks.

## Development

```sh
git clone https://github.com/christiananagnostou/jukebox.git
cd jukebox
npm install
npm run tauri dev
```

Useful checks:

```sh
npm run pre-push
```

Run `npm run test.desktop` after `npm run build` to exercise the compiled desktop
interface in Chromium and WebKit. The suite uses synthetic data to check request
counts, folder-tree navigation, row layout, and Remote Listening status.
See [desktop performance checks](docs/desktop-performance.md) for the measured
changes and how to repeat the checks.

Build a desktop bundle with:

```sh
npm run tauri build
```

## Local data

Jukebox stores its SQLite catalog, settings, and cached album art in the platform-specific application data directory. The Settings page controls close-on-X behavior and the default music folder, and provides scan and cleanup actions.

In **Folders**, a sole library root opens automatically, following single-folder
branches until there are tracks or several choices. Jukebox remembers folders you
collapse. Click a folder to expand it in place. Focus the tree to move with the
arrow keys, or use `h`, `j`, `k`, and `l`. Press Enter to play the selection. The
shared search field filters folders while you stay on the page.

## License

Jukebox is licensed under the [GNU General Public License v3.0](LICENSE).

The sidebar uses the unmodified [Jellyfin icon from Jellyfin UX](https://github.com/jellyfin/jellyfin-ux/blob/69a2b7b1237732a134dd501ff55b9404cf2d1601/logos/SVG/jellyfin-icon--color-on-dark.svg),
licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
