# Jukebox interface map

This audit compares the shipping application at `e39ab6c` with the refactor that introduced this report. It counts what callers supply and checks the behavior that each removed input used to control.

## Where the data goes

| User action                                      | Owner of the request                                                                                                                                                                                                                           | Data or state owner                                                                                                                                                                                                              |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browse or search Songs, Albums, Artists          | The [grouped catalog hook](../../src/hooks/useGroupedCatalog.ts) owns the active query and pager. The three views share its status and revision.                                                                                               | [Grouped catalog](../../src-tauri/src/library/catalog_groups.rs) selects source copies, counts groups and loads the visible window from SQLite.                                                                                  |
| Follow a saved local artist link                 | [Focused collection](../../src/components/library/FocusedCollectionView.tsx) selects albums or tracks. [Local artist albums](../../src/components/library/LocalArtistAlbums.tsx) asks for one artist's album windows.                          | The existing [aggregate pager](../../src/services/library-client.ts) owns page generations, retries and eviction. The native album query handles compilation credits.                                                            |
| Open a Jellyfin collection or play an album copy | [Workspace](../../src/jellyfin/JellyfinWorkspace.tsx) supplies the qualified collection ID. [Browse cache](../../src/jellyfin/browse.ts) shares the account's prefetched window with the [album reader](../../src/jellyfin/playback.ts).       | [Native Jellyfin](../../src-tauri/src/jellyfin.rs) owns the session and the [indexed read](../../src-tauri/src/jellyfin_catalog_sync.rs). Legacy session-bound IDs retain their original lookup semantics.                       |
| Play a row or restore a queue                    | [Playback controller](../../src/hooks/useAudioPlayer.tsx) coordinates intent, transport and the [native bridge](../../src/services/playback-client.ts). [Playback metadata](../../src/services/playback-metadata.ts) resolves missing records. | [Native playback](../../src-tauri/src/playback) owns queue order, revisions and persistence. Source-specific copy selection belongs to the grouped catalog.                                                                      |
| Open or edit a playlist                          | [Playlists route](../../src/routes/playlists/index.tsx) selects the collection. [Jellyfin playlist view](../../src/components/playlists/JellyfinPlaylistView.tsx) owns remote edit and paging operations.                                      | Playlist entries retain their own positions, including repeated songs. The [track table](../../src/components/library/SongTable.tsx) and [row](../../src/components/library/SongRow.tsx) provide the shared interaction surface. |
| Browse and play on the phone                     | The [mobile catalog](../../src/mobile/catalog.ts) and [player](../../src/mobile/player.ts) manage phone reads and playback.                                                                                                                    | The [remote-access service](../../src-tauri/src/remote_access) serves the private PWA and its library endpoints.                                                                                                                 |

The inventory also covers non-UI modules, including import, settings, artwork, remote access, service workers, and build tooling. `modules.csv` lists each application area, its counts, and its incoming and outgoing source modules. `edges.csv` identifies the files behind those relationships.

## Structural results

| Application metric                                    | Before | After | Reduction |
| ----------------------------------------------------- | -----: | ----: | --------: |
| Named functions with six or more inputs               |      5 |     2 |     60.0% |
| Declared positional inputs across all named functions |  2,450 | 2,418 |      1.3% |
| Components declaring eight or more props              |      9 |     4 |     55.6% |
| Declared component props                              |    233 |   210 |      9.9% |
| Explicit props at component call sites                |    666 |   631 |      5.3% |
| Resolved app-originating internal import statements   |    657 |   634 |      3.5% |

| Shared interface            |      Before → after | What the caller no longer owns                                                                                                                                                                |
| --------------------------- | ------------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Playback controller         |    8 → 5 parameters | Local and Jellyfin lookup belong to the metadata cache. The production call still supplies four collaborators. Three optional overrides are named in the fifth argument.                      |
| Jellyfin album reader       |    7 → 4 parameters | An album's ID determines both its library and item. Account-bound IDs also determine their source. The caller supplies the album, reader, cancellation predicate and optional selected track. |
| Native live Jellyfin browse |    6 → 5 parameters | One filter represents artist inclusion or exclusion. Its type prevents supplying both.                                                                                                        |
| Grouped catalog feedback    |         8 → 3 props | Songs, albums and artists pass the pager state, query and retry action. Across three call sites this removed 15 of 24 prop bindings.                                                          |
| Grouped collection header   |        10 → 7 props | Heading, count, loading status and revision are read from the same catalog state.                                                                                                             |
| Native group counter        | 3 → 2 method inputs | Each page owns one duplicate policy and one reusable set. Albums and artists supply only the membership slices and their group mapping.                                                       |
| Song row                    |       14 → 12 props | Only the grouped catalog renders the copy picker. The row exposes a named slot.                                                                                                               |
| Artist browse row           |         8 → 6 props | Both callers navigate to an artist and use the same accessible name and selection treatment.                                                                                                  |

