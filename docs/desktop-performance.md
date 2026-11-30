# Desktop performance checks

The compiled desktop suite uses synthetic IPC responses for an 8,000-item
Jellyfin library. The benchmark visits Albums, Artists, and Songs, then repeats
those three views. Metadata has a 160 ms fixture delay. The earlier separate
artwork URL invocation adds a 120 ms fixture delay to albums and songs.

| Six Jellyfin visits in Chromium            | Previous desktop | Refreshed desktop |
| ------------------------------------------ | ---------------: | ----------------: |
| Catalog and artwork URL invocations        |               10 |                 3 |
| Repeat visits showing a loading state      |           3 of 3 |            0 of 3 |
| Median repeat visit, click to visible rows |           286 ms |              3 ms |
| First Songs visit, click to visible rows   |           289 ms |            164 ms |
| Jellyfin IPC response bytes                |          119,768 |            61,920 |

These timings use the same fixture data on the previous and refreshed desktop.
The first visit to an uncached view still depends on the Jellyfin server and
connection. The byte counts cover JSON responses crossing the desktop IPC
boundary, including discovery.

- Desktop album covers reuse the authorization from a recent album page. In the
  Rust fixture the first cover request takes one upstream call instead of three,
  and a repeat takes zero. A session-scoped memory cache holds up to 192 covers
  and 24 MiB, with a two-minute lifetime and cover versions from Jellyfin. Items
  absent from a recent authorized page still use the scoped media checks.
- The desktop browser suite checks that local and Jellyfin album grids have the
  same scrollbar position and card spacing at desktop and narrower widths.
  It also checks artwork after a virtual row is removed and mounted again.
- Remote Listening uses two native reads on entry, zero on a return within
  15 seconds, and two when you select **Check status**. The two results can
  appear independently. Omitting peer details reduced one local Tailscale
  status sample from 8,626 to 3,404 bytes. The peer count affects this savings.
- Folders reads one root page on entry and requests each expanded branch in
  batches of up to 100. In the 8,000-track fixture, fewer than 50 tree rows
  render at once at 1280 × 800. Reopening a loaded branch reuses its rows.

Run the same compiled checks locally with:

```sh
npx playwright install chromium webkit
npm run build
npm run test.desktop
npm run check:rust
```

The tests assert request counts, stable loading states, keyboard navigation,
and viewport bounds. The suite prints fixture timings for comparison and avoids
using wall-clock latency as a CI pass condition.
