# Jukebox

A desktop music player for local libraries and Jellyfin.

## Get started

Published installers are currently unsigned and lack notarization and automatic updates.

Add music folders in **Settings → Library** or drop them into Jukebox. Clearing the index leaves the music files on disk.

For Jellyfin, open **Settings → Library → Jellyfin** and enter your full server URL and account credentials. Use **All sources** above **Listen** to switch libraries. **Folders** shows music on this computer.

Use HTTPS. Enable **Connection options → Allow HTTP** only on a trusted private network. HTTP exposes credentials and audio in transit. Jukebox stores the session token in the operating system's credential store and discards your password. **Disconnect** removes the saved session.

**Edit playlist** changes the original when Jellyfin grants permission. **Make a local copy** creates an independent playlist of playable entries. Both still stream the audio from Jellyfin.

Right-click a track or press **Shift+F10** on its title to queue it. The pencil in a track list header chooses columns. Drag a divider to resize or double-click to reset.

## Listen on a phone

Connect both devices to the same Tailscale network. In Jukebox, choose **Remote listening → Start**, then scan the QR code on your phone. Keep Jukebox running while you listen. On iPhone, use **Share → Add to Home Screen** in Safari.

Keep the URL private. To include Jellyfin, select **Listen on mobile** before signing in. Anyone who can reach the private player can then listen to that account's music. Only local tracks can be saved for offline listening.

Background and lock-screen playback on iPhone still need verification on a physical device.

## Build from source

Install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), [Node.js](package.json), [Rust](src-tauri/Cargo.toml) and Python 3 for the checks.

```sh
git clone https://github.com/christiananagnostou/jukebox.git
cd jukebox
npm ci
npm run tauri dev
```

Run `npm run tauri build` to package the app. See the [project scripts](package.json) and [CI workflow](.github/workflows/ci.yml) for validation.

[Original design and product briefs](audits/2026-12-guidance/design-briefs.zip) · [Acceptance record](audits/2026-12-guidance/acceptance.csv)

## License

Jukebox is licensed under the [GNU General Public License v3.0](LICENSE).

The unmodified [Jellyfin icon from Jellyfin UX](https://github.com/jellyfin/jellyfin-ux/blob/69a2b7b1237732a134dd501ff55b9404cf2d1601/logos/SVG/jellyfin-icon--color-on-dark.svg) is licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