The local artist album grid was the only caller of a multi-source coordinator, and that caller always supplied the local source. Its replacement uses one existing pager and the native album summary directly. Five implementation files totaling 424 lines became redundant. The replacement view has 128 lines. Across the frontend and native application sources, the patch removes a net 229 lines, counting the new inline Rust regression test. Standalone tests, benchmark code and audit tooling are outside that line total. The combined-source catalog and saved artist links have separate browser coverage.

The complete baseline includes 223 application files, 1,770 named functions and 116 recognized components. The resulting application has 219 files, 1,757 named functions and 115 components. The two remaining six-input functions are the public Tauri connection command and the remote grouped-catalog importer. The highest-width components are SongRow (12), AlbumCard (11), VirtualList (10) and SongTable (9). A follow-up on SongRow should preserve the distinction between the active playlist occurrence and the physical copy playing. The album-card metadata boundary is a better candidate for reuse than the independently adjustable viewport controls.

## Runtime evidence

The Jellyfin page adapter now passes through the existing item array. A full 100-item page previously copied 100 item references just to reconstruct that array. The regression test checks array identity for both indexed and live results, and checks that prefetch, navigation and album playback use one page request per account across two accounts. Live pages still compute IDs for drift detection. [Cache regression](../../src/jellyfin/browse.test.ts)

For a displayed album with `k` physical copies containing `n` total track references, the old counter built a temporary list of length `n`. The new counter allocates zero temporary track lists. Expanded counts sum `k` slice lengths. Collapsed counts still deduplicate by track-group ID, with zero hash-set allocations for an album containing a single track in a single copy. The native regression enumerates 1,365 track sequences with repeated and shared group IDs, including empty sequences, single lists and 7,737 splits into multiple lists. [Catalog counter and test](../../src-tauri/src/library/catalog_groups.rs)

An isolated counting allocator runs the original and current Rust counters on identical data, with 100 visible albums per page. It counts allocation and reallocation calls made inside the counting loop. Both versions assert the full track totals. [Executable allocation probe](album_allocations.py)

| 100,000 physical track references | Collapse | Displayed tracks |  Before | After | Reduction |
| --------------------------------- | -------- | ---------------: | ------: | ----: | --------: |
| One-track albums                  | On       |          100,000 | 200,000 |     0 |      100% |
| Ten-track albums                  | On       |          100,000 |  20,000 |   100 |     99.5% |
| Two copies per ten-track album    | On       |           50,000 |  15,000 |   100 |     99.3% |
| Ten-track albums                  | Off      |          100,000 |  10,000 |     0 |      100% |

Five optimized processes per revision rebuilt both 100,000-track fixtures on the same arm64 Mac. Runs alternated in pairs (AB, BA, AB, BA, AB). Each process sampled 200 warm page positions per view. The table reports the median first-page time or the median of the five within-run p95s. [All 80 timing records](paging.csv)

| Album layout and operation               |   Before |    After | Change |
| ---------------------------------------- | -------: | -------: | -----: |
| 10 tracks per album, first album page    | 342.8 ms | 324.8 ms |  -5.2% |
| 10 tracks per album, warm album page p95 | 133.1 µs | 119.3 µs | -10.4% |
| 1 track per album, first album page      |  83.8 ms |  79.5 ms |  -5.1% |
| 1 track per album, warm album page p95   | 128.2 µs | 106.7 µs | -16.7% |

The complete-album fixture opens Albums first with a cold grouped index. The one-track-album fixture opens Tracks first, so its first album page includes building the album order on a warm index. All measurements include SQLite and the native page projection. Absolute timings are host-dependent. For a like-for-like baseline run, use this revision’s `src-tauri/src/library/performance.rs` in the baseline checkout; the previous harness used 20 warm positions.

## Reproduce

From the repository root, run the same pinned parser against both revisions. The output directory contains the full inventories for independent inspection.

```sh
out=$(mktemp -d)
uv run audits/interface-map/measure.py --ref e39ab6c --out "$out/before"
uv run audits/interface-map/measure.py --ref HEAD --out "$out/after"
python3 audits/interface-map/album_allocations.py --after HEAD
npm run build.mobile
cargo test --locked --release --manifest-path src-tauri/Cargo.toml grouped_100k_library_performance -- --ignored --nocapture
```

The parser covers tracked JavaScript, TypeScript, TSX and Rust. Tests, benchmarks, type declarations and tooling have separate scope labels. Each function has a source location; Rust receivers are excluded, and anonymous functions have their own rows. Component counts include supported Qwik and JSX declarations and their top-level fields. Object contents, callbacks captured by closures, slot contents and implicit context are additional dependencies. Explicit JSX totals exclude framework keys and slot names and record spreads separately. Import edges include type imports, re-exports, literal dynamic imports and Rust module declarations where the target resolves in the inventory. Call sites are syntactic and method names may overlap. SQL, CSS, generated schemas and dynamic runtime dispatch are outside the parser's scope.
