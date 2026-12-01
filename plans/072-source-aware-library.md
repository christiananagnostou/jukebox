# Plan 072 — One music library across sources

**Status** In progress · **Priority** P1 · **Effort** L · **Risk** Medium to high for persistence and authorization

**Baseline** `master` at `6a72656`, 2026-11-30. This follows the playback, refresh, and Jellyfin startup work described in [plan 071](071-state-invariant-audit.md).

## The experience

Put a visible **Sources** picker under the Jukebox name in the top-left sidebar. Its summary can read **All sources**, **On this device**, a library name, or **2 sources**. Default to All sources and remember an explicit selection on this device. All sources follows enabled libraries as they are added. Multiple selection uses labelled checkboxes, with keyboard focus, Escape to close, and focus restored to the trigger. Use the existing Jellyfin icon and a matching local-library icon. Reserve inline source marks for decisions such as picking between editions, identifying an unavailable queue entry, or managing a connection. [Sidebar](../src/components/nav.tsx), [navigation icons](../src/components/svg/NavigationIcon.tsx), [Jellyfin branding](https://jellyfin.org/docs/general/contributing/branding/)

Use the same Songs, Albums, and Artists pages for each scope. Keep the page and typed search when switching sources. Use the existing bottom search field and keep `/` on the current page. A term follows you between Songs, Albums, and Artists, with results appropriate to each page. Album and artist links, including links from Now Playing, open the exact collection even if the picker currently filters that source out. Searching inside a collection is independent, and Back restores the previous scope, search, scroll anchor, and focus. [Search scope](../src/services/library-search.ts), [collection links](../src/services/library-destination.ts)

The picker controls discovery. Play a local song, queue a Jellyfin album next, then browse only On this device. The queue keeps both and plays them in the order you chose. An unreachable server makes its queue entries retryable and leaves the local tracks playable. An edition from each source is an explicit choice, even when the album and artist names match.

| Surface        | Behavior                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Browse, search | One set of screens, with lightweight source sections for mixed results. Each source can load, retry, and page independently.            |
| Player, queue  | One player and saved queue per device. Track actions, play order, artwork, and exact links work the same wherever the song came from.   |
| Playlists      | Jukebox playlists can contain all sources. Show a mixed list when any entry matches the scope and open it in its full saved order.      |
| Folders        | Browse and manage the local directory tree. When only Jellyfin is selected, explain what Folders shows and link to Albums.              |
| Files, offline | Import, reveal in Finder or Explorer, and file actions follow local capabilities. Jellyfin uses live streaming, including on the PWA.   |
| Server data    | Sign-in, library permissions, and any Jellyfin-owned lists belong to the server. Show ownership when it affects what the user can edit. |

The source picker can replace the sidebar's local-only track count as the secondary line under Jukebox. Use the current compact toolbar, blue focus styles, and shared scroll container. Keep the Jukebox mark as the app's identity and give the picker its own consistent icon and accessible label. [Design](../DESIGN.md), [sidebar header](../src/components/nav.tsx)

## What the API and code support today

- Jukebox already sends local and Jellyfin tracks through one desktop playback controller. Native restore checks every saved ID against local SQLite, then checkpoints the pruned queue. The renderer separately resolves metadata through the local client. Those two paths can lose remote entries on restart. [Player](../src/hooks/useAudioPlayer.tsx), [native persistence](../src-tauri/src/playback/persistence.rs)
- Jellyfin IDs have the form `jf_<namespace>_<library>_<item>`. Credential restore keeps that namespace. A fresh sign-in generates another, including on the same server. The authenticated Jellyfin response can supply a server ID and user ID. Use that evidence with library access to identify the same source across reconnects. The authorized viewing and media requests still belong to the current session. [Jukebox Jellyfin adapter](../src-tauri/src/jellyfin.rs), [Jellyfin authentication schema](https://github.com/jellyfin/jellyfin-sdk-typescript/blob/master/src/generated-client/models/authentication-result.ts)
- Jellyfin exposes user-visible library roots and paged music queries with search and sorting. Jukebox scopes those queries to authorized music roots. For example, the local Albums query sorts by artist then album with stable ties, while Jellyfin requests its `SortName` over offsets. The providers also differ in how they match a query. Start by preserving source order and showing where results came from. [Local aggregates](../src-tauri/src/library/aggregates.rs), [Jellyfin cache](../src/jellyfin/browse.ts), [Jellyfin user views](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/UserViewsController.cs), [Jellyfin item queries](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/ItemsController.cs)
- A total count is insufficient as a Jellyfin snapshot identifier. If page one was `[A, B]` and `[A, B, C, D]` becomes `[C, A, B, D]`, a new offset page returns `[B, D]` with the same total. Joining them duplicates B and misses C. Deduplication helps with B. Only a new read or a consistent snapshot can recover C. A global rank or exact global A–Z order needs compatible sorting and stable pages, or a measured case for a source-scoped metadata index. [Jellyfin page cache](../src/jellyfin/browse.ts)
- Jellyfin has playlist endpoints. Entries are paged in playlist order with occurrence IDs and can include content outside Jukebox's authorized music scope. Listing and editing have different access checks. Current Jukebox playlist, history, and built-in collection queries resolve through the local catalog. Validate remote playlist visibility and entry eligibility before adding read-only server lists, with explicit copy into Jukebox for editing. [Jukebox playlists](../src-tauri/src/library/playlists.rs), [history](../src-tauri/src/playback/history.rs), [Jellyfin playlist controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/PlaylistsController.cs)
- The private PWA switches sources one at a time. It resets browse state on each switch, passes display text for Now Playing destinations, and uses the 500-entry queue limit for the Songs catalog. It also passes a hexadecimal Jellyfin namespace to a checkpoint format that accepts decimal catalog revisions. These issues need their own migration and regression coverage. [Mobile catalog](../src/mobile/library.ts), [Now Playing links](../src/mobile/components/player.tsx), [checkpoint validators](../src-tauri/src/remote_access/player-core.js)

The Jellyfin survey used upstream API sources and Jukebox's current integration. Validate supported server versions, non-admin access, shared-playlist permissions, and reconnect behavior with synthetic server fixtures before rolling those features out.

## Verified playback foundation

- The original restore test changed a saved Jellyfin selection to the next local track. The fixed repository kept the current selection, position, context, and queue across 32 mixed cases with two save-and-reload cycles each. Restore remained paused with no network dependency.
- The loopback Jellyfin suite verifies stable identity for the same authenticated server and account, a fresh authorization generation after each sign-in, and independent handling of expired credentials and denied access. An old credential upgrades with one authenticated identity lookup. Resolving four requested occurrences from one library made two upstream calls, one for authorized roots and one for track metadata.
- In 24 renderer traces, a newly chosen local track started before an earlier remote lookup was released. The queue retained the same occurrence order and stale results did not reset the playback position. A 1,000-entry remote queue retained every entry and requested just 32 distinct track records at startup.
- The desktop suite passed all 24 Chromium and WebKit cases. Both engines showed the local Albums grid before the deliberately blocked remote lookup resolved, preserved duplicate queue rows, and played fixture audio through the normal desktop controls. The local gate passed 327 frontend tests, 217 Rust unit tests, three native decoder tests, and Clippy.
- Account keys include the configured endpoint, authenticated server ID, and user ID. Changing the endpoint requires confirming the original source. Legacy references can still use their exact saved namespace. Migration 0016 retains verified legacy aliases across a fresh sign-in. The shared browse work will also replace the visible-page playback seed with an explicit result context.

## Verified Albums pilot

- The native alias test upgraded an old credential and reopened that connection through a fresh credential-store instance. The original server and account could still read the saved track. Two other server or account bindings were rejected before the app queried their libraries.
- All 26 desktop browser cases passed across Chromium and WebKit. Each engine rendered local albums during a held Jellyfin request using one local album read. A source change during fixture audio playback left the same track playing. The custom scope persisted after reload and the bottom search issued the same term to both catalogs.
- The in-app synthetic preview measured one row of five covers per source at 1280 × 720. The Jellyfin section began at 366 px. Escape closed the picker without changing the selection, and keyboard selection retained the same page.
- Shared route links preserve exact local and Jellyfin collection identity.

## Verified shared desktop browse

- Albums, Songs, and Artists use one committed search and show bounded sections when several sources are selected. Songs and Artists initially render at most six results per source. The local-only Artists view keeps its keyboard-driven three-pane layout. Folders preserves local expansion preferences and explains where to browse when the scope contains only Jellyfin.
- Both fixture browsers rendered local Albums using one album query and zero song queries before a held Jellyfin read settled. A newer search reached both sources before the older Jellyfin response was released. The 8,000-song fixture used fewer than 60 rendered song rows, including when navigating to track 541. Back restored the scope, scroll, focus, and search. Scope changes left the active track playing.
- Source refresh retains confirmed rows until replacement. Tests exercise six refresh and search interleavings, independent cache invalidation, offset overlap at an unchanged total, and expiry while an exact Jellyfin collection is open. The legacy Jellyfin URLs still resolve.
- The desktop suite passed 32 Chromium and WebKit cases. Computer Use confirmed matching column positions at 1280 × 720 and focus restoration after returning from an exact artist. The 100,000-track native reference reported 0.61 ms p95 for the first Songs page, 0.84 ms for search, and 80.15 ms for the first Albums page. These are local fixture results.
- Mixed Jukebox-owned collections and iPhone source parity remain open.

## Verified Songs playback continuation

- A local or Jellyfin Songs selection starts from its loaded track window. The player captures the exact result query and follows it after you switch pages, change search, or change scope. It prefetches when eight tracks remain in the active window and requests at most 100 rows at a time, including one anchor.
- Native extension checks the activation epoch and prior length before committing. Previously committed tracks retain their order and manual queue entries retain priority. The existing 10,000-track cap applies. An anchor mismatch, changed local catalog revision, changed total, duplicate ID, or changed Jellyfin authorization stops the extension with a recovery message.
- Chromium and WebKit crossed from track 100 to track 101 after leaving Songs and changing search. Each run used one continuation read. Generated tests exercised held delivery with newer play, pause, and expiry, plus queue and shuffle invariants. The saved queue and confirmed track IDs retain their existing format across restarts. Future reads for an unfinished browse selection currently belong to the live desktop session.

## Delivery sequence

Start approved implementation from current `master` as small stacked PRs. At each phase compare the entry points below against `git diff --stat 6a72656..HEAD -- src src-tauri tests` and reconcile changes against live behavior. Keep legacy local data and deep links readable as each phase lands.

### 1. Give tracks durable source identity

**Entry points** `src-tauri/src/jellyfin.rs`, `src-tauri/src/playback/{state,persistence}.rs`, `src/hooks/useAudioPlayer.tsx`, and `src/services/{library-client,library-destination}.ts`.

1. Define a typed reference of source ID, item kind, and provider item key. Start with one local catalog and one source per enabled Jellyfin music library under the connected account. Use a stable opaque Jukebox key backed by a verified server, account, and library binding. Keep the per-connection generation separate for authorization, cancellation, and memory caches. Treat stable references as identifiers and recheck access before reading or streaming them.
2. Add a versioned reader for prior local IDs, queue occurrences, and exact detail links. Accept a legacy Jellyfin ID only when its namespace can be mapped to a verified binding. Keep other legacy entries recoverable with clear status. Hide previously cached remote metadata when its account or library loses authorization. If server identity is uncertain or the user signs in to a different account, request reconnection to the original source and leave its entries unresolved.
3. Restore the native snapshot paused. Preserve queue order, duplicate occurrences, selected entry, and position. Resolve local metadata independently, fetch authorized remote metadata in bounded batches as needed, and keep Retry, Reconnect, and Skip available for remote failures. Distinguish expired credentials, denied access, missing items, and offline servers. Use existing intent guards so late resolution cannot replace a newer selection. [Existing restore paths](../src-tauri/src/playback/persistence.rs), [renderer initialization](../src/hooks/useAudioPlayer.tsx), [Jellyfin error handling](../src-tauri/src/jellyfin.rs)
4. Use the same track and occurrence identities for play, Play next, queue restore, and metadata links. Album and playlist play uses their bounded authored order. Play from a browse or search row follows the order of the source section you selected, independent of the rendered viewport. Later network results cannot alter that context. Start the selected song without waiting for every page. Preserve the existing playback bounds and disclose truncation if a context reaches them. [Desktop queue bounds](../src-tauri/src/playback/state.rs), [Jellyfin play actions](../src/jellyfin/JellyfinWorkspace.tsx)

**Gate** `npm test` and `npm run check:rust` pass. Extend the generated playback and persistence tests to cover same-ID tracks from different sources, duplicate occurrences, a delayed final selection, account changes, and paused restore with the server unavailable. Verify local playback works while remote credential restore is pending. Assert that saving after a failed remote lookup preserves the remote occurrence and its position.

### 2. Move browsing onto the shared screens

**Entry points** `src/components/nav.tsx`, `src/services/app-commands.ts`, `src/routes/{albums,artists,songs}/`, `src/components/library/AlbumGrid.tsx`, `src/jellyfin/JellyfinWorkspace.tsx`, and `src/services/library-destination.ts`.

1. Model scope as All or a remembered set of source IDs. A missing selection remains visible with an action to reconnect or choose another source. Resolve All against the enabled, authorized sources. A scope change issues a browse action and leaves the playback state untouched.
2. Pilot Albums and exact album detail with a single selected source. Reuse the shared grid, library paging, collection actions, metadata links, and toolbar. Migrate Artists and Songs with the same pattern. Keep source-specific transport in adapters that return the shared browse and detail types.
3. Keep old Jellyfin links working through a compatibility route. Move Jellyfin connection and refresh controls into Library settings and the source picker as appropriate. Retire the parallel Jellyfin sidebar destination after the shared screens handle its routes and actions. In Folders preserve automatic expansion of single branches and user-controlled collapse. Evaluate a read-only Jellyfin branch later if a non-admin account can navigate useful catalog folders within an authorized music root. [Folder controller](../src/services/folder-tree.ts)

**Gate** `npm run build.types`, `npm test`, and `npm run test.desktop` pass. Browser fixtures cover the same album and artist actions and exact links in both sources, legacy routes, scope persistence, and a source switch while playing. Check the picker and `/` with keyboard and using the desktop app before removing the old sidebar entry.

### 3. Search and browse multiple sources together

**Entry points** `src/services/library-search.ts`, `src/hooks/useLibrarySearch.ts`, `src/components/footer.tsx`, `src/services/library-client.ts`, and `src/jellyfin/browse.ts`.

1. Keep one committed browse term. Send the same term to each selected source concurrently through a small shared contract for list, detail, and continuation. Represent each source's result as ready, loading, empty, unavailable, or needing sign-in. Show ready rows immediately. Surface pending and unavailable states alongside that source with the appropriate recovery action. Show a page-wide empty state when every selected source has confirmed it has no results.
2. In All sources, use one scroll surface with bounded source sections and independent continuations. Give every successful source an initial window and a way to see more without scrolling through the entire local library. Reuse the single-source grid and rows. Keep the exact source key as part of every row, focus anchor, destination, and play context. Retain separate releases and creators when identity is ambiguous. A future source can implement the same list/detail contract and join search without adding another search box.
3. Key the bounded cache by source identity, authorization generation, entity, normalized query, sort, and continuation. Reuse in-flight requests and prefetch exact details where the current desktop cache already does. Preserve useful rows during a same-scope refresh. On query or scope change, cancel previous reads where possible and reject results whose browse generation or authorization generation changed. Invalidate the affected source when it refreshes or loses authorization. Deduplicate mutable offset pages by exact item key and refresh on detected drift.
4. Keep the existing local index authoritative. Record time to usable local results, time to first result from each source, requests per viewport, and cached revisit latency using the same fixtures. Evaluate a new cache dependency or stronger cross-source ordering separately if the adapter tests expose a clear need.

**Gate** `npm test`, `npm run test.desktop -- tests/desktop/loading.spec.ts`, and the release `reference_100k_library_performance` test pass. Generate source, query, paging, and response-order traces. Assert that late results never cross scopes, a blocked source cannot delay local rows, and overlap in mutable pages cannot produce duplicate visible rows. Preserve warm detail behavior and test Back during a pending request. Run `npm run build.mobile` before `cargo test --release --locked --manifest-path src-tauri/Cargo.toml reference_100k_library_performance -- --ignored --nocapture`.

### 4. Extend Jukebox-owned collections

**Entry points** `src-tauri/migrations/0011_playlists.sql`, `src-tauri/src/library/{playlists,collections,smart_playlists,m3u}.rs`, `src-tauri/src/playback/history.rs`, and `src/routes/playlists/index.tsx`.

1. Migrate manual playlist entries to source-aware references while retaining occurrence IDs, metadata snapshots, and ordering. Reuse the current editor for mixed lists. In a filtered view show a mixed list when it has a matching entry. Keep newly created empty Jukebox lists reachable. Within each list expose its full authored contents, including unavailable entries, with source ownership visible where it matters. Search playlist names and search within a list as separate actions.
2. Preserve current local smart rules and mark their scope accurately. Build mixed Jukebox favorites and history on the same durable identity once their rules can distinguish unknown from unplayed or unrated. Keep Jellyfin account favorites, play reporting, and server edits as separately approved capabilities.
3. Validate ordered read-only playback of visible Jellyfin playlists using server permissions and audio membership under authorized roots. Check duplicate occurrences and mixed media. Present supported provider lists under the same Playlists page, labelled **Jellyfin** with an explicit **Copy to Jukebox** action. If compatibility or authorization cannot be shown, ship the owned lists first.
4. Keep M3U focused on eligible local paths. Show how many entries would be omitted before export. Keep credentials and private stream links out of playlist files. [Existing M3U export](../src-tauri/src/library/m3u.rs)

**Gate** `npm test`, `npm run check:rust`, and `npm run test.desktop` pass. Generate add, move, remove, restart, and reconnect traces that distinguish duplicate occurrences. Test unavailable entries, denied provider lists, export with omitted entries, and local smart playlist parity against migrated fixtures. Verify that a forbidden playlist leaves the user's active Jellyfin session intact.

### 5. Bring the same controls to the private PWA

**Entry points** `src/mobile/{library,model,player,runtime}.ts`, `src/mobile/components/{library,player}.tsx`, `src-tauri/src/remote_access.rs`, and `src-tauri/src/remote_access/player-core.js`.

1. Use the same scope in the existing mobile header and preserve exact destinations in Now Playing. Label the local catalog **On your computer** so its source is clear on an iPhone. Expose only libraries authorized for private listening. The desktop continues to own provider credentials and streaming authorization. Use the current HTTP adapters for authenticated reads and bounded in-memory metadata reuse.
2. Version mobile checkpoints and validate each track against its own source. Keep queue persistence on the device and available local clips usable when remote access drops. Preserve only the minimum remote reference data across sessions. Reauthorize before showing remote details and keep Jellyfin media outside the offline cache.
3. Separate the catalog window from the queue cap. Allow browsing beyond track 500 using bounded virtual paging. Play from the selected identity and its intended context, with an exact album or artist link tied to the active track's source even after switching browse scope. [Mobile catalog and queue cap](../src/mobile/library.ts), [remote playback](../src/mobile/player.ts)

**Gate** `npm test` and `npm run test.mobile` pass in Chromium and WebKit. Generate mixed-source checkpoints for both current and legacy formats. Cover hexadecimal namespaces, a 501+ track library, revoked mobile sharing, and source switching while a remote track is active. Check search, exact links, offline recovery, and picker focus in an installed iPhone PWA with a synthetic or explicitly enabled library.

## Rollout decisions

Prioritize durable mixed playback and the Albums pilot before broad UI adoption. Proceed on shared adapters and existing query caches. A full remote catalog mirror, global relevance ranking, merged editions, remote filesystem actions, or provider writes each needs its own evidence and approval. If server or account lineage cannot be verified, keep the reference unresolved. If a remote capability is denied or unsupported, show the applicable recovery path and continue to serve the authorized sources.

Finish each PR with `npm run fmt.check`, `npm run lint`, `npm run build`, and `npm run check:public-source` alongside its phase gate. Update the plan index after the desktop and iPhone flows pass. Update the user-facing product documentation after the shared paths replace the current Jellyfin browser.
