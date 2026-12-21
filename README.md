# Jukebox

A desktop music player for local libraries and Jellyfin.

## Get started

Published installers are currently unsigned and lack notarization and automatic updates.

Add music folders in **Settings → Library** or drop them into Jukebox. Clearing the index leaves the music files on disk.

For Jellyfin, open **Settings → Jellyfin** and enter your full server URL and account credentials. Use **All sources** above **Listen** to switch libraries. **Folders** shows music on this computer.

Use HTTPS. Enable **Connection options → Allow HTTP** only on a trusted private network. HTTP exposes credentials and audio in transit. Jukebox stores the session token in the operating system's credential store and discards your password. **Disconnect** removes the saved session.

**Edit playlist** changes the original when Jellyfin grants permission. **Make a local copy** creates an independent playlist of playable entries. Both still stream the audio from Jellyfin.

Right-click a track or press **Shift+F10** on its title to queue it. The pencil in a track list header chooses columns. Drag a divider to resize or double-click to reset.

## Pair an iPhone

Sign in to the same Jellyfin account in both apps and connect both devices to the same private Tailscale network. Open **Settings → Playback devices**, then choose **Pair iPhone**. Pairing starts the private connection. On the phone, go to **Profile → Playback devices → Scan QR code**. The two-minute invitation is private. Pairing verifies the signed-in session through Jellyfin.

Use the devices button beside volume to change the output. A paired iPhone can see and control Jellyfin playback, including changing the queue. Keep both apps open when switching devices. Turn off **Allow connections** to go offline and keep your devices paired. Select **+** to pair another iPhone or **Unpair** to revoke access.

Select all Jellyfin libraries and open **Listen → All devices** to see up to 365 days of listening time. Choose a week, month, or year, then select a device to filter the chart. Use the arrow keys to explore days and **Escape** to return. Local files have a separate breakdown and stay on this computer.

Daily Jellyfin listening totals sync automatically. When pairing, choose **Include song history** on iPhone to combine rankings. This shares daily Jellyfin item IDs, play counts, and listening time among participating devices on the same account. To change your choice on iPhone, tap your profile → **Playback devices → Include song history**. Turning it off removes the phone’s shared song details on the next sync. Unpairing also removes its daily totals from this computer.

Earlier pairings keep their existing permissions. If you see **Share rankings** on the computer, both apps still need permission. You can unpair and pair again with both apps updated to manage song history from iPhone alone.

Each device streams from Jellyfin. Add local files to your Jellyfin library to play them across devices. The previous browser player and its offline downloads are no longer served.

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
