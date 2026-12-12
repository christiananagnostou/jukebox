# Jukebox

Jukebox is a compact desktop music player for local libraries and Jellyfin. It is built with Tauri v2, Qwik, TypeScript, and Rust.

## Features

- Recursive folder and drag-and-drop import for common audio formats
- Track, artist, album, and folder views
- Search, deterministic sorting, favorites, queueing, and keyboard shortcuts
- Persistent library catalog, album-art cache, and app settings
- Automatic folder watching and manual library rescans
- System tray playback behavior

## Requirements

- Node.js 22.12 or newer
- Rust 1.93 or newer
- Platform dependencies required by [Tauri v2](https://v2.tauri.app/start/prerequisites/)

## Platform status

Every PR runs unit tests, static checks, production builds and the full Chromium and WebKit suites. UI-only PRs defer native packaging and Rust checks to the master build. Native, dependency, configuration and workflow changes run those checks on Windows x64, macOS and Ubuntu before merge as well. Windows CI verifies both MSI and NSIS installers and scans the raw executable plus bundle files for build-machine paths. Compressed installer payloads are not recursively unpacked, so signed installer launch tests remain part of the release roadmap.

Published installers are not yet signed, notarized, or delivered through an automatic updater.

## Jellyfin music

Connect your Jellyfin server in **Settings → Library → Jellyfin** using its full
URL and your own account credentials. Open **All sources** above **Listen** in the
sidebar to browse all sources or select specific libraries. The same Songs,
Albums, Artists, and search controls work across the selected sources. Changing
sources leaves the current playback queue in place. Folders shows the directories
on the computer running Jukebox.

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
and enable **Remote listening**. That opt-in makes the account's music available
to devices that can reach the private player. Open **Sources** in the web app's
header to filter the library. Server tokens stay in the Rust backend and the web
app uses Jukebox's scoped music endpoints.

Jukebox browses music libraries your account can access. Jellyfin audio requires
a live connection. Jukebox playlists can contain both local and Jellyfin tracks,
and Jukebox keeps its own favorites and listening history.

**Playlists** lists and searches your Jukebox playlists alongside the audio
playlists shared with your Jellyfin account. Open a playlist to search its tracks
or play them in order. Jukebox also recognizes playlists that Jellyfin leaves
untyped when their tracks belong to your music libraries. **Edit playlist** lets
you rename a writable Jellyfin original, add the current Jellyfin track, or move
and remove entries. If the server supplies ambiguous entry IDs, Jukebox limits those actions to protect
other occurrences. **Make a local copy** creates an editable Jukebox playlist
from the playable tracks. The audio continues to stream from Jellyfin.

Choose **New smart playlist** to build a playlist from tracks on this device.
Edit the rules above **Matching tracks** to preview the result. **Save changes**
applies your edits to an existing smart playlist.

Right-click a track or press **Shift+F10** on its title to add it to the queue.
Use the pencil at the right of a track list header to choose columns. Drag a
divider to resize it or double-click to reset its width. Jukebox remembers your
layout across desktop track lists.
The arrows above the source picker take you back and forward through your library.

Desktop Songs playback starts from the selected source and follows its result
order when you navigate elsewhere. The private player queues a window of up to
500 loaded songs. Its paused restore keeps the queue order and seeks to the saved
position. Jellyfin details are checked against current mobile-sharing permissions
before they appear after a restart.

## Private mobile player

The desktop app serves the mobile player. Open its private URL on your phone
and add it to your Home Screen. You can save local tracks for offline listening.
The phone keeps its own queue and playback position.

Tests:

- `npm test`: core, controller, Qwik component, and service-worker tests.
- `npx playwright install chromium webkit`: install browser-test dependencies.
- `npm run test.mobile`: compiled Chromium/WebKit playback and offline tests
  against a synthetic, loopback-only library (never user music).
- `node scripts/mobile-preview.mjs`: preview the built mobile shell with that
  fixture at `http://127.0.0.1:45324`.

Background and lock-screen playback on iPhone require a physical device check.

## Development

```sh
git clone https://github.com/christiananagnostou/jukebox.git
cd jukebox
npm install
npm run tauri dev
```

Run `npm run verify` for the parallel frontend build, unit tests and repository checks (requires Python 3). Add a desktop test filename or filter to exercise that feature in both browser engines against the fresh build.

```sh
npm run verify -- mouse-history
npm run pre-push
```

`pre-push` also checks Rust formatting, tests and Clippy. Use the manual CI workflow for a full platform build on any branch.

Run `npm run test.desktop` after `npm run build` to exercise the compiled desktop
interface in Chromium and WebKit. The suite uses synthetic data to check request
counts, folder-tree navigation, row layout, and Remote Listening status.
The [desktop benchmark record](https://github.com/christiananagnostou/jukebox/blob/10fa432073ad6dff15e71e0330897217045bd1bd/docs/desktop-performance.md)
contains the measured timings and request counts. The [historical roadmap](https://github.com/christiananagnostou/jukebox/tree/10fa432073ad6dff15e71e0330897217045bd1bd/plans)
includes the native audio output trial, release signing, and other open proposals.

Run `npm run build.mobile` before using Cargo directly on a new checkout. The
desktop development and packaging commands build these assets automatically.

Build a desktop bundle with:

```sh
npm run tauri build
```

### Interface design

Jukebox uses a compact charcoal-and-blue workspace. Album art supplies the color and imagery. Keep headings plain, make keyboard focus and selection distinct, and put each desktop page's tools in its top bar. On a phone, the mini-player stays within reach while browsing and opens into one artwork-led Now Playing sheet. Reserve motion for interactions and respect reduced motion.

The implemented values live in the [desktop styles](src/global.css) and [mobile styles](src-tauri/src/remote_access/app.css). The original [design brief](https://github.com/christiananagnostou/jukebox/blob/10fa432073ad6dff15e71e0330897217045bd1bd/DESIGN.md) and [product constraints](https://github.com/christiananagnostou/jukebox/blob/10fa432073ad6dff15e71e0330897217045bd1bd/PRODUCT.md) preserve the rationale behind the layout, color, motion, and source boundaries.

An [offline copy of both briefs](audits/2026-12-guidance/design-briefs.zip) ships with the source. The [acceptance ledger](audits/2026-12-guidance/acceptance.csv) records which historical requirements have executable coverage and which still need design or device work.

## Local data

Jukebox stores its SQLite catalog, settings, and cached album art in the platform-specific application data directory. Use Settings to change window behavior, manage music folders, rescan the library, or clear the index without deleting music files.

In **Folders**, a sole library root opens automatically, following single-folder
branches until there are tracks or several choices. Jukebox remembers folders you
collapse. Click a folder to expand it in place. Focus the tree to move with the
arrow keys, or use `h`, `j`, `k`, and `l`. Press Enter to play the selection. The
shared search field filters folders while you stay on the page.

## License

Jukebox is licensed under the [GNU General Public License v3.0](LICENSE).

The sidebar uses the unmodified [Jellyfin icon from Jellyfin UX](https://github.com/jellyfin/jellyfin-ux/blob/69a2b7b1237732a134dd501ff55b9404cf2d1601/logos/SVG/jellyfin-icon--color-on-dark.svg),
licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
